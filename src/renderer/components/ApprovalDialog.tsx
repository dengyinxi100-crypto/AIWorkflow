import { useCallback, useEffect, useState } from "react";
import type { ApprovalRequest } from "../../shared/types";

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "操作失败，请重试";
}

/**
 * 文档第十二章第 2 条：AI 调用未授权工具时必须弹出许可弹窗。
 * 全局挂载，任何页面触发审批都会立即可见。
 */
export function ApprovalDialog() {
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const [error, setError] = useState("");
  const [decidingId, setDecidingId] = useState("");

  const refresh = useCallback(async () => {
    try {
      setRequests(await window.aiWorkflow.actions.listApprovals());
    } catch {
      // 读取失败时保留当前列表
    }
  }, []);

  useEffect(() => {
    void refresh();
    const unsubscribe = window.aiWorkflow.actions.onApproval((request) => {
      setRequests((current) =>
        current.some((item) => item.id === request.id) ? current : [...current, request],
      );
    });
    return unsubscribe;
  }, [refresh]);

  const decide = async (id: string, approved: boolean) => {
    setDecidingId(id);
    setError("");
    try {
      await window.aiWorkflow.actions.decideApproval(id, approved);
      setRequests((current) => current.filter((item) => item.id !== id));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setDecidingId("");
    }
  };

  if (requests.length === 0) return null;
  const current = requests[0];
  if (!current) return null;

  return (
    <div className="approval-backdrop" role="dialog" aria-modal="true" aria-labelledby="approval-title">
      <div className="approval-dialog">
        <span className="section-kicker">PERMISSION REQUIRED · {requests.length} 项待确认</span>
        <h2 id="approval-title">{current.title}</h2>
        <p className="approval-hint">AI 请求执行以下动作。只有你点击「同意」才会真正执行；120 秒内未处理将自动拒绝。</p>
        <pre className="approval-detail">{current.detail}</pre>
        {current.risk && <div className="approval-risk">{current.risk}</div>}
        {error && <div className="inline-message is-error" role="alert">{error}</div>}
        <div className="approval-actions">
          <button
            className="button button-primary"
            onClick={() => void decide(current.id, true)}
            disabled={decidingId === current.id}
          >
            同意执行
          </button>
          <button
            className="button button-danger"
            onClick={() => void decide(current.id, false)}
            disabled={decidingId === current.id}
          >
            拒绝
          </button>
        </div>
      </div>
    </div>
  );
}
