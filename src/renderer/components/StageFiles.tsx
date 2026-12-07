import { useState } from "react";
import { createPortal } from "react-dom";
import { toCodeView } from "../../shared/stage-view";

export interface StageFilesProps {
  output: unknown;
  /** 已写入工作区的路径；用于在列表里标注 */
  writtenFiles?: readonly string[];
  /** 工作区绝对路径；有值时预览里可以「打开文件」交给系统默认程序 */
  workspacePath?: string;
  /** 预览弹窗里显示的阶段/角色说明 */
  caption?: string;
  title?: string;
}

/** 把工作区路径和阶段里的相对路径拼成系统可打开的绝对路径 */
export function joinWorkspacePath(workspace: string, filePath: string): string {
  const base = workspace.replace(/[\\/]+$/, "");
  const relative = filePath.replace(/^[\\/]+/, "").replace(/\//g, "\\");
  return `${base}\\${relative}`;
}

export interface FilePreviewModalProps {
  path: string;
  content: string;
  caption?: string;
  /** 绝对路径；有值时显示「打开文件」 */
  openPath?: string;
  onClose(): void;
}

/** 只读文件预览弹窗；首页气泡、报告栏、代码页共用 */
export function FilePreviewModal({ path, content, caption, openPath, onClose }: FilePreviewModalProps) {
  const [openError, setOpenError] = useState("");
  return createPortal(
    <div
      className="app-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${path}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="app-modal app-file-preview-modal">
        <header className="app-file-preview-head">
          <div>
            <strong>{path}</strong>
            <span>
              {caption ?? "阶段产出"} · {content.split("\n").length} 行
            </span>
          </div>
          <div className="app-file-preview-actions">
            {openPath && (
              <button
                className="button button-secondary"
                onClick={() => {
                  void window.aiWorkflow.files
                    .open(openPath)
                    .then((result) => {
                      if (!result.ok) setOpenError(result.message);
                    })
                    .catch((error: unknown) => setOpenError(String(error)));
                }}
              >
                打开文件
              </button>
            )}
            <button className="app-modal-close" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>
        {openError && <p className="inline-message is-error" role="alert">{openError}</p>}
        <pre className="app-file-preview-content">{content}</pre>
      </div>
    </div>,
    document.body,
  );
}

/**
 * 阶段产出的文件列表 + 全文预览。
 * 报告栏和首页气泡共用：只要 output 里带 files，任何阶段都能打开查看。
 */
export function StageFiles({ output, writtenFiles, workspacePath, caption, title = "产出文件" }: StageFilesProps) {
  const files = toCodeView(output).files;
  const [preview, setPreview] = useState<{ path: string; content: string } | null>(null);
  if (files.length === 0) return null;
  const written = new Set(writtenFiles ?? []);

  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>{title}</h3>
          <span className="wb-kicker">files · {files.length}</span>
        </header>
        <div className="wb-file-list">
          {files.map((file) => (
            <button
              key={file.path}
              type="button"
              className="wb-file-head"
              title={`查看 ${file.path}`}
              onClick={() => setPreview({ path: file.path, content: file.content })}
            >
              <span className="wb-mono">{file.path}</span>
              <span className="wb-mono wb-file-meta">
                {file.lines} 行{written.has(file.path) ? " · 已写入" : ""} · 查看
              </span>
            </button>
          ))}
        </div>
      </section>

      {preview && (
        <FilePreviewModal
          path={preview.path}
          content={preview.content}
          {...(caption ? { caption } : {})}
          {...(workspacePath ? { openPath: joinWorkspacePath(workspacePath, preview.path) } : {})}
          onClose={() => setPreview(null)}
        />
      )}
    </>
  );
}
