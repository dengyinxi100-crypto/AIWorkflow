import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { AI_LEVEL_DEFINITIONS, AI_LEVEL_DEFINITION_MAP, type AiLevel } from "../../shared/ai-level";
import { scopeLabel } from "../../shared/plan";
import { ROLE_DEFINITION_MAP, type RoleBindingState, type RoleId } from "../../shared/roles";
import { toStageReply } from "../../shared/stage-reply";
import { toCodeView } from "../../shared/stage-view";
import type { QuotaState, WorkspaceInfo } from "../../shared/types";
import {
  STAGE_DEFINITIONS,
  STAGE_DEFINITION_MAP,
  type ReviewFile,
  type RunMessage,
  type StageRecord,
  type WorkflowRun,
  type WorkflowRunDetail,
} from "../../shared/workflow";
import { QuotaPanel } from "./home/QuotaPanel";
import { ComposerAttachmentBar, ComposerDropHint, RunAttachmentList } from "./home/ComposerAttachments";
import {
  classifyFile,
  composerAttachmentInput,
  createAttachmentId,
  createImageThumbnail,
  detectDropKind,
  extractUrlsFromText,
  hostOf,
  looksLikeTextFile,
  readFileAsDataUrl,
  readTextSnippet,
  type ComposerAttachment,
  type DropKind,
} from "./home/composer-attachments";
import { ManualPanel } from "./ManualPanel";
import { FileBrowserPanel } from "./FileBrowserPanel";
import { WorkspaceDock } from "./home/WorkspaceDock";
import { FilePreviewModal, joinWorkspacePath } from "./StageFiles";
import { clearLiveStreams, getLiveStreams, subscribeLiveStreams } from "../live-streams";
import type { LiveStream } from "./workbench/types";

const WORKSPACE_DOCK_KEY = "aiworkflow.home.workspaceDockOpen";
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_IMAGE_BYTES = 10 * 1024 * 1024;

function readableError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  }
  return "操作失败，请重试";
}

/** 阶段状态对应的中文标签 */
const STATUS_LABELS: Record<StageRecord["status"], string> = {
  pending: "排队中",
  running: "进行中",
  succeeded: "已完成",
  failed: "失败",
  escalated: "管理模型接管中",
  skipped: "已跳过",
};

/** 运行内人机对话的标签 */
const MESSAGE_LABELS: Record<RunMessage["kind"], string> = {
  guidance: "补充说明",
  answer: "回答",
  question: "提问",
  decision: "变更判断",
};

/** 从阶段产出里取出自审查结果；没有或形状不对时返回 null */
function selfReview(output: unknown): { verdict: string; issues: string[] } | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const raw = (output as Record<string, unknown>)._selfReview;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const verdict = typeof record.verdict === "string" ? record.verdict : "UNKNOWN";
  const issues = Array.isArray(record.issues)
    ? record.issues.filter((item): item is string => typeof item === "string")
    : [];
  return { verdict, issues };
}

interface HomePanelProps {
  /** 首页当前是否可见；不可见时保留状态，但不强制滚动聊天区 */
  active: boolean;
  binding: RoleBindingState | null;
  /** 当前 AI 程度；由 App 订阅主进程广播，off 档使用内置模拟数据 */
  aiLevel: AiLevel | null;
  /** 首页直接切换 AI 程度，避免每次跳去「AI 权限」页 */
  onAiLevelChange(level: AiLevel): void;
}

