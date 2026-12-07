import { isAttachmentKind, type WorkflowAttachmentInput } from "./attachments";
import { validatePublicHttpUrl, validateWorkflowStartInput } from "./validation";
import type { WorkflowStartInput } from "./workflow";

/**
 * 附件校验与运行入参校验分开维护：
 * - validateWorkflowAttachments 只收口附件字段，主进程在启动运行时再校验一次；
 * - validateRunStartInput 给 IPC 用，保留 attachments（旧的纯文本启动逻辑不受影响）。
 */

const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_EXCERPT = 20_000;
const MAX_ATTACHMENT_PREVIEW = 120_000;
const MAX_ATTACHMENT_DATA_URL = 14_000_000;

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label}不能为空`);
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new Error(`${label}不能超过 ${maxLength} 个字符`);
  }
  return normalized;
}

function optionalText(value: unknown, label: string, maxLength: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${label}格式无效`);
  if (value.includes("\0")) throw new Error(`${label}包含非法字符`);
  if (value.length > maxLength) throw new Error(`${label}不能超过 ${maxLength} 个字符`);
  return value.trim();
}

function optionalImageDataUrl(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${label}格式无效`);
  if (value.length > maxLength) throw new Error(`${label}过大`);
  if (!/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(value)) {
    throw new Error(`${label}只支持 PNG / JPEG / WebP / GIF`);
  }
  return value;
}

/** 首页附件入参：类型、来源与文本摘录都在这里收口，主进程不再信任渲染层 */
export function validateWorkflowAttachments(value: unknown): WorkflowAttachmentInput[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("附件参数格式无效");
  if (value.length > MAX_ATTACHMENTS) throw new Error(`一次最多添加 ${MAX_ATTACHMENTS} 个附件`);

  const attachments: WorkflowAttachmentInput[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("附件参数格式无效");
    const record = item as Partial<WorkflowAttachmentInput>;
    if (!isAttachmentKind(record.kind)) throw new Error("附件类型无效");

    const name = requiredText(record.name, "附件名称", 240);
    let source = optionalText(record.source, "附件来源", 2000);
    const excerpt = optionalText(record.excerpt, "附件摘录", MAX_ATTACHMENT_EXCERPT);
    const note = optionalText(record.note, "附件说明", 500);
    const mime = optionalText(record.mime, "附件类型", 120);
    const preview = optionalImageDataUrl(record.preview, "图片缩略图", MAX_ATTACHMENT_PREVIEW);
    const dataUrl = optionalImageDataUrl(record.dataUrl, "图片内容", MAX_ATTACHMENT_DATA_URL);

    if (record.size !== undefined && record.size !== null) {
      if (
        typeof record.size !== "number" ||
        !Number.isFinite(record.size) ||
        record.size < 0 ||
        record.size > 1_000_000_000
      ) {
        throw new Error("附件大小无效");
      }
    }
    const size = typeof record.size === "number" ? Math.round(record.size) : 0;

    if (record.kind === "url") {
      if (!source) throw new Error("网页附件缺少网址");
      try {
        source = validatePublicHttpUrl(source);
      } catch (error) {
        throw new Error(`网页地址无效：${error instanceof Error ? error.message : "请检查网址"}`);
      }
      attachments.push({ kind: "url", name, source, size: 0, mime: mime || "text/html", excerpt });
      continue;
    }

    if (record.kind === "image") {
      if (!source && !dataUrl) throw new Error("图片附件缺少本地路径或图片内容");
      attachments.push({
        kind: "image",
        name,
        source,
        size,
        mime: mime || "image/*",
        excerpt,
        ...(preview ? { preview } : {}),
        ...(dataUrl ? { dataUrl } : {}),
        ...(note ? { note } : {}),
      });
      continue;
    }

    if (!source && !excerpt) throw new Error("文件附件缺少路径或内容");
    attachments.push({
      kind: "file",
      name,
      source,
      size,
      mime,
      excerpt,
      ...(note ? { note } : {}),
    });
  }
  return attachments;
}

/** 启动运行的完整入参：在旧校验基础上补上附件，避免附件被静默丢弃 */
export function validateRunStartInput(input: unknown): WorkflowStartInput {
  const base = validateWorkflowStartInput(input);
  const rawAttachments =
    input && typeof input === "object" ? (input as { attachments?: unknown }).attachments : undefined;
  const attachments = validateWorkflowAttachments(rawAttachments);
  return {
    ...base,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}
