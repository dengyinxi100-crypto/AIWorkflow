import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileEntry, FileListing, FilePreview, WorkspaceInfo } from "../../../shared/types";

interface WorkspaceDockProps {
  workspace: WorkspaceInfo | null;
  onPick(): void;
  onExpand(): void;
  /** 文件写入后由首页递增，触发目录刷新 */
  refreshToken?: number;
}

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "读取工作区失败";
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function WorkspaceDock({ workspace, onPick, onExpand, refreshToken = 0 }: WorkspaceDockProps) {
  const [listing, setListing] = useState<FileListing | null>(null);
  const [path, setPath] = useState("");
  const [filter, setFilter] = useState("");
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const pathRef = useRef("");

  const navigate = useCallback(async (target: string) => {
    setLoading(true);
    setError("");
    try {
      const next = await window.aiWorkflow.files.list(target);
      setListing(next);
      setPath(next.path);
      pathRef.current = next.path;
      setFilter("");
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setListing(null);
    setPreview(null);
    setError("");
    if (workspace?.path) void navigate(workspace.path);
  }, [workspace?.path, navigate]);

  // 确认写入后刷新当前目录（不重建组件，也不跳回工作区根目录）
  useEffect(() => {
    if (refreshToken > 0 && workspace?.path) void navigate(pathRef.current || workspace.path);
  }, [refreshToken, navigate, workspace?.path]);

  const openEntry = useCallback(
    async (entry: FileEntry) => {
      if (entry.kind === "directory") {
        await navigate(entry.path);
        return;
      }
      setError("");
      try {
        setPreview(await window.aiWorkflow.files.read(entry.path));
      } catch (caught) {
        setError(readableError(caught));
      }
    },
    [navigate],
  );

  const filtered = useMemo(() => {
    if (!listing) return [];
    const keyword = filter.trim().toLowerCase();
    return keyword
      ? listing.entries.filter((entry) => entry.name.toLowerCase().includes(keyword))
      : listing.entries;
  }, [filter, listing]);

  const previewBlock = preview ? (
    <div className={`workspace-dock-preview is-${preview.kind}`}>
      <div className="workspace-dock-preview-head">
        <code>{preview.name}</code>
        <button className="file-action" onClick={() => setPreview(null)}>收起</button>
      </div>
      {preview.kind === "text" ? (
        <pre>{preview.text || "（空文件）"}</pre>
      ) : preview.kind === "image" && preview.dataUrl ? (
        <img src={preview.dataUrl} alt={preview.name} />
      ) : (
        <p>{preview.message || "请用系统程序打开"}</p>
      )}
    </div>
  ) : null;

  return (
    <aside className={`workspace-dock ${preview?.kind === "text" ? "has-code-preview" : ""}`} aria-label="工作区文件">
      <header className="workspace-dock-head">
        <div>
          <span className="wb-kicker">WORKSPACE</span>
          <strong>{workspace?.path ? "工作区" : "未选择工作区"}</strong>
        </div>
        <div className="workspace-dock-actions">
          <button className="file-action" onClick={onPick}>选择</button>
          <button className="file-action" onClick={onExpand}>全屏</button>
        </div>
      </header>

      {!workspace?.path ? (
        <div className="workspace-dock-empty">
          <p>选择一个本机目录，AI 生成的文件会先让你确认再写入这里。</p>
          <button className="button button-primary" onClick={onPick}>选择工作区</button>
        </div>
      ) : (
        <>
          <div className="workspace-dock-path" title={path || workspace.path}>
            <button
              className="file-action"
              onClick={() => listing?.parent && void navigate(listing.parent)}
              disabled={!listing?.parent || loading}
            >
              上一级
            </button>
            <code>{path || workspace.path}</code>
          </div>
          <input
            className="workspace-dock-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="筛选文件"
            aria-label="筛选工作区文件"
          />
          {preview?.kind === "image" && previewBlock}
          <div className="workspace-dock-list">
            {loading && <div className="file-empty">正在读取…</div>}
            {!loading && filtered.length === 0 && <div className="file-empty">空文件夹</div>}
            {!loading &&
              filtered.map((entry) => (
                <button
                  key={entry.path}
                  className={`workspace-dock-row ${preview?.path === entry.path ? "is-selected" : ""}`}
                  onClick={() => void openEntry(entry)}
                  title={entry.path}
                >
                  <span className={`file-kind ${entry.kind === "directory" ? "is-dir" : ""}`}>
                    {entry.kind === "directory" ? "DIR" : entry.extension.slice(1).toUpperCase() || "FILE"}
                  </span>
                  <span className="workspace-dock-name">{entry.name}</span>
                  <span className="workspace-dock-size">{entry.kind === "directory" ? "" : formatSize(entry.size)}</span>
                </button>
              ))}
          </div>

          {preview && preview.kind !== "image" && previewBlock}
          {error && <div className="inline-message is-error" role="alert">{error}</div>}
        </>
      )}
    </aside>
  );
}