export function HomePanel({ active, binding, aiLevel, onAiLevelChange }: HomePanelProps) {
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [detail, setDetail] = useState<WorkflowRunDetail | null>(null);
  const [quota, setQuota] = useState<QuotaState | null>(null);
  // 实时 token 流由常驻的 App 层收集，这里只读取；切页面不会丢
  const streams = useSyncExternalStore(subscribeLiveStreams, getLiveStreams);
  const [input, setInput] = useState("");
  const [projectName, setProjectName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [reviewFiles, setReviewFiles] = useState<ReviewFile[]>([]);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState("");
  /** 每步确认：AI 阶段完成后暂停，等用户放行或退回 */
  const [stepReview, setStepReview] = useState(true);
  /** 退回修改的意见输入 */
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectFeedback, setRejectFeedback] = useState("");
  /** 退回范围：auto=让管理模型判断起点；current=只重做本步；restart=全部打回 */
  const [rejectMode, setRejectMode] = useState<"auto" | "current" | "restart">("auto");
  const [manualOpen, setManualOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 历史抽屉当前查看已归档还是活跃对话 */
  const [showArchived, setShowArchived] = useState(false);
  /** 正在归档/恢复/删除的运行 ID，用于禁用重复点击 */
  const [runActionBusy, setRunActionBusy] = useState("");
  // 工作区栏默认收起，避免窄窗口下挤掉对话区；展开/收起状态在本地记住
  const [workspaceDockOpen, setWorkspaceDockOpen] = useState(() => {
    try {
      return window.localStorage.getItem(WORKSPACE_DOCK_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [workspaceRefresh, setWorkspaceRefresh] = useState(0);
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false);
  /** 查看某一轮产出的文件内容（不需要工作区也能看） */
  const [previewFile, setPreviewFile] = useState<{
    path: string;
    content: string;
    stage: string;
    role: string;
    openPath?: string;
  } | null>(null);
  const [sideWidth, setSideWidth] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem("aiworkflow.home.sideWidth"));
      return Number.isFinite(saved) && saved >= 260 && saved <= 620 ? saved : 340;
    } catch {
      return 340;
    }
  });
  const [dockWidth, setDockWidth] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem("aiworkflow.home.dockWidth"));
      return Number.isFinite(saved) && saved >= 220 && saved <= 420 ? saved : 280;
    } catch {
      return 280;
    }
  });
  const [composerHeight, setComposerHeight] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem("aiworkflow.home.composerHeight"));
      return Number.isFinite(saved) && saved >= 160 && saved <= 420 ? saved : 180;
    } catch {
      return 180;
    }
  });
  const resizeCleanup = useRef<(() => void) | null>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  /** 用户是否停留在对话底部；滚上去后不再被流式更新拽回底部 */
  const stickToBottom = useRef(true);
  /** 离开首页前的滚动位置，回来后原样恢复 */
  const savedScrollTop = useRef(0);
  const activeRunId = useRef("");
  const attachmentsRef = useRef<ComposerAttachment[]>([]);
  const dropDepth = useRef(0);

  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState("");
  const [dropKind, setDropKind] = useState<DropKind | null>(null);
  const [dropCount, setDropCount] = useState(0);

  // AI 程度在权限页配置；这里只负责展示与按档位启动
  const level: AiLevel = aiLevel ?? "off";
  const levelDefinition = AI_LEVEL_DEFINITION_MAP[level];

  const loadRuns = useCallback(async () => {
    try {
      // 连同归档一起取回，抽屉里再按“活跃 / 已归档”分组显示
      setRuns(await window.aiWorkflow.workflow.list(true));
    } catch (caught) {
      setError(readableError(caught));
    }
  }, []);

  const loadQuota = useCallback(async () => {
    try {
      setQuota(await window.aiWorkflow.quota.getState());
    } catch {
      setQuota(null);
    }
  }, []);

  useEffect(() => {
    void loadRuns();
    void loadQuota();
    void window.aiWorkflow.workspace
      .get()
      .then(setWorkspace)
      .catch(() => setWorkspace(null));
    void window.aiWorkflow.workflow
      .getStepReview()
      .then(setStepReview)
      .catch(() => undefined);
  }, [loadRuns, loadQuota]);

  // 额度变化由主进程广播，界面只订阅
  useEffect(() => window.aiWorkflow.quota.onChange(setQuota), []);

  useEffect(() => {
    const unsubscribe = window.aiWorkflow.workflow.onEvent((event) => {
      if (event.type === "run-message") {
        setDetail((current) => {
          if (!current || current.run.id !== event.runId) return current;
          if (current.messages.some((message) => message.id === event.message.id)) return current;
          return { ...current, messages: [...current.messages, event.message] };
        });
        return;
      }

      if (event.type === "stage-updated") {
        setDetail((current) => {
          if (!current || current.run.id !== event.runId) return current;
          return {
            ...current,
            stages: current.stages.map((stage) => (stage.id === event.stage.id ? event.stage : stage)),
          };
        });
        return;
      }

      if (event.type === "run-updated" || event.type === "run-finished") {
        const run = event.run;
        setDetail((current) => (current && current.run.id === event.runId ? { ...current, run } : current));
        setRuns((current) => {
          const exists = current.some((item) => item.id === event.runId);
          if (!exists) return [run, ...current];
          return current.map((item) => (item.id === event.runId ? run : item));
        });
        if (event.type === "run-finished") void loadRuns();
      }
    });
    return unsubscribe;
  }, [loadRuns]);

  useEffect(() => {
    setReviewFiles(detail?.run.review ? detail.run.review.files.map((file) => ({ ...file })) : []);
    setReviewError("");
    setRejectOpen(false);
    setRejectFeedback("");
    setRejectMode("auto");
  }, [detail?.run.review]);

  // 新消息出现时滚到底部；用户主动上滑后只保留位置，不再强制跟随
  useEffect(() => {
    if (!active) return;
    const node = chatRef.current;
    if (node && stickToBottom.current) node.scrollTop = node.scrollHeight;
  }, [active, detail?.stages, detail?.run.status, streams]);

  // 从工作台/设置回到首页：恢复离开前的浏览位置；原本就在底部则继续贴底
  useEffect(() => {
    if (!active) return;
    const node = chatRef.current;
    if (!node) return;
    node.scrollTop = stickToBottom.current ? node.scrollHeight : savedScrollTop.current;
  }, [active]);

  const handleChatScroll = () => {
    if (!active) return;
    const node = chatRef.current;
    if (!node) return;
    savedScrollTop.current = node.scrollTop;
    stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
  };

  const pickWorkspace = async () => {
    setError("");
    try {
      const next = await window.aiWorkflow.workspace.pick();
      if (next) {
        setWorkspace(next);
        setError("");
      }
    } catch (caught) {
      setError(readableError(caught));
    }
  };

  const toggleWorkspaceDock = () => {
    setWorkspaceDockOpen((value) => {
      const next = !value;
      try {
        window.localStorage.setItem(WORKSPACE_DOCK_KEY, next ? "1" : "0");
      } catch {
        // 本地存储不可用时只保留本次会话状态
      }
      return next;
    });
  };

  const editReviewFile = (index: number, content: string) => {
    setReviewFiles((current) => current.map((file, itemIndex) => (itemIndex === index ? { ...file, content } : file)));
  };

  const startResize = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sideWidth;
    let latest = startWidth;
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      const next = Math.min(620, Math.max(260, startWidth - (moveEvent.clientX - startX)));
      latest = next;
      setSideWidth(next);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
    };
    const onEnd = () => {
      try {
        window.localStorage.setItem("aiworkflow.home.sideWidth", String(latest));
      } catch {
        // 本地存储不可用时只保留本次会话宽度
      }
      cleanup();
      resizeCleanup.current = null;
    };
    resizeCleanup.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
  };

  const startDockResize = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = dockWidth;
    let latest = startWidth;
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      const next = Math.min(420, Math.max(220, startWidth - (moveEvent.clientX - startX)));
      latest = next;
      setDockWidth(next);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
    };
    const onEnd = () => {
      try {
        window.localStorage.setItem("aiworkflow.home.dockWidth", String(latest));
      } catch {
        // 本地存储不可用时只保留本次会话宽度
      }
      cleanup();
      resizeCleanup.current = null;
    };
    resizeCleanup.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
  };

  useEffect(() => () => resizeCleanup.current?.(), []);

  const startComposerResize = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = composerHeight;
    let latest = startHeight;
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      const next = Math.min(420, Math.max(160, startHeight + (startY - moveEvent.clientY)));
      latest = next;
      setComposerHeight(next);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
    };
    const onEnd = () => {
      try {
        window.localStorage.setItem("aiworkflow.home.composerHeight", String(latest));
      } catch {
        // 本地存储不可用时只保留本次会话高度
      }
      cleanup();
      resizeCleanup.current = null;
    };
    resizeCleanup.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
  };

  const confirmReview = async () => {
    if (!detail?.run.review) return;
    setReviewBusy(true);
    setReviewError("");
    try {
      setDetail(await window.aiWorkflow.workflow.confirmReview(detail.run.id, reviewFiles));
      setReviewFiles([]);
      setWorkspaceRefresh((value) => value + 1);
    } catch (caught) {
      setReviewError(readableError(caught));
    } finally {
      setReviewBusy(false);
    }
  };

  const cancelReview = async () => {
    if (!detail) return;
    setReviewBusy(true);
    setReviewError("");
    try {
      setDetail(await window.aiWorkflow.workflow.cancelReview(detail.run.id));
      setReviewFiles([]);
    } catch (caught) {
      setReviewError(readableError(caught));
    } finally {
      setReviewBusy(false);
    }
  };

  /** 退回修改：不写入文件，把意见带进上下文重做本阶段 */
  const rejectReview = async () => {
    if (!detail || !rejectFeedback.trim()) {
      setReviewError("请写下需要修改的地方，再退回");
      return;
    }
    setReviewBusy(true);
    setReviewError("");
    try {
      setDetail(await window.aiWorkflow.workflow.rejectReview(detail.run.id, rejectFeedback.trim(), rejectMode));
      setReviewFiles([]);
      setRejectFeedback("");
      setRejectOpen(false);
      stickToBottom.current = true;
      await loadRuns();
    } catch (caught) {
      setReviewError(readableError(caught));
    } finally {
      setReviewBusy(false);
    }
  };

  /** 每步确认开关：保存到主进程，运行中也立即生效（下一个阶段边界开始） */
  const toggleStepReview = async () => {
    const next = !stepReview;
    setStepReview(next);
    try {
      const saved = await window.aiWorkflow.workflow.setStepReview(next);
      setStepReview(saved);
    } catch (caught) {
      setStepReview(!next);
      setError(readableError(caught));
    }
  };

  const startRun = async () => {
    const requirement =
      input.trim() || (attachments.length > 0 ? "请根据我附加的参考资料推进本次工作流。" : "");
    if (!requirement) return;
    if (attachments.some((attachment) => attachment.status === "loading")) {
      setAttachmentError("附件仍在读取，请稍候再发送");
      return;
    }
    if (attachments.some((attachment) => attachment.status === "error")) {
      setAttachmentError("请先移除读取失败的附件，或重新添加");
      return;
    }
    if (attachments.length > MAX_ATTACHMENTS) {
      setAttachmentError(`一次最多添加 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }
    setBusy(true);
    setError("");
    setAttachmentError("");
    clearLiveStreams();
    try {
      const next = await window.aiWorkflow.workflow.start({
        projectName:
          projectName.trim() ||
          attachments[0]?.name?.replace(/\.[^.]+$/, "").slice(0, 24) ||
          requirement.slice(0, 24),
        requirement,
        ...(attachments.length > 0 ? { attachments: attachments.map(composerAttachmentInput) } : {}),
      });
      activeRunId.current = next.run.id;
      stickToBottom.current = true;
      savedScrollTop.current = 0;
      setDetail(next);
      setInput("");
      setProjectName("");
      setAttachments([]);
      attachmentsRef.current = [];
      await loadRuns();
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusy(false);
    }
  };

  /** 暂停：中断在途调用，保留已完成阶段；补充说明后从断点继续 */
  const pauseRun = async () => {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      setDetail(await window.aiWorkflow.workflow.pause(detail.run.id));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusy(false);
    }
  };

  /** 继续运行；没有输入时直接续跑，有输入时作为补充说明带进上下文 */
  const continueRun = async () => {
    if (!detail) return;
    setBusy(true);
    setError("");
    const text = input.trim();
    try {
      if (text) {
        const next = await window.aiWorkflow.workflow.sendMessage(detail.run.id, text);
        setDetail(next);
        setInput("");
      } else {
        setDetail(await window.aiWorkflow.workflow.resume(detail.run.id));
      }
      stickToBottom.current = true;
      await loadRuns();
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusy(false);
    }
  };

  /**
   * 输入区统一的提交入口：
   * - 没有运行或上一条运行已完成 → 新建运行；
   * - 运行中 → 打断并补充（先暂停，再把这段说明写进上下文继续）；
   * - 暂停 / 失败 / 取消 → 带补充说明继续；
   * - 等待回答 → 这段内容作为回答。
   */
  const submitComposer = async () => {
    if (!detail || detail.run.status === "completed") {
      await startRun();
      return;
    }
    if (detail.run.status === "awaiting_review") return;
    if (input.trim()) {
      if (detail.run.status === "running") {
        // 先暂停，界面立刻给出反馈；sendMessage 内部也会再兜一次
        try {
          setDetail(await window.aiWorkflow.workflow.pause(detail.run.id));
        } catch {
          // 暂停失败时不阻断补充流程，sendMessage 会自己打断
        }
      }
      await continueRun();
      return;
    }
    if (detail.run.status === "awaiting_input") return;
    await continueRun();
  };

  const openRun = async (runId: string) => {
    setError("");
    try {
      const next = await window.aiWorkflow.workflow.get(runId);
      activeRunId.current = runId;
      stickToBottom.current = true;
      savedScrollTop.current = 0;
      setDetail(next);
    } catch (caught) {
      setError(readableError(caught));
    }
  };

  /** 回到空白的新对话；正在跑的运行继续留在历史里，不会被取消 */
  const startNewConversation = () => {
    activeRunId.current = "";
    stickToBottom.current = true;
    savedScrollTop.current = 0;
    setDetail(null);
    clearLiveStreams();
    setInput("");
    setProjectName("");
    setAttachments([]);
    attachmentsRef.current = [];
    setAttachmentError("");
    setReviewFiles([]);
    setReviewError("");
    setError("");
    setHistoryOpen(false);
  };

  const cancel = async () => {
    if (!detail) return;
    try {
      setDetail(await window.aiWorkflow.workflow.cancel(detail.run.id));
    } catch (caught) {
      setError(readableError(caught));
    }
  };

  /** 运行中/等待确认/等待回答的任务还在写库，先停止再归档或删除 */
  const canManageRun = (run: WorkflowRun): boolean =>
    run.id !== "manual-run" &&
    run.status !== "running" &&
    run.status !== "awaiting_review" &&
    run.status !== "awaiting_input";

  const toggleRunArchived = async (run: WorkflowRun, archived: boolean) => {
    if (runActionBusy) return;
    setRunActionBusy(run.id);
    setError("");
    try {
      const next = archived
        ? await window.aiWorkflow.workflow.archive(run.id)
        : await window.aiWorkflow.workflow.unarchive(run.id);
      setRuns((current) => current.map((item) => (item.id === next.id ? next : item)));
      if (!archived) setShowArchived(false);
      if (archived && detail?.run.id === run.id) startNewConversation();
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setRunActionBusy("");
    }
  };

  const deleteRunHistory = async (run: WorkflowRun) => {
    if (runActionBusy) return;
    if (!window.confirm(`确定删除「${run.projectName}」？\n阶段记录、日志和对话会一并删除，不可恢复。`)) return;
    setRunActionBusy(run.id);
    setError("");
    try {
      await window.aiWorkflow.workflow.remove(run.id);
      setRuns((current) => current.filter((item) => item.id !== run.id));
      if (detail?.run.id === run.id) startNewConversation();
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setRunActionBusy("");
    }
  };

  const setQuotaFor = async (endpointId: string, quotaTokens: number) => {
    setQuota(await window.aiWorkflow.quota.setQuota(endpointId, quotaTokens));
  };

  const resetUsage = async (endpointId: string) => {
    setQuota(await window.aiWorkflow.quota.resetUsage(endpointId));
  };

  const saveBalanceConfig = async (endpointId: string, config: string) => {
    setQuota(await window.aiWorkflow.quota.setBalanceConfig(endpointId, config));
  };

  /** 角色 → 负责的模型名，用于在气泡上标明「哪个 AI 负责」 */
  const modelByRole = useMemo(() => {
    const map = new Map<RoleId, string>();
    for (const endpoint of quota?.endpoints ?? []) {
      for (const role of endpoint.roles) {
        if (!map.has(role)) map.set(role, endpoint.model);
      }
    }
    return map;
  }, [quota]);

  const stages = detail?.stages ?? [];
  const activeRuns = runs.filter((run) => !run.archivedAt);
  const archivedRuns = runs.filter((run) => run.archivedAt);
  const visibleRuns = showArchived ? archivedRuns : activeRuns;
  const succeeded = stages.filter((stage) => stage.status === "succeeded").length;
  const skipped = stages.filter((stage) => stage.status === "skipped").length;
  // 被任务划分跳过的阶段不计入分母，否则进度永远到不了 100%
  const countedStages = Math.max(0, stages.length - skipped);
  const progress = countedStages > 0 ? Math.round((succeeded / countedStages) * 100) : 0;
  const runStatus = detail?.run.status ?? null;
  const running = runStatus === "running";
  const awaitingReview = runStatus === "awaiting_review";
  const awaitingInput = runStatus === "awaiting_input" && (detail?.run.questions.length ?? 0) > 0;
  /** 可以继续而不是新建：已暂停、失败、被取消，或 AI 在等回答 */
  const resumable = runStatus === "paused" || runStatus === "failed" || runStatus === "cancelled" || awaitingInput;
  const canAttach = !running && !awaitingReview && !busy;
  // 运行中也可以打字：提交即「打断并补充」
  const composerDisabled = awaitingReview || busy;
  const composerHint = awaitingInput
    ? "回答上面 AI 的问题（也可是补充说明），Enter 提交"
    : running
      ? "补充说明：发送会先暂停当前调用，再带着这段话从断点继续"
      : resumable
        ? "继续这次运行：可以补充要求、纠正方向，或直接回车继续；不会重新开始"
        : "描述你要做的产品；可拖入文件/图片，或粘贴截图、网址。Enter 发送，Shift + Enter 换行";

  /** 对话时间线：阶段气泡与人机消息按时间混排，补充说明不会沉到最上面 */
  const timeline = useMemo(() => {
    if (!detail) return [] as (
      | { kind: "stage"; at: number; key: string; record: StageRecord }
      | { kind: "message"; at: number; key: string; message: RunMessage }
    )[];
    const items: (
      | { kind: "stage"; at: number; key: string; record: StageRecord }
      | { kind: "message"; at: number; key: string; message: RunMessage }
    )[] = [];
    for (const record of detail.stages) {
      if (record.status === "pending") continue;
      items.push({
        kind: "stage",
        at: record.startedAt ?? record.finishedAt ?? detail.run.createdAt,
        key: `stage-${record.id}`,
        record,
      });
    }
    for (const message of detail.messages) {
      items.push({ kind: "message", at: message.createdAt, key: `msg-${message.id}`, message });
    }
    return items.sort((a, b) => a.at - b.at);
  }, [detail]);
  const attachmentsLoading = attachments.some((attachment) => attachment.status === "loading");
  const attachmentsInvalid = attachments.some((attachment) => attachment.status === "error");

  /**
   * 附件状态用 ref 作为提交基准，避免连续拖入多个文件时各异步任务
   * 读到同一份旧 state 而突破数量上限。React state 只负责重绘。
   */
  const commitAttachments = (updater: (current: ComposerAttachment[]) => ComposerAttachment[]) => {
    const next = updater(attachmentsRef.current);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const patchAttachment = (id: string, patch: Partial<ComposerAttachment>) => {
    commitAttachments((current) =>
      current.map((attachment) => (attachment.id === id ? { ...attachment, ...patch } : attachment)),
    );
  };

  const removeAttachment = (id: string) => {
    commitAttachments((current) => current.filter((attachment) => attachment.id !== id));
    setAttachmentError("");
  };

  const addSingleFile = async (file: File) => {
    const kind = classifyFile(file);
    let source = "";
    try {
      source = window.aiWorkflow.attachments.pathForFile(file);
    } catch {
      source = "";
    }

    const duplicate = attachmentsRef.current.some((attachment) =>
      source ? attachment.source === source : attachment.name === file.name && attachment.size === file.size,
    );
    if (duplicate) {
      setAttachmentError(`「${file.name}」已经添加过了`);
      return;
    }
    if (attachmentsRef.current.length >= MAX_ATTACHMENTS) {
      setAttachmentError(`一次最多添加 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }

    const id = createAttachmentId();
    commitAttachments((current) => [
      ...current,
      {
        id,
        kind,
        name: file.name || (kind === "image" ? "粘贴的图片" : "未命名文件"),
        source,
        size: file.size,
        mime: file.type || (kind === "image" ? "image/*" : ""),
        excerpt: "",
        status: "loading",
      },
    ]);

    try {
      if (kind === "image") {
        if (file.size > MAX_ATTACHMENT_IMAGE_BYTES) {
          throw new Error(`图片超过 ${MAX_ATTACHMENT_IMAGE_BYTES / 1024 / 1024} MB`);
        }
        const preview = await createImageThumbnail(file);
        const dataUrl = source ? undefined : await readFileAsDataUrl(file);
        if (dataUrl && !/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(dataUrl)) {
          throw new Error("粘贴图片仅支持 PNG / JPEG / WebP / GIF");
        }
        patchAttachment(id, {
          status: "ready",
          ...(preview ? { preview } : {}),
          ...(dataUrl ? { dataUrl } : {}),
          note: source ? undefined : "来自剪贴板，发送时会保存到运行附件目录",
        });
        return;
      }

      if (source) {
        // 文本抽取出主进程完成，避免一次拖入多个大文件时卡住界面
        patchAttachment(id, { status: "ready" });
        return;
      }

      if (!looksLikeTextFile(file)) {
        throw new Error("无法获取文件路径，请从文件夹拖入或改用文本文件");
      }
      const excerpt = await readTextSnippet(file);
      if (!excerpt.trim()) throw new Error("文件内容为空");
      patchAttachment(id, {
        status: "ready",
        excerpt,
        mime: file.type || "text/plain",
        note: "来自剪贴板，无本地路径，内容已内联",
      });
    } catch (caught) {
      patchAttachment(id, {
        status: "error",
        error: caught instanceof Error ? caught.message : "附件读取失败",
      });
    }
  };

  const addFiles = async (files: readonly File[]) => {
    if (!canAttach) {
      setAttachmentError("运行中不能添加附件");
      return;
    }
    if (files.length === 0) return;
    setAttachmentError("");
    const room = MAX_ATTACHMENTS - attachmentsRef.current.length;
    if (room <= 0) {
      setAttachmentError(`一次最多添加 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }
    if (files.length > room) {
      setAttachmentError(`一次最多添加 ${MAX_ATTACHMENTS} 个附件，已忽略多余文件`);
    }
    await Promise.all(files.slice(0, room).map((file) => addSingleFile(file)));
  };

  const addUrls = async (urls: readonly string[]) => {
    if (!canAttach) {
      setAttachmentError("运行中不能添加附件");
      return;
    }
    const room = MAX_ATTACHMENTS - attachmentsRef.current.length;
    if (room <= 0) {
      setAttachmentError(`一次最多添加 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }
    setAttachmentError("");
    const entries = urls.slice(0, room).map((url) => ({
      id: createAttachmentId(),
      kind: "url" as const,
      name: hostOf(url),
      source: url,
      size: 0,
      mime: "text/html",
      excerpt: "",
      status: "loading" as const,
    }));
    commitAttachments((current) => [...current, ...entries]);

    await Promise.all(
      entries.map(async (entry) => {
        try {
          const page = await window.aiWorkflow.settings.fetchPage(entry.source);
          if (!page.ok) {
            patchAttachment(entry.id, {
              status: "ready",
              note: `网页抓取失败：${page.error ?? "未知原因"}；仍会记录网址`,
            });
            return;
          }
          patchAttachment(entry.id, {
            status: "ready",
            name: (page.title || hostOf(entry.source)).slice(0, 200),
            excerpt: page.text.slice(0, 8000),
            mime: "text/html",
            note: page.truncated ? "网页较长，仅保留前 8000 字" : undefined,
          });
        } catch (caught) {
          patchAttachment(entry.id, {
            status: "ready",
            note: `网页抓取失败：${readableError(caught)}；仍会记录网址`,
          });
        }
      }),
    );
  };

  const resetDropState = () => {
    dropDepth.current = 0;
    setDropKind(null);
    setDropCount(0);
  };

  const handleDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canAttach) return;
    const kind = detectDropKind(event.dataTransfer);
    if (!kind) return;
    event.preventDefault();
    dropDepth.current += 1;
    setDropKind(kind);
    setDropCount(Math.max(event.dataTransfer.items?.length ?? 0, event.dataTransfer.files?.length ?? 0));
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canAttach) return;
    const kind = detectDropKind(event.dataTransfer);
    if (!kind) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (dropDepth.current === 0) dropDepth.current = 1;
    if (kind !== dropKind) setDropKind(kind);
  };

  const handleDragLeave = () => {
    if (!canAttach) return;
    dropDepth.current = Math.max(0, dropDepth.current - 1);
    if (dropDepth.current === 0) resetDropState();
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const data = event.dataTransfer;
    const files = Array.from(data?.files ?? []);
    if (files.length === 0 && data) {
      // 某些来源只提供 items（例如浏览器内拖拽），这里补一次
      for (const item of Array.from(data.items ?? [])) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    const uriText = data?.getData("text/uri-list") || data?.getData("text/plain") || "";
    const text = data?.getData("text/plain") ?? "";
    resetDropState();
    if (!canAttach) return;
    event.preventDefault();
    if (files.length > 0) {
      void addFiles(files);
      return;
    }
    const urls = uriText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && /^https?:\/\//i.test(line));
    if (urls.length > 0) {
      void addUrls(urls.slice(0, 3));
      return;
    }
    // 普通文字：当作输入内容追加，不吞掉用户的拖拽文本
    if (text.trim()) setInput((current) => (current ? `${current}\n${text.trim()}` : text.trim()));
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach) return;
    const data = event.clipboardData;
    if (!data) return;
    const directFiles = Array.from(data.files ?? []).filter((file) => file.size > 0);
    const itemFiles =
      directFiles.length > 0
        ? []
        : Array.from(data.items ?? [])
            .filter((item) => item.kind === "file")
            .map((item) => item.getAsFile())
            .filter((file): file is File => file !== null && file.size > 0);
    const files = directFiles.length > 0 ? directFiles : itemFiles;
    if (files.length > 0) {
      event.preventDefault();
      void addFiles(files);
      return;
    }
    const urls = extractUrlsFromText(data.getData("text/plain"));
    if (urls.length > 0) {
      event.preventDefault();
      void addUrls(urls);
    }
  };

  // 拖到首页以外（额度栏、工作台）也不能让 Electron 直接导航到文件
  useEffect(() => {
    const preventFileNavigation = (event: DragEvent) => {
      if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
    };
    const reset = () => {
      dropDepth.current = 0;
      setDropKind(null);
      setDropCount(0);
    };
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", preventFileNavigation);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
    };
  }, []);

  /** 当前阶段实际负责的角色与模型，用于进度卡上标明「谁在做」 */
  const currentRecord = stages.find((stage) => stage.stage === detail?.run.currentStage);
  const currentRole = currentRecord?.role ?? STAGE_DEFINITION_MAP[detail?.run.currentStage ?? "INIT"].role;
  const currentModel = currentRole ? modelByRole.get(currentRole) : undefined;

  const blocked = binding !== null && !binding.runnable;
  const blockingMessages =
    binding?.issues.filter((issue) => issue.level === "blocking").map((issue) => issue.message) ?? [];

  const activeStream = (stage: StageRecord): LiveStream | undefined =>
    streams
      .filter((stream) => stream.runId === detail?.run.id && stream.stage === stage.stage)
      .sort((a, b) => b.attempt - a.attempt)[0];

  /** 一个阶段的对话气泡 */
  const renderStageBubble = (record: StageRecord) => {
    const definition = STAGE_DEFINITION_MAP[record.stage];
    const role = record.role;
    const reply = toStageReply(record.stage, record.output);
    const files = toCodeView(record.output).files;
    const written = new Set(detail?.run.writtenFiles ?? []);
    const stream = activeStream(record);
    const isLive = record.status === "running" || record.status === "escalated";
    const review = selfReview(record.output);
    return (
      <article key={record.id} className={`chat-bubble is-ai is-${record.status}`}>
        <header>
          <span className="chat-avatar" aria-hidden="true">
            {role ? ROLE_DEFINITION_MAP[role].name.slice(0, 1) : "引"}
          </span>
          <strong>{role ? ROLE_DEFINITION_MAP[role].name : "工作流引擎"}</strong>
          <span className="chat-model">
            {role ? modelByRole.get(role) ?? "未绑定模型" : "本地执行"}
          </span>
          <span className="chat-stage">{definition.name}</span>
          <span className={`chat-status is-${record.status}`}>
            {STATUS_LABELS[record.status]}
            {record.attempts > 1 ? ` · 第 ${record.attempts} 次` : ""}
          </span>
        </header>

        {record.error && <p className="chat-error">{record.error}</p>}

        {isLive && stream && (stream.text || stream.reasoning) ? (
          <pre className="chat-stream">
            {stream.text || stream.reasoning}
            <span className="wb-caret" aria-hidden="true" />
          </pre>
        ) : isLive ? (
          <p className="chat-waiting">
            正在处理…<span className="wb-caret" aria-hidden="true" />
          </p>
        ) : null}

        {reply.hasContent && (
          <div className="chat-reply">
            {reply.headline && <p className="chat-headline">{reply.headline}</p>}
            {reply.points.length > 0 && (
              <ul>
                {reply.points.map((point, index) => (
                  <li key={`${record.id}-${index}`}>{point}</li>
                ))}
              </ul>
            )}
            {reply.metrics.length > 0 && (
              <div className="chat-metrics">
                {reply.metrics.map((metric) => (
                  <span key={metric}>{metric}</span>
                ))}
              </div>
            )}
          </div>
        )}

        {files.length > 0 && (
          <div className="chat-files">
            <span className="chat-files-label">产出文件</span>
            {files.map((file) => (
              <button
                key={`${record.id}-${file.path}`}
                type="button"
                className="chat-file"
                title={`查看 ${file.path}`}
                onClick={() =>
                  setPreviewFile({
                    path: file.path,
                    content: file.content,
                    stage: definition.name,
                    role: role ? ROLE_DEFINITION_MAP[role].name : "工作流引擎",
                    ...(written.has(file.path) && workspace?.path
                      ? { openPath: joinWorkspacePath(workspace.path, file.path) }
                      : {}),
                  })
                }
              >
                <code>{file.path}</code>
                <span>
                  {file.lines} 行{written.has(file.path) ? " · 已写入" : ""}
                </span>
              </button>
            ))}
          </div>
        )}

        {review && (
          <div className={`chat-review is-${review.verdict.toLowerCase()}`}>
            <strong>
              自审查 {review.verdict === "PASS" ? "通过" : review.verdict === "FAIL" ? "未通过" : "未判定"}
            </strong>
            {review.issues.length > 0 && (
              <ul>
                {review.issues.map((issue, index) => (
                  <li key={`${record.id}-review-${index}`}>{issue}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </article>
    );
  };

  /** 用户补充说明 / 回答、AI 提问的气泡 */
  const renderMessageBubble = (message: RunMessage) => (
    <article
      key={message.id}
      className={`chat-bubble chat-note ${message.role === "user" ? "is-user" : "is-ai"} is-${message.kind}`}
    >
      <header>
        <span className="chat-avatar" aria-hidden="true">{message.role === "user" ? "你" : "问"}</span>
        <strong>{message.role === "user" ? "你" : "AI"}</strong>
        <span>{MESSAGE_LABELS[message.kind]}</span>
        {message.stage && STAGE_DEFINITION_MAP[message.stage] && (
          <span className="chat-stage">{STAGE_DEFINITION_MAP[message.stage].name}</span>
        )}
      </header>
      <p>{message.content}</p>
    </article>
  );

  return (
    <div
      className={`home-shell ${workspaceDockOpen ? "has-workspace" : ""}`}
      style={{ "--home-side-width": `${sideWidth}px`, "--workspace-width": `${dockWidth}px` } as CSSProperties}
    >
      <div
        className="home-main"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <header className="home-head">
          <div className="home-head-toolbar">
            <div className="home-head-tools">
              <button
                className="home-history-toggle"
                onClick={() => setHistoryOpen((value) => !value)}
                aria-expanded={historyOpen}
              >
                <span>历史对话</span>
                <strong>{activeRuns.length}</strong>
                <span className="home-history-toggle-action">{historyOpen ? "收起" : "展开"}</span>
              </button>
              {detail && (
                <button
                  type="button"
                  className="home-new-chat"
                  onClick={startNewConversation}
                  data-testid="home-new-chat"
                  title="结束当前查看，回到空白输入；正在运行的运行会保留在历史里"
                >
                  新对话
                </button>
              )}
            </div>
            <div className="home-head-state">
              <div className={`home-workspace-chip ${workspace?.path ? "is-ready" : ""}`}>
                <button
                  className="home-workspace-pick"
                  onClick={() => void pickWorkspace()}
                  disabled={running}
                  title={workspace?.path ? `工作区：${workspace.path}` : "选择 AI 工作区"}
                >
                  <span>工作区</span>
                  <strong>{workspace?.path || "未选择"}</strong>
                </button>
                <button
                  className="home-workspace-toggle"
                  onClick={toggleWorkspaceDock}
                  title={workspaceDockOpen ? "收起工作区栏" : "展开工作区栏"}
                >
                  {workspaceDockOpen ? "收起" : "展开"}
                </button>
              </div>
              <button
                className="wb-button"
                onClick={() => setManualOpen(true)}
                title="打开使用说明书"
              >
                说明书
              </button>
            </div>
          </div>
        </header>

        {error && (
          <div className="wb-alert is-error" role="alert">
            <span>{error}</span>
            <button className="wb-button" onClick={() => setError("")}>关闭</button>
          </div>
        )}
        {blocked && (
          <div className="wb-alert is-error" role="alert">
            <span>无法启动：{blockingMessages.join("；")}。请先到「角色绑定」完成配置。</span>
          </div>
        )}

        {historyOpen && (
          <section className="home-history-drawer" aria-label="历史对话">
            <header className="home-history-drawer-head">
              <div>
                <strong>{showArchived ? "已归档对话" : "历史对话"}</strong>
              </div>
              <div className="home-history-head-actions">
                <button className="wb-button" onClick={() => setShowArchived((value) => !value)}>
                  {showArchived ? "返回活跃" : `已归档 ${archivedRuns.length}`}
                </button>
                <button className="wb-button" onClick={() => setHistoryOpen(false)}>收起</button>
              </div>
            </header>
            <div className="home-history-drawer-list">
              {visibleRuns.length === 0 ? (
                <p className="wb-hint">{showArchived ? "还没有归档对话。" : "还没有历史运行。"}</p>
              ) : (
                visibleRuns.map((run) => (
                  <div key={run.id} className="home-history-row">
                    <button
                      className={`home-history-item ${run.id === detail?.run.id ? "is-selected" : ""}`}
                      onClick={() => {
                        void openRun(run.id);
                        setHistoryOpen(false);
                      }}
                    >
                      <strong title={run.projectName}>{run.projectName}</strong>
                      <span>
                        {run.status === "completed"
                          ? "已完成"
                          : run.status === "running"
                            ? "运行中"
                            : run.status === "awaiting_review"
                              ? "等待确认"
                              : run.status === "awaiting_input"
                                ? "等待回答"
                                : run.status === "paused"
                                  ? "已暂停"
                                  : run.status === "failed"
                                    ? "失败"
                                    : "已取消"}
                      </span>
                    </button>
                    <div className="home-history-actions">
                      {run.archivedAt ? (
                        <button
                          className="home-history-action"
                          disabled={runActionBusy === run.id}
                          onClick={() => void toggleRunArchived(run, false)}
                          title="恢复到活跃对话"
                        >
                          恢复
                        </button>
                      ) : (
                        <button
                          className="home-history-action"
                          disabled={runActionBusy === run.id || !canManageRun(run)}
                          onClick={() => void toggleRunArchived(run, true)}
                          title={canManageRun(run) ? "归档，保留数据但从默认列表隐藏" : "运行中的任务需先停止"}
                        >
                          归档
                        </button>
                      )}
                      <button
                        className="home-history-action is-danger"
                        disabled={runActionBusy === run.id || !canManageRun(run)}
                        onClick={() => void deleteRunHistory(run)}
                        title={canManageRun(run) ? "永久删除这次运行" : "运行中的任务需先停止"}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        )}

        {/* 流程进度图固定在这一条，对话信息只放在它下方，不随进度图一起滚动 */}
        <section className={`home-flow ${detail ? "is-live" : "is-idle"}`} aria-label="流程进度图">
          {detail ? (
            <div className="home-progress">
              <div className="home-progress-top">
                <div className="home-progress-title">
                  <strong>{detail.run.projectName}</strong>
                  <span>{detail.run.requirement}</span>
                </div>
                <div className="home-progress-numbers">
                  <strong>{progress}%</strong>
                  <span>
                    {succeeded} / {countedStages} 阶段完成
                    {skipped > 0 ? ` · 跳过 ${skipped}` : ""}
                  </span>
                </div>
              </div>
              <div className="wb-progress" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                <i style={{ width: `${progress}%` }} />
              </div>
              <div className="home-progress-foot">
                <div className="home-mini-dots" aria-label="工作流简化流程">
                  {STAGE_DEFINITIONS.map((definition) => {
                    const record = stages.find((stage) => stage.stage === definition.id);
                    const status = record?.status ?? "pending";
                    return (
                      <i
                        key={definition.id}
                        className={`home-mini-dot is-${status} ${detail.run.currentStage === definition.id ? "is-current" : ""}`}
                        title={`${definition.name} · ${STATUS_LABELS[status]}${record?.error ? ` · ${record.error}` : ""}`}
                      />
                    );
                  })}
                </div>
                <span className="home-current">
                  {running ? (
                    <>
                      正在进行：<strong>{STAGE_DEFINITION_MAP[detail.run.currentStage].name}</strong>
                      {currentRole && <> · 由 <strong>{ROLE_DEFINITION_MAP[currentRole].name}</strong> 负责</>}
                      {currentRole && currentModel && <>（{currentModel}）</>}
                    </>
                  ) : detail.run.status === "completed" ? (
                    <>
                      全部 {countedStages} 个阶段已完成
                      {skipped > 0 ? ` · ${skipped} 个阶段按范围跳过` : ""}
                    </>
                  ) : detail.run.status === "failed" ? (
                    <>运行失败：{detail.run.error ?? "未知原因"} · 可补充说明后继续</>
                  ) : detail.run.status === "awaiting_review" ? (
                    detail.run.review?.kind === "step" ? (
                      <>
                        等待你确认本步产出
                        {detail.run.review.files.length > 0 ? ` · ${detail.run.review.files.length} 个文件待写入` : ""}
                        {" · 确认后才会交给下一个 AI"}
                      </>
                    ) : (
                      <>等待确认 {reviewFiles.length} 个文件 · 确认或取消后才会继续</>
                    )
                  ) : detail.run.status === "awaiting_input" ? (
                    <>AI 需要你确认 {detail.run.questions.length} 个问题 · 回答后自动继续</>
                  ) : detail.run.status === "paused" ? (
                    <>已暂停 · 已完成的阶段保留，补充说明后从这里继续</>
                  ) : (
                    <>运行已取消 · 可补充说明后继续</>
                  )}
                </span>
                {(running || runStatus === "paused" || awaitingInput) && (
                  <button
                    type="button"
                    className="home-abort"
                    onClick={() => void cancel()}
                    title="放弃这次运行（已完成的阶段仍保留在历史里）"
                  >
                    放弃运行
                  </button>
                )}
              </div>
              {detail.run.plan && (
                <div className="home-plan" aria-label="任务划分">
                  <span className="home-plan-scope">{scopeLabel(detail.run.plan.scope)}</span>
                  <span className="home-plan-summary">{detail.run.plan.summary}</span>
                  {detail.run.plan.skipped.length > 0 && (
                    <span
                      className="home-plan-skip"
                      title={detail.run.plan.skipped
                        .map((item) => `${STAGE_DEFINITION_MAP[item.id]?.name ?? item.id}：${item.reason}`)
                        .join("\n")}
                    >
                      跳过 {detail.run.plan.skipped.map((item) => STAGE_DEFINITION_MAP[item.id]?.name ?? item.id).join("、")}
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="home-flow-line">
              <span className="home-flow-line-title">{STAGE_DEFINITIONS.length} 阶段</span>
              <div className="home-flow-nodes" role="img" aria-label={`${STAGE_DEFINITIONS.length} 阶段接力流程`}>
                {STAGE_DEFINITIONS.map((definition, index) => (
                  <span
                    key={definition.id}
                    className="home-flow-node"
                    title={`${String(index + 1).padStart(2, "0")} ${definition.name} · ${
                      definition.role ? ROLE_DEFINITION_MAP[definition.role].name : "引擎"
                    }`}
                  >
                    <i aria-hidden="true" />
                    <em>{String(index + 1).padStart(2, "0")}</em>
                  </span>
                ))}
              </div>
              <span className="home-flow-state">尚未开始</span>
            </div>
          )}
        </section>

        {/* 对话流 */}
        <div className="home-chat" ref={chatRef} role="log" aria-live="polite" onScroll={handleChatScroll}>
          {!detail ? (
            <div className="home-empty">
              <h2>把需求说清楚就行</h2>
              <p>
                在下方描述你要做的产品，我会按上方 {STAGE_DEFINITIONS.length} 个阶段依次接力；先由任务划分官判断需要哪些阶段，
                不需要的部分直接跳过，每一步由哪个 AI 负责、做到哪一步、还剩多少额度都会实时显示。
              </p>
              <div className="home-suggestions">
                {[
                  "做一个团队任务看板 SaaS：支持项目与任务管理、看板拖拽、成员权限、评论通知，提供 REST API 与自动化测试",
                  "做一个企业客户工单系统：多渠道接入、SLA 超时提醒、客服排班与统计看板",
                  "做一个库存管理后台：多仓调拨、批次追溯、扫码出入库与库存预警",
                ].map((suggestion) => (
                  <button key={suggestion} className="home-suggestion" onClick={() => setInput(suggestion)}>
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              <article className="chat-bubble is-user">
                <header>
                  <strong>你</strong>
                  <span>需求</span>
                </header>
                <p>{detail.run.requirement}</p>
                <RunAttachmentList attachments={detail.run.attachments} />
              </article>

              {timeline.length === 0 && (
                <p className="wb-hint">正在准备执行环境…</p>
              )}

              {timeline.map((item) =>
                item.kind === "message" ? renderMessageBubble(item.message) : renderStageBubble(item.record),
              )}

              {detail.run.status === "completed" && (
                <article className="chat-bubble is-ai is-done">
                  <header>
                    <span className="chat-avatar" aria-hidden="true">✓</span>
                    <strong>全部完成</strong>
                    <span className="chat-status is-succeeded">已完成</span>
                  </header>
                  <p className="chat-headline">
                    {detail.run.projectName} 的 {stages.length} 个阶段已全部完成，可到「工作台」查看完整报告与代码产物。
                  </p>
                </article>
              )}
            </>
          )}
        </div>

        <div
          className="composer-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖动调整输入区高度"
          aria-valuemin={160}
          aria-valuemax={420}
          aria-valuenow={composerHeight}
          onPointerDown={startComposerResize}
        />

        {/* 输入区 */}
        {/* 输入区：等待确认时由确认面板直接占用 */}
        {awaitingReview && detail?.run.review && (
          <div className="home-review-slot" style={{ height: composerHeight }}>
            {/* 每步确认：阶段完成就停在这里，等用户放行或退回修改 */}
            {awaitingReview && detail?.run.review && (() => {
          const review = detail.run.review;
          const isStep = review.kind === "step";
          const reviewedStages = review.stages
            .map((stageId) => stages.find((record) => record.stage === stageId))
            .filter((record): record is StageRecord => Boolean(record));
          return (
            <section className="home-review" aria-labelledby="home-review-title" data-review-kind={review.kind}>
              <header className="home-review-head">
                <div>
                  <h2 id="home-review-title">
                    {isStep ? "步骤确认" : "等待确认"}：
                    {review.stages.map((stage) => STAGE_DEFINITION_MAP[stage]?.name ?? stage).join(" / ")}
                  </h2>
                  <p className="home-review-sub">
                    {isStep
                      ? "这一步已经完成。确认后才会把工作交给下一个 AI；不认可就直接退回，让它带着你的意见重做。"
                      : "这一阶段生成了文件，确认后才会写入并进入下一阶段。"}
                  </p>
                </div>
                <div className="home-review-target">
                  <span>{reviewFiles.length > 0 ? "写入工作区" : "当前阶段"}</span>
                  <code>{reviewFiles.length > 0 ? workspace?.path || "未选择工作区" : STAGE_DEFINITION_MAP[detail.run.currentStage]?.name ?? detail.run.currentStage}</code>
                </div>
              </header>

              {isStep && reviewedStages.length > 0 && (
                <div className="home-review-output">
                  {reviewedStages.map((record) => {
                    const reply = toStageReply(record.stage, record.output);
                    return (
                      <article key={record.id} className="home-review-step">
                        <header>
                          <strong>{STAGE_DEFINITION_MAP[record.stage]?.name ?? record.stage}</strong>
                          <span>{record.role ? ROLE_DEFINITION_MAP[record.role].name : "引擎"}</span>
                          {record.attempts > 1 && <span>第 {record.attempts} 次尝试</span>}
                          {record.durationMs > 0 && <span>{(record.durationMs / 1000).toFixed(1)}s</span>}
                        </header>
                        {reply.headline && <p className="home-review-step-headline">{reply.headline}</p>}
                        {reply.points.length > 0 && (
                          <ul>
                            {reply.points.slice(0, 5).map((point, index) => (
                              <li key={`${record.id}-${index}`}>{point}</li>
                            ))}
                          </ul>
                        )}
                        {reply.metrics.length > 0 && (
                          <div className="home-review-step-metrics">
                            {reply.metrics.map((metric) => (
                              <span key={metric}>{metric}</span>
                            ))}
                          </div>
                        )}
                        {record.error && <p className="chat-error">{record.error}</p>}
                      </article>
                    );
                  })}
                  <p className="home-review-more">完整产出可在「工作台」的对应报告页查看。</p>
                </div>
              )}

              {reviewFiles.length > 0 && (
                <>
                  <p className="home-review-hint">
                    {workspace?.path
                      ? `这一阶段生成了 ${reviewFiles.length} 个文件，已直接写入工作区；可以直接修改，确认后保存修改并继续。`
                      : `这一阶段生成了 ${reviewFiles.length} 个文件；还没有选择工作区，文件只保留在产出里。`}
                  </p>
                  <div className="home-review-files">
                    {reviewFiles.map((file, index) => (
                      <details key={file.path} className="home-review-file" open>
                        <summary>
                          <code>{file.path}</code>
                          <span>{file.content.split("\n").length} 行</span>
                        </summary>
                        <textarea
                          value={file.content}
                          onChange={(event) => editReviewFile(index, event.target.value)}
                          spellCheck={false}
                          aria-label={`${file.path} 内容`}
                        />
                      </details>
                    ))}
                  </div>
                </>
              )}

              {rejectOpen && (
                <div className="home-review-reject">
                  <div className="home-reject-mode" role="radiogroup" aria-label="退回范围">
                    {(
                      [
                        ["auto", "让管理模型判断起点", "由兜底模型判断从哪个阶段改，最稳"],
                        ["current", "只重做本步", "确定问题就在本阶段时选这个"],
                        ["restart", "全部打回", "从任务划分重新判断范围"],
                      ] as const
                    ).map(([value, label, hint]) => (
                      <label key={value} className={`home-reject-option ${rejectMode === value ? "is-active" : ""}`} title={hint}>
                        <input
                          type="radio"
                          name="reject-mode"
                          value={value}
                          checked={rejectMode === value}
                          onChange={() => setRejectMode(value)}
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                  <textarea
                    value={rejectFeedback}
                    onChange={(event) => setRejectFeedback(event.target.value)}
                    placeholder="告诉它哪里不对、要改成什么思路。管理模型会判断从哪个阶段开始改，意见会进入重做时的上下文。"
                    rows={3}
                    maxLength={4000}
                    aria-label="退回修改意见"
                  />
                </div>
              )}
              {reviewError && <div className="inline-message is-error" role="alert">{reviewError}</div>}
              <div className="home-review-actions">
                <button
                  className="button button-primary"
                  onClick={() => void confirmReview()}
                  disabled={reviewBusy || (review.kind === "files" && reviewFiles.length === 0)}
                >
                  {reviewBusy ? "处理中" : isStep ? "确认并交给下一个 AI" : "确认并写入工作区"}
                </button>
                {rejectOpen ? (
                  <button className="button button-danger" onClick={() => void rejectReview()} disabled={reviewBusy || !rejectFeedback.trim()}>
                    提交修改意见并重做
                  </button>
                ) : (
                  <button className="button" onClick={() => setRejectOpen(true)} disabled={reviewBusy}>
                    退回修改
                  </button>
                )}
                <button className="button button-danger" onClick={() => void cancelReview()} disabled={reviewBusy}>
                  放弃整个运行
                </button>
                {!rejectOpen && <span>退回不会写入文件，会带着你的意见重做这一步。</span>}
              </div>
            </section>
          );
        })()}
          </div>
        )}
        {/* AI 提问：直接占用输入框，问题多时整体可滚动 */}
        {awaitingInput && detail && detail.run.questions.length > 0 && (
          <div className="home-questions-slot" style={{ height: composerHeight }}>
            <header className="home-questions-slot-head">
              <strong>AI 需要你确认</strong>
              <span>回答后会自动从当前阶段继续；问题多时可滚动查看</span>
            </header>
            <div className="home-questions-scroll">
              {detail.run.questions.map((question) => (
                <div className="home-question" key={question.id}>
                  <p>{question.question}</p>
                  {question.options.length > 0 && (
                    <div className="home-question-options">
                      {question.options.map((option) => (
                        <button
                          key={option}
                          type="button"
                          className="home-question-option"
                          onClick={() =>
                            setInput((current) => (current.trim() ? `${current.trim()}\n${option}` : option))
                          }
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  )}
                  {question.why && <span className="home-question-why">{question.why}</span>}
                </div>
              ))}
            </div>
            <div className="home-questions-answer">
              <textarea
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder="回答 AI 的问题…"
                rows={3}
                aria-label="回答 AI 的问题"
              />
              <button
                className="button button-primary"
                onClick={() => void submitComposer()}
                disabled={!input.trim() || busy}
              >
                {busy ? "处理中" : "回答并继续"}
              </button>
            </div>
          </div>
        )}

        <form
          className="home-composer"
          data-mode={running ? "running" : awaitingInput ? "answer" : resumable ? "continue" : "new"}
          data-drop-kind={dropKind ?? undefined}
          data-has-attachments={attachments.length > 0 ? "true" : undefined}
          style={{
            "--composer-height": `${composerHeight}px`,
            ...(awaitingReview && detail?.run.review ? { display: "none" } : {}),
            ...(awaitingInput && detail?.run.questions.length ? { display: "none" } : {}),
          } as CSSProperties}
          onSubmit={(event) => {
            event.preventDefault();
            void submitComposer();
          }}
        >
          {dropKind && <ComposerDropHint kind={dropKind} count={dropCount} />}
          {awaitingInput && detail && detail.run.questions.length > 0 && (
            <section className="home-questions" aria-label="AI 提问">
              <header>
                <strong>AI 需要你确认</strong>
                <span>回答后会自动从当前阶段继续，不需要重新开始</span>
              </header>
              {detail.run.questions.map((question) => (
                <div className="home-question" key={question.id}>
                  <p>{question.question}</p>
                  {question.options.length > 0 && (
                    <div className="home-question-options">
                      {question.options.map((option) => (
                        <button
                          key={option}
                          type="button"
                          className="home-question-option"
                          onClick={() =>
                            setInput((current) => (current.trim() ? `${current.trim()}\n${option}` : option))
                          }
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  )}
                  {question.why && <span className="home-question-why">{question.why}</span>}
                </div>
              ))}
            </section>
          )}
          <div className="home-run-head">
            <input
              className="home-project-name"
              value={projectName}
              onChange={(event) => setProjectName(event.target.value)}
              placeholder={detail ? "当前运行的项目名称" : "项目名称（可选）"}
              maxLength={120}
              disabled={Boolean(detail) || busy}
              aria-label="项目名称"
            />
          </div>
          <ComposerAttachmentBar
            attachments={attachments}
            disabled={!canAttach}
            onRemove={removeAttachment}
          />
          {attachmentError && (
            <p className="composer-attachment-error" role="alert">{attachmentError}</p>
          )}
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onPaste={handlePaste}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submitComposer();
              }
            }}
            placeholder={composerHint}
            rows={3}
            maxLength={4000}
            disabled={composerDisabled}
            data-testid="home-composer-input"
          />
          <div className="home-composer-actions">
            <label
              className={`home-step-review ${stepReview ? "is-on" : ""}`}
              title="开启后：每个 AI 阶段完成都会暂停，等你确认或退回修改，再交给下一个 AI"
            >
              <input
                type="checkbox"
                checked={stepReview}
                onChange={() => void toggleStepReview()}
                aria-label="每步确认"
                data-testid="home-step-review"
              />
              <span>每步确认</span>
            </label>
            <div className={`home-ai-slider ${running || awaitingReview ? "is-disabled" : ""}`} title={levelDefinition.summary}>
              <div className="home-ai-slider-head">
                <span>AI 程度</span>
                <strong>{levelDefinition.label}</strong>
              </div>
              <input
                type="range"
                min={0}
                max={AI_LEVEL_DEFINITIONS.length - 1}
                step={1}
                value={Math.max(0, AI_LEVEL_DEFINITIONS.findIndex((item) => item.id === level))}
                onChange={(event) => {
                  const next = AI_LEVEL_DEFINITIONS[Number(event.target.value)];
                  if (next) onAiLevelChange(next.id);
                }}
                disabled={running || awaitingReview}
                aria-label="AI 程度"
                style={{
                  "--ai-level": `${(Math.max(0, AI_LEVEL_DEFINITIONS.findIndex((item) => item.id === level)) / (AI_LEVEL_DEFINITIONS.length - 1)) * 100}%`,
                } as CSSProperties}
              />
              <div className="home-ai-slider-ticks" aria-hidden="true">
                {AI_LEVEL_DEFINITIONS.map((item) => (
                  <span key={item.id} className={item.id === level ? "is-active" : ""}>{item.label}</span>
                ))}
              </div>
            </div>
            {running && (
              <button type="button" className="wb-button" onClick={() => void pauseRun()} disabled={busy}>
                暂停
              </button>
            )}
            <button
              type="submit"
              className="wb-button is-primary"
              data-testid="home-composer-submit"
              disabled={
                busy ||
                blocked ||
                awaitingReview ||
                attachmentsLoading ||
                attachmentsInvalid ||
                (!detail && !input.trim() && attachments.length === 0) ||
                (awaitingInput && !input.trim())
              }
            >
              {busy
                ? "处理中"
                : attachmentsLoading
                  ? "读取附件"
                  : running
                    ? "打断并补充"
                    : awaitingInput
                      ? "回答并继续"
                      : resumable
                        ? input.trim()
                          ? "补充并继续"
                          : "继续运行"
                        : "发送"}
            </button>
          </div>
        </form>
      </div>

      {workspaceDockOpen && (
        <>
          <div
            className="workspace-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整工作区栏宽度"
            aria-valuemin={220}
            aria-valuemax={420}
            aria-valuenow={dockWidth}
            onPointerDown={startDockResize}
          />
          <WorkspaceDock
            workspace={workspace}
            onPick={() => void pickWorkspace()}
            onExpand={() => setFileBrowserOpen(true)}
            refreshToken={workspaceRefresh}
          />
        </>
      )}

      <div
        className="home-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整右侧额度栏宽度"
        aria-valuemin={260}
        aria-valuemax={620}
        aria-valuenow={sideWidth}
        onPointerDown={startResize}
      />

      <QuotaPanel quota={quota} onSetQuota={setQuotaFor} onResetUsage={resetUsage} onSaveBalanceConfig={saveBalanceConfig} />

      {manualOpen &&
        createPortal(
          <div
            className="app-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="使用说明书"
            onClick={(event) => {
              if (event.target === event.currentTarget) setManualOpen(false);
            }}
          >
            <div className="app-modal app-manual-modal">
              <button className="app-modal-close" onClick={() => setManualOpen(false)}>关闭</button>
              <ManualPanel />
            </div>
          </div>,
          document.body,
        )}

      {fileBrowserOpen &&
        createPortal(
          <div
            className="app-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="工作区文件"
            onClick={(event) => {
              if (event.target === event.currentTarget) setFileBrowserOpen(false);
            }}
          >
            <div className="app-modal app-file-modal">
              <button className="app-modal-close" onClick={() => setFileBrowserOpen(false)}>关闭</button>
              <FileBrowserPanel initialPath={workspace?.path} />
            </div>
          </div>,
          document.body,
        )}
      {previewFile && (
        <FilePreviewModal
          path={previewFile.path}
          content={previewFile.content}
          caption={`${previewFile.stage} · ${previewFile.role}`}
          {...(previewFile.openPath ? { openPath: previewFile.openPath } : {})}
          onClose={() => setPreviewFile(null)}
        />
      )}
    </div>
  );
}




