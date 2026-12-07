import type { RunAttachment } from "../../../shared/attachments";
import { attachmentKindLabel, formatAttachmentSize } from "../../../shared/attachments";
import {
  dropKindLabel,
  hostOf,
  type ComposerAttachment,
  type DropKind,
} from "./composer-attachments";

function AttachmentIcon({ kind }: { kind: RunAttachment["kind"] }) {
  if (kind === "image") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" />
        <circle cx="5.5" cy="6" r="1.2" fill="currentColor" />
        <path d="M3 12l3.4-3.6 2.3 2.2 1.8-1.7L14 12" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (kind === "url") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" />
        <path d="M2.4 8h11.2M8 2c1.8 1.9 2.7 4 2.7 6S9.8 12.1 8 14C6.2 12.1 5.3 10 5.3 8S6.2 3.9 8 2z" fill="none" stroke="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M4 1.8h5.2L13 5.6v8.6H4z" fill="none" stroke="currentColor" strokeLinejoin="round" />
      <path d="M9 2v4h4" fill="none" stroke="currentColor" strokeLinejoin="round" />
      <path d="M6 8.5h5M6 11h5" stroke="currentColor" strokeLinecap="round" />
    </svg>
  );
}

function attachmentMeta(attachment: ComposerAttachment): string {
  if (attachment.status === "loading") {
    return attachment.kind === "url" ? "正在读取网页…" : "正在读取…";
  }
  if (attachment.status === "error") return attachment.error ?? "添加失败";
  // 抓取失败、二进制或超大文件：让用户在附件条上直接看到原因，而不是只藏在 title 里
  if (attachment.note && /失败|二进制|过大|超过|仅记录/.test(attachment.note)) return attachment.note;
  if (attachment.kind === "url") return hostOf(attachment.source);
  return formatAttachmentSize(attachment.size) || attachmentKindLabel(attachment.kind);
}

function attachmentWarning(attachment: ComposerAttachment): boolean {
  return attachment.status === "ready" && Boolean(attachment.note && /失败|二进制|过大|超过|仅记录/.test(attachment.note));
}

export interface ComposerAttachmentBarProps {
  attachments: readonly ComposerAttachment[];
  /** 运行中或正在启动时不允许增删 */
  disabled: boolean;
  onRemove(id: string): void;
}

/** 输入框上方的附件条：按类型着色，可单条移除 */
export function ComposerAttachmentBar({ attachments, disabled, onRemove }: ComposerAttachmentBarProps) {
  if (attachments.length === 0) return null;
  return (
    <div className="composer-attachments" aria-label="已添加附件" aria-live="polite">
      {attachments.map((attachment) => (
        <span
          key={attachment.id}
          className={`composer-attachment is-${attachment.kind} is-${attachment.status} ${attachmentWarning(attachment) ? "has-warning" : ""}`.trim()}
          title={[
            attachment.name,
            attachment.source,
            attachment.note,
            attachment.error,
          ]
            .filter((item): item is string => Boolean(item))
            .join("\n")}
        >
          {attachment.kind === "image" && attachment.preview ? (
            <img className="composer-attachment-thumb" src={attachment.preview} alt="" />
          ) : (
            <span className="composer-attachment-icon">
              <AttachmentIcon kind={attachment.kind} />
            </span>
          )}
          <span className="composer-attachment-text">
            <strong>{attachment.name}</strong>
            <small>{attachmentMeta(attachment)}</small>
          </span>
          <button
            type="button"
            className="composer-attachment-remove"
            onClick={() => onRemove(attachment.id)}
            disabled={disabled}
            aria-label={`移除附件 ${attachment.name}`}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

/** 用户气泡里的只读附件列表：与输入区同一套颜色，但没有移除按钮 */
export function RunAttachmentList({ attachments }: { attachments: readonly RunAttachment[] }) {
  if (attachments.length === 0) return null;
  return (
    <div className="chat-attachments" aria-label="本次运行的附件">
      {attachments.map((attachment) => (
        <span
          key={attachment.id}
          className={`chat-attachment is-${attachment.kind}`}
          title={[attachment.name, attachment.source, attachment.note].filter(Boolean).join("\n")}
        >
          {attachment.kind === "image" && attachment.preview ? (
            <img className="chat-attachment-thumb" src={attachment.preview} alt="" />
          ) : (
            <span className="chat-attachment-icon">
              <AttachmentIcon kind={attachment.kind} />
            </span>
          )}
          <span className="chat-attachment-text">
            <strong>{attachment.name}</strong>
            <small>
              {attachment.kind === "url"
                ? hostOf(attachment.source)
                : formatAttachmentSize(attachment.size) || attachmentKindLabel(attachment.kind)}
            </small>
          </span>
        </span>
      ))}
    </div>
  );
}

/** 拖拽悬停时的彩色提示层；颜色由 data-drop-kind 对应的 CSS 变量决定 */
export function ComposerDropHint({ kind, count }: { kind: DropKind; count: number }) {
  return (
    <div className={`composer-drop-hint is-${kind}`} aria-hidden="true">
      <strong>松开，添加{dropKindLabel(kind)}</strong>
      <span>{count > 0 ? `${count} 项` : "文件 / 图片 / 网页"}</span>
    </div>
  );
}
