import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { FileEntry, FileListing, FilePreview, FileRoot } from "../shared/types";

/**
 * 本地文件浏览（只读优先）。
 *
 * 只接受绝对路径；列表和预览都有上限，避免把大目录/大文件读进渲染层。
 * `open` / `reveal` / 目录选择在 ipc.ts 里用 Electron shell/dialog 调起。
 */

const MAX_LIST_ENTRIES = 1000;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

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
  ".gitignore",
  ".dockerignore",
  ".env",
]);

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};

function isLikelyText(name: string): boolean {
  const extension = extname(name).toLowerCase();
  if (TEXT_EXTENSIONS.has(extension)) return true;
  const lower = name.toLowerCase();
  return lower === "dockerfile" || lower === "makefile" || lower === "license" || lower === "readme";
}

/** 绝对路径校验：文件浏览不允许相对路径，也不允许空字节 */
export function resolveLocalPath(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) throw new Error("路径不能为空");
  if (raw.includes("\0")) throw new Error("路径包含非法字符");
  if (!isAbsolute(raw)) throw new Error("请使用绝对路径");
  const resolved = resolve(raw);
  if (!existsSync(resolved)) throw new Error("路径不存在或已无法访问");
  return resolved;
}

export function fileRoots(): { home: string; roots: FileRoot[] } {
  const home = homedir();
  const candidates: FileRoot[] = [
    { label: "用户目录", path: home },
    { label: "桌面", path: join(home, "Desktop") },
    { label: "文档", path: join(home, "Documents") },
    { label: "下载", path: join(home, "Downloads") },
  ];
  const roots = candidates.filter((item) => existsSync(item.path));
  const seen = new Set(roots.map((item) => item.path.toLowerCase()));
  for (const letter of ["C", "D", "E", "F", "G", "H"]) {
    const path = `${letter}:\\`;
    if (existsSync(path) && !seen.has(path.toLowerCase())) {
      roots.push({ label: `${letter}: 盘`, path });
      seen.add(path.toLowerCase());
    }
  }
  return { home, roots };
}

export function listLocalDirectory(raw: unknown): FileListing {
  const path = resolveLocalPath(raw);
  const info = statSync(path);
  if (!info.isDirectory()) throw new Error("该路径不是文件夹");

  const entries: FileEntry[] = [];
  for (const dirent of readdirSync(path, { withFileTypes: true }).slice(0, MAX_LIST_ENTRIES)) {
    const full = join(path, dirent.name);
    let stats;
    try {
      stats = statSync(full);
    } catch {
      // 权限不足/失效的链接：仍然列出名字，但不提供大小
      stats = null;
    }
    entries.push({
      name: dirent.name,
      path: full,
      kind: dirent.isDirectory() ? "directory" : dirent.isFile() ? "file" : "other",
      size: stats?.size ?? 0,
      modifiedAt: stats?.mtimeMs ?? 0,
      extension: extname(dirent.name).toLowerCase(),
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      if (a.kind === "directory") return -1;
      if (b.kind === "directory") return 1;
    }
    return a.name.localeCompare(b.name, "zh-Hans-CN", { sensitivity: "base", numeric: true });
  });

  const parent = dirname(path);
  return {
    path,
    parent: parent === path ? null : parent,
    entries,
    roots: fileRoots().roots,
  };
}

function looksBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  let control = 0;
  for (const byte of buffer) {
    if (byte === 0) return true;
    if (byte < 7 || (byte > 13 && byte < 32)) control += 1;
  }
  return control / buffer.length > 0.1;
}

function readHead(path: string, bytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function readLocalFile(raw: unknown): FilePreview {
  const path = resolveLocalPath(raw);
  const info = statSync(path);
  if (info.isDirectory()) throw new Error("文件夹不能预览，请先进入该文件夹");

  const name = basename(path);
  const extension = extname(name).toLowerCase();
  const imageMime = IMAGE_MIME[extension];
  if (imageMime) {
    if (info.size > MAX_IMAGE_BYTES) {
      return { path, name, kind: "too-large", size: info.size, message: `图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB，未加载预览` };
    }
    const data = readFileSync(path);
    return {
      path,
      name,
      kind: "image",
      size: info.size,
      mime: imageMime,
      dataUrl: `data:${imageMime};base64,${data.toString("base64")}`,
    };
  }

  if (!isLikelyText(name)) {
    const head = readHead(path, 4096);
    if (looksBinary(head)) {
      return { path, name, kind: "binary", size: info.size, message: "二进制文件，请用系统程序打开" };
    }
  }

  if (info.size > MAX_TEXT_BYTES) {
    return { path, name, kind: "too-large", size: info.size, message: `文本超过 ${MAX_TEXT_BYTES / 1024} KB，未加载预览` };
  }

  const buffer = readFileSync(path);
  if (looksBinary(buffer)) {
    return { path, name, kind: "binary", size: info.size, message: "疑似二进制文件，请用系统程序打开" };
  }

  return {
    path,
    name,
    kind: "text",
    size: info.size,
    text: buffer.toString("utf8").replace(/^\uFEFF/, ""),
    truncated: false,
  };
}

/** 判断是否是可执行/脚本类，UI 打开前会二次确认 */
export function isExecutableLike(path: string): boolean {
  const extension = extname(path).toLowerCase();
  return [".exe", ".msi", ".bat", ".cmd", ".ps1", ".vbs", ".js", ".jar", ".com", ".scr"].includes(extension);
}
