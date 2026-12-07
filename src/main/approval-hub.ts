import { randomUUID } from "node:crypto";
import type { ApprovalRequest } from "../shared/types";

export type ApprovalListener = (request: ApprovalRequest) => void;

/** 等待用户确认的超时时间，超时按拒绝处理 */
const APPROVAL_TIMEOUT_MS = 120_000;

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

/**
 * 文档第十二章第 2 条：默认 AI 调用本地工具必须显式点击「同意」。
 * 这里维护待确认队列，并把请求推送给界面；超时自动拒绝，避免流程挂死。
 */
export class ApprovalHub {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly listeners = new Set<ApprovalListener>();

  onRequest(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((item) => item.request);
  }

  /** 创建一条待确认请求，返回单号与等待结果 */
  create(input: Omit<ApprovalRequest, "id" | "createdAt">): { id: string; wait: Promise<boolean> } {
    const request: ApprovalRequest = {
      ...input,
      id: randomUUID(),
      createdAt: Date.now(),
    };

    const wait = new Promise<boolean>((resolve) => {
      // 故意不 unref：等待用户确认期间必须保持事件循环存活，否则进程会在审批中退出
      const timer = setTimeout(() => {
        if (!this.pending.delete(request.id)) return;
        resolve(false);
      }, APPROVAL_TIMEOUT_MS);

      this.pending.set(request.id, { request, resolve, timer });
      for (const listener of this.listeners) {
        try {
          listener(request);
        } catch {
          // 监听器异常不影响审批流程
        }
      }
    });

    return { id: request.id, wait };
  }

  decide(id: string, approved: boolean): boolean {
    const item = this.pending.get(id);
    if (!item) return false;
    this.pending.delete(id);
    clearTimeout(item.timer);
    item.resolve(approved);
    return true;
  }

  /** 应用退出时拒绝全部待确认请求，避免进程悬挂 */
  rejectAll(): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.resolve(false);
    }
    this.pending.clear();
  }
}
