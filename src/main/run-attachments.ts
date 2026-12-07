import { randomUUID } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { RunAttachment, WorkflowAttachmentInput } from "../shared/attachments";
import { resolveLocalPath, readLocalFile } from "./files";

/**
 * 把渲染层传来的附件落成可追溯的运行附件：
 * - 剪贴板图片（dataUrl）写入 <附件目录>/<runId>/，source 回填为落盘路径；
 * - 本地文本文件抽取一段内容，避免提示词只拿到一个路径；
 * - 读取失败不阻断启动，只在 note 里写明原因，界面仍能看到附件。
 */

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 20_000;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".pdf": "application/pdf",
};

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg"]);

function safeFileName(name: string, fallback: string, mime: string): string {
  const base = basename(name || fallback)
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "-")
    .replace(/[. ]+$/g, "")
    .slice(0, 120);
  const trimmed = base || fallback;
  if (extname(trimmed)) return trimmed;
  return `${trimmed}${EXTENSION_BY_MIME[mime] ?? ""}`;
}

function clipExcerpt(text: string): { excerpt: string; truncated: boolean } {
  const clean = text.replace(/^\uFEFF/, "");
  if (clean.length <= MAX_TEXT_CHARS) return { excerpt: clean, truncated: false };
  return { excerpt: clean.slice(0, MAX_TEXT_CHARS), truncated: true };
}

function normalizeMime(value: string, source: string): string {
  const declared = value.trim();
  if (declared && declared !== "image/*") return declared;
  return MIME_BY_EXTENSION[extname(source).toLowerCase()] ?? declared;
}

function saveDataUrlImage(
  directory: string,
  runId: string,
  attachmentId: string,
  name: string,
  mime: string,
  dataUrl: string,
): { source: string; size: number; mime: string } {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(dataUrl);
  if (!match || !match[2]) throw new Error(`图片附件「${name}」格式无效`);
  const resolvedMime = normalizeMime(match[1] ?? mime, "");
  if (!EXTENSION_BY_MIME[resolvedMime]) throw new Error(`图片附件「${name}」只支持 PNG / JPEG / WebP / GIF`);
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length === 0) throw new Error(`图片附件「${name}」内容为空`);
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(`图片附件「${name}」超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  }
  const runDirectory = join(directory, runId);
  mkdirSync(runDirectory, { recursive: true });
  const filePath = join(runDirectory, `${attachmentId}-${safeFileName(name, "image", resolvedMime)}`);
  writeFileSync(filePath, buffer);
  return { source: filePath, size: buffer.length, mime: resolvedMime };
}

function inspectLocalFile(
  attachment: WorkflowAttachmentInput,
  source: string,
): { size: number; mime: string; excerpt: string; note?: string } {
  const path = resolveLocalPath(source);
  const stats = statSync(path);
  if (stats.isDirectory()) throw new Error("不能附加文件夹");
  const mime = normalizeMime(attachment.mime ?? "", path);

  if (attachment.kind === "image") {
    return { size: stats.size, mime, excerpt: "" };
  }

  // 图片按文件方式拖入时不把整张图读成 dataUrl，只记录路径
  if (mime.startsWith("image/") || IMAGE_EXTENSIONS.has(extname(path).toLowerCase())) {
    return {
      size: stats.size,
      mime: mime || "image/*",
      excerpt: "",
      note: "图片文件仅记录路径；如需视觉参考请以图片方式附加",
    };
  }

  const preview = readLocalFile(path);
  if (preview.kind === "text") {
    const { excerpt, truncated } = clipExcerpt(preview.text ?? "");
    return {
      size: stats.size,
      mime: mime || "text/plain",
      excerpt,
      ...(truncated ? { note: `内容较长，仅保留前 ${MAX_TEXT_CHARS} 字符` } : {}),
    };
  }
  if (preview.kind === "too-large") {
    return {
      size: stats.size,
      mime: mime || "application/octet-stream",
      excerpt: "",
      note: preview.message ?? "文件过大，未抽取内容",
    };
  }
  return {
    size: stats.size,
    mime: mime || "application/octet-stream",
    excerpt: "",
    note: preview.message ?? "二进制文件，仅记录路径",
  };
}

export interface PrepareRunAttachmentsOptions {
  runId: string;
  /** 附件根目录，每个运行在下面单独建一个子目录 */
  directory: string;
}

export function prepareRunAttachments(
  inputs: readonly WorkflowAttachmentInput[],
  options: PrepareRunAttachmentsOptions,
): RunAttachment[] {
  if (inputs.length === 0) return [];
  const prepared: RunAttachment[] = [];

  for (const input of inputs) {
    const id = randomUUID();
    const base: RunAttachment = {
      id,
      kind: input.kind,
      name: input.name,
      source: input.source ?? "",
      size: input.size ?? 0,
      mime: input.mime ?? "",
      excerpt: input.excerpt ?? "",
      ...(input.preview ? { preview: input.preview } : {}),
      ...(input.note ? { note: input.note } : {}),
    };

    if (input.kind === "url") {
      prepared.push(base);
      continue;
    }

    if (input.kind === "image" && input.dataUrl) {
      const saved = saveDataUrlImage(
        options.directory,
        options.runId,
        id,
        input.name,
        input.mime ?? "image/png",
        input.dataUrl,
      );
      prepared.push({ ...base, ...saved });
      continue;
    }

    if (!base.source) {
      prepared.push(base);
      continue;
    }

    try {
      const inspected = inspectLocalFile(input, base.source);
      prepared.push({
        ...base,
        size: inspected.size,
        mime: inspected.mime,
        excerpt: inspected.excerpt,
        ...(inspected.note ? { note: inspected.note } : {}),
      });
    } catch (error) {
      prepared.push({
        ...base,
        note: error instanceof Error ? error.message : "附件读取失败",
      });
    }
  }

  return prepared;
}
