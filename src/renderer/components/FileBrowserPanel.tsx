import { useCallback, useEffect, useMemo, useState } from "react";
import type { FileEntry, FileListing, FilePreview, FileRoot } from "../../shared/types";

const EXECUTABLE_EXTENSIONS = new Set([
  ".exe",
  ".msi",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".js",
  ".jar",
  ".com",
  ".scr",
]);

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "操作失败，请重试";
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDate(timestamp: number): string {
  if (!timestamp) return "—";
  try {
    return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return "—";
  }
}

function isExecutable(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && EXECUTABLE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

export function FileBrowserPanel({ initialPath }: { initialPath?: string } = {}) {
  const [listing, setListing] = useState<FileListing | null>(null);
  const [roots, setRoots] = useState<FileRoot[]>([]);
  const [home, setHome] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [filter, setFilter] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const navigate = useCallback(async (path: string) => {
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const next = await window.aiWorkflow.files.list(path);
      setListing(next);
      setPathInput(next.path);
      setFilter("");
      setSelectedPath(null);
      setPreview(null);
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void window.aiWorkflow.files
      .home()
      .then((info) => {
        if (!alive) return;
        setHome(info.home);
        setRoots(info.roots);
        return navigate(initialPath || info.home);
      })
      .catch((caught: unknown) => {
        if (alive) setError(readableError(caught));
      });
    return () => {
      alive = false;
    };
  }, [initialPath, navigate]);

  const previewFile = useCallback(async (path: string) => {
    setSelectedPath(path);
    setPreview(null);
    setPreviewBusy(true);
    setError("");
    setNotice("");
    try {
      setPreview(await window.aiWorkflow.files.read(path));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setPreviewBusy(false);
    }
  }, []);

  const openEntry = useCallback(
    (entry: FileEntry) => {
      if (entry.kind === "directory") void navigate(entry.path);
      else void previewFile(entry.path);
    },
    [navigate, previewFile],
  );

  const openWithSystem = useCallback(async (path: string, name: string) => {
    if (isExecutable(path)) {
      const confirmed = window.confirm(
        `「${name}」是可执行/脚本文件，确定交给系统默认程序打开吗？\n\n只打开你信任的文件。`,
      );
      if (!confirmed) return;
    }
    setError("");
    try {
      const result = await window.aiWorkflow.files.open(path);
      if (result.ok) setNotice(result.message);
      else setError(result.message);
    } catch (caught) {
      setError(readableError(caught));
    }
  }, []);

  const revealPath = useCallback(async (path: string) => {
    setError("");
    try {
      const result = await window.aiWorkflow.files.reveal(path);
      if (result.ok) setNotice(result.message);
      else setError(result.message);
    } catch (caught) {
      setError(readableError(caught));
    }
  }, []);

  const pickDirectory = useCallback(async () => {
    setError("");
    try {
      const path = await window.aiWorkflow.files.pickDirectory(listing?.path || home);
      if (path) await navigate(path);
    } catch (caught) {
      setError(readableError(caught));
    }
  }, [home, listing?.path, navigate]);

  const selectedEntry = useMemo(
    () => listing?.entries.find((entry) => entry.path === selectedPath) ?? null,
    [listing, selectedPath],
  );

  const filteredEntries = useMemo(() => {
    if (!listing) return [];
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return listing.entries;
    return listing.entries.filter((entry) => entry.name.toLowerCase().includes(keyword));
  }, [filter, listing]);

  const breadcrumbs = useMemo(() => {
    if (!listing) return [];
    const path = listing.path;
    const parts = path.split(/[\\/]+/).filter(Boolean);
    const result: { label: string; path: string }[] = [];
    let current = "";
    for (const part of parts) {
      current = current ? `${current}\\${part}` : part;
      result.push({ label: part, path: current.endsWith(":") ? `${current}\\` : current });
    }
    return result;
  }, [listing]);

  return (
    <div className="panel-layout file-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>工作区文件</h1>
        </div>
        <div className="header-actions">
          <button className="button button-secondary header-action" onClick={() => void pickDirectory()}>
            选择文件夹
          </button>
          <button
            className="button button-primary header-action"
            onClick={() => listing && void navigate(listing.path)}
            disabled={!listing || loading}
          >
            刷新
          </button>
        </div>
      </header>

      {error && <div className="inline-message is-error" role="alert">{error}</div>}
      {notice && <div className="inline-message is-success" role="status">{notice}</div>}

      <section className="file-shell reveal-item" aria-label="本地文件浏览器">
        <aside className="file-roots" aria-label="快捷位置">
          <div className="sidebar-section-label">快捷位置</div>
          {roots.map((root) => (
            <button
              key={root.path}
              className={`file-root ${listing?.path === root.path ? "is-active" : ""}`}
              onClick={() => void navigate(root.path)}
              title={root.path}
            >
              <strong>{root.label}</strong>
              <small>{root.path}</small>
            </button>
          ))}
          <div className="file-root-note">
            只读浏览；打开文件由系统默认程序处理。
          </div>
        </aside>

        <section className="file-main" aria-label="文件列表">
          <div className="file-pathbar">
            <button
              className="button button-quiet"
              onClick={() => listing?.parent && void navigate(listing.parent)}
              disabled={!listing?.parent || loading}
            >
              上一级
            </button>
            <input
              className="file-path-input"
              value={pathInput}
              onChange={(event) => setPathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void navigate(pathInput);
              }}
              aria-label="当前路径"
              spellCheck={false}
            />
            <button className="button button-secondary" onClick={() => void navigate(pathInput)} disabled={loading}>
              前往
            </button>
            <input
              className="file-filter-input"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="筛选当前文件夹"
              aria-label="筛选当前文件夹"
            />
          </div>

          <div className="file-crumbs" aria-label="路径">
            {breadcrumbs.map((crumb, index) => (
              <span key={crumb.path}>
                {index > 0 && <i>/</i>}
                <button className="file-crumb" onClick={() => void navigate(crumb.path)}>
                  {crumb.label}
                </button>
              </span>
            ))}
          </div>

          <div className="file-list" role="list">
            {loading && <div className="file-empty">正在读取目录…</div>}
            {!loading && filteredEntries.length === 0 && (
              <div className="file-empty">{listing ? "当前文件夹没有匹配项" : "正在准备文件浏览器…"}</div>
            )}
            {!loading &&
              filteredEntries.map((entry) => (
                <div
                  key={entry.path}
                  className={`file-row ${selectedPath === entry.path ? "is-selected" : ""}`}
                  role="listitem"
                >
                  <button
                    className="file-row-main"
                    onClick={() => {
                      if (entry.kind === "directory") setSelectedPath(entry.path);
                      else void previewFile(entry.path);
                    }}
                    onDoubleClick={() => openEntry(entry)}
                    title={entry.path}
                  >
                    <span className={`file-kind ${entry.kind === "directory" ? "is-dir" : ""}`}>
                      {entry.kind === "directory" ? "DIR" : entry.extension.slice(1).toUpperCase() || "FILE"}
                    </span>
                    <span className="file-name">{entry.name}</span>
                    <span className="file-meta">{entry.kind === "directory" ? "文件夹" : formatSize(entry.size)}</span>
                    <span className="file-date">{formatDate(entry.modifiedAt)}</span>
                  </button>
                  <div className="file-row-actions">
                    {entry.kind === "directory" ? (
                      <button className="file-action" onClick={() => void navigate(entry.path)}>进入</button>
                    ) : (
                      <button className="file-action" onClick={() => void previewFile(entry.path)}>预览</button>
                    )}
                    <button className="file-action" onClick={() => void openWithSystem(entry.path, entry.name)}>打开</button>
                    <button className="file-action" onClick={() => void revealPath(entry.path)}>定位</button>
                  </div>
                </div>
              ))}
          </div>
        </section>

        <aside className="file-preview" aria-label="文件预览">
          <div className="file-preview-head">
            <span className="sidebar-section-label">预览</span>
            {preview && <span className="file-preview-size">{formatSize(preview.size)}</span>}
          </div>
          {previewBusy ? (
            <div className="file-empty">正在读取…</div>
          ) : !preview ? (
            <div className="file-preview-empty">
              <strong>选择一个文件</strong>
              <span>单击文件预览，双击文件夹进入；大文件与二进制文件请用系统程序打开。</span>
            </div>
          ) : preview.kind === "text" ? (
            <>
              <div className="file-preview-name" title={preview.path}>{preview.name}</div>
              <pre className="file-text-preview">{preview.text || "（空文件）"}</pre>
            </>
          ) : preview.kind === "image" && preview.dataUrl ? (
            <>
              <div className="file-preview-name" title={preview.path}>{preview.name}</div>
              <div className="file-image-preview">
                <img src={preview.dataUrl} alt={preview.name} />
              </div>
            </>
          ) : (
            <div className="file-preview-empty">
              <strong>{preview.kind === "too-large" ? "文件过大" : preview.kind === "binary" ? "二进制文件" : "无法预览"}</strong>
              <span>{preview.message || "请用系统默认程序打开。"}</span>
            </div>
          )}

          {selectedEntry && selectedEntry.kind === "file" && (
            <div className="file-preview-actions">
              <button className="button button-secondary" onClick={() => void openWithSystem(selectedEntry.path, selectedEntry.name)}>
                用系统打开
              </button>
              <button className="button button-quiet" onClick={() => void revealPath(selectedEntry.path)}>
                在资源管理器中显示
              </button>
              {preview?.kind === "text" && (
                <button
                  className="button button-quiet"
                  onClick={() => {
                    void navigator.clipboard?.writeText(preview.text ?? "");
                    setNotice("文本已复制到剪贴板");
                  }}
                >
                  复制文本
                </button>
              )}
            </div>
          )}
        </aside>
      </section>
    </div>
  );
}
