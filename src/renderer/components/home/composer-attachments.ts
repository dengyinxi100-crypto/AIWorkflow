import type { AttachmentKind } from "../../../shared/attachments";

/**
 * 首页输入区附件的渲染层模型。
 * status 只影响界面（读取中 / 可发送 / 失败），提交给主进程时会去掉。
 */
export interface ComposerAttachment {
  id: string;
  kind: AttachmentKind;
  name: string;
  source: string;
  size: number;
  mime: string;
  excerpt: string;
  preview?: string;
  /** 剪贴板图片的完整 data URL：主进程落盘后 source 回填为本地路径 */
  dataUrl?: string;
  note?: string;
  status: "loading" | "ready" | "error";
  error?: string;
}

export type DropKind = AttachmentKind | "mixed";

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonc",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".htm",
  ".xml",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".log",
  ".csv",
  ".tsv",
  ".sql",
  ".py",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".go",
  ".rs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".vue",
  ".svelte",
  ".env",
]);

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg"]);

let attachmentSequence = 0;

export function createAttachmentId(): string {
  attachmentSequence += 1;
  return `att-${Date.now().toString(36)}-${attachmentSequence}`;
}

export function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index).toLowerCase() : "";
}

export function classifyFile(file: File): AttachmentKind {
  const mime = (file.type || "").toLowerCase();
  if (mime.startsWith("image/") || IMAGE_EXTENSIONS.has(extensionOf(file.name))) return "image";
  return "file";
}

export function looksLikeTextFile(file: File): boolean {
  const mime = (file.type || "").toLowerCase();
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") return true;
  const extension = extensionOf(file.name);
  if (TEXT_EXTENSIONS.has(extension)) return true;
  const lower = file.name.toLowerCase();
  return lower === "dockerfile" || lower === "makefile" || lower === "readme" || lower === "license";
}

/** 只有整段文本都是 http(s) 链接时才转成网页附件，避免劫持「看这个链接…」这类正常输入 */
export function extractUrlsFromText(text: string): string[] {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || lines.length > 3) return [];
  if (!lines.every((line) => /^https?:\/\/\S+$/i.test(line))) return [];
  return lines;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

/** 从拖拽数据里判断当前悬停的是文件、图片、网页还是混合 */
export function detectDropKind(dataTransfer: DataTransfer): DropKind | null {
  const kinds = new Set<AttachmentKind>();
  let fileCount = 0;
  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind === "file") {
      fileCount += 1;
      kinds.add((item.type || "").toLowerCase().startsWith("image/") ? "image" : "file");
    } else if (item.kind === "string" && (item.type === "text/uri-list" || item.type === "text/html")) {
      kinds.add("url");
    }
  }
  if (fileCount === 0) {
    const types = Array.from(dataTransfer.types ?? []);
    if (types.includes("Files")) kinds.add("file");
    else if (types.includes("text/uri-list")) kinds.add("url");
  }
  if (kinds.size === 0) return null;
  if (kinds.size > 1) return "mixed";
  return [...kinds][0] ?? null;
}

export function dropKindLabel(kind: DropKind | null): string {
  if (kind === "image") return "图片";
  if (kind === "url") return "网页";
  if (kind === "file") return "文件";
  return "附件";
}

/** 生成 200px 以内的 JPEG 缩略图，避免把整张截图塞进 SQLite */
export async function createImageThumbnail(file: File, maxEdge = 200): Promise<string | undefined> {
  if (typeof createImageBitmap !== "function") return undefined;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return canvas.toDataURL("image/jpeg", 0.72);
  } catch {
    return undefined;
  }
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("图片读取失败")));
    reader.onerror = () => reject(new Error("图片读取失败"));
    reader.readAsDataURL(file);
  });
}

export async function readTextSnippet(file: File, maxChars = 20_000): Promise<string> {
  const text = await file.text();
  return text.replace(/^\uFEFF/, "").slice(0, maxChars);
}

export function composerAttachmentInput(attachment: ComposerAttachment) {
  return {
    kind: attachment.kind,
    name: attachment.name,
    source: attachment.source,
    size: attachment.size,
    mime: attachment.mime,
    excerpt: attachment.excerpt,
    ...(attachment.preview ? { preview: attachment.preview } : {}),
    ...(attachment.dataUrl ? { dataUrl: attachment.dataUrl } : {}),
    ...(attachment.note ? { note: attachment.note } : {}),
  };
}
