/**
 * 首页输入区的附件模型。
 *
 * 附件分三类：本地文件、图片、网页。文件与网页在启动运行时会被抽取一段
 * 文本摘录写进提示词；图片只落盘并在界面展示缩略图（当前接口按纯文本发送，
 * 不把图片像素塞进上下文），避免模型误以为看过图片。
 */

export const ATTACHMENT_KINDS = ["file", "image", "url"] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

export function isAttachmentKind(value: unknown): value is AttachmentKind {
  return typeof value === "string" && (ATTACHMENT_KINDS as readonly string[]).includes(value);
}

/** 一次运行里持久化的附件（写入 SQLite，跟随运行回看） */
export interface RunAttachment {
  id: string;
  kind: AttachmentKind;
  /** 显示名：文件名或网页标题 */
  name: string;
  /** 文件绝对路径、网页 URL；没有本地路径的粘贴文本可为空 */
  source: string;
  /** 文件字节数；网页为 0 */
  size: number;
  /** 文件 MIME 或网页类型 */
  mime: string;
  /** 文本文件 / 网页正文摘要，供模型参考 */
  excerpt: string;
  /** 图片缩略图 data URL，只用于界面展示，不进入提示词 */
  preview?: string;
  /** 读取限制、抓取失败等说明 */
  note?: string;
}

/** 渲染层提交给主进程的附件；主进程负责补齐 id、路径与摘录 */
export interface WorkflowAttachmentInput {
  kind: AttachmentKind;
  name: string;
  source?: string;
  size?: number;
  mime?: string;
  excerpt?: string;
  preview?: string;
  /** 剪贴板里拿到的图片 data URL；主进程会写入运行附件目录 */
  dataUrl?: string;
  note?: string;
}

export function attachmentKindLabel(kind: AttachmentKind): string {
  return kind === "image" ? "图片" : kind === "url" ? "网页" : "文件";
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

const MAX_EXCERPT_CHARS = 6000;
const MAX_CONTEXT_CHARS = 20_000;

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n…（后续内容已截断）`;
}

/**
 * 把附件整理成提示词里的参考资料段。
 * 每个附件单独限长，整段再做一次总长限制，避免附件把上下文挤爆。
 */
export function buildAttachmentContext(attachments: readonly RunAttachment[]): string {
  if (attachments.length === 0) return "";
  const lines: string[] = [
    `【用户附加的参考资料】共 ${attachments.length} 项。这些内容来自用户主动拖入或粘贴，优先级高于模型自行搜索到的信息。`,
  ];
  for (const attachment of attachments) {
    const label = attachmentKindLabel(attachment.kind);
    if (attachment.kind === "url") {
      lines.push(`- [${label}] ${attachment.name}（${attachment.source}）`);
      if (attachment.excerpt) lines.push(`  正文摘录：\n${clip(attachment.excerpt, MAX_EXCERPT_CHARS)}`);
      else if (attachment.note) lines.push(`  抓取说明：${attachment.note}`);
      continue;
    }

    const meta = [
      attachment.source ? `路径：${attachment.source}` : "",
      formatAttachmentSize(attachment.size),
      attachment.mime,
    ]
      .filter((item) => item.length > 0)
      .join("，");
    lines.push(`- [${label}] ${attachment.name}${meta ? `（${meta}）` : ""}`);

    if (attachment.kind === "image") {
      lines.push("  说明：图片以文件形式附加，请求按纯文本发送，模型看不到像素；如需参考画面，请依据用户文字描述。");
      continue;
    }
    if (attachment.excerpt) lines.push(`  内容摘录：\n${clip(attachment.excerpt, MAX_EXCERPT_CHARS)}`);
    else if (attachment.note) lines.push(`  读取说明：${attachment.note}`);
  }
  return clip(lines.join("\n"), MAX_CONTEXT_CHARS);
}

/** 需求原文 + 附件上下文，供阶段提示词与自审查共用 */
export function requirementWithAttachments(
  requirement: string,
  attachments: readonly RunAttachment[] | undefined,
): string {
  const context = buildAttachmentContext(attachments ?? []);
  return context ? `${requirement}\n\n${context}` : requirement;
}
