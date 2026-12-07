import { extractJsonCandidates, jsonCandidateTexts, repairJsonValues, stripMarkdownFence } from "./json-repair";

/**
 * 文档 5.2：AI 输出动作标签，前端拦截后由引擎执行。
 * 这里只做识别与规范化，真正的权限判断在主进程拦截器里完成。
 */
export type AgentAction =
  | { action: "execute_local"; tool: string; command: string }
  | { action: "search"; query: string }
  | { action: "fetch_page"; url: string }
  | { action: "read_file"; path: string }
  | { action: "write_file"; path: string; content: string }
  | { action: "request_access"; kind: "workspace" | "elevated"; reason: string; path: string }
  | {
      action: "edit_file";
      path: string;
      oldText: string;
      newText: string;
      replaceAll: boolean;
    };

export const ACTION_KINDS = [
  "execute_local",
  "search",
  "fetch_page",
  "read_file",
  "write_file",
  "edit_file",
  "request_access",
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** 反问用户不是可执行动作，单独识别，不经过权限拦截器 */
export const ASK_USER_ACTION = "ask_user";

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function normalizeAction(value: unknown): AgentAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const action = textOf(record.action);

  if (action === "execute_local") {
    const tool = textOf(record.tool);
    const command = textOf(record.command);
    if (!tool || !command) return null;
    return { action: "execute_local", tool, command };
  }

  if (action === "search") {
    const query = textOf(record.query);
    if (!query) return null;
    return { action: "search", query };
  }

  if (action === "fetch_page") {
    const url = textOf(record.url);
    if (!url) return null;
    return { action: "fetch_page", url };
  }

  if (action === "read_file") {
    const path = textOf(record.path);
    if (!path) return null;
    return { action: "read_file", path };
  }

  if (action === "request_access") {
    const kind = textOf(record.kind) === "elevated" ? "elevated" : "workspace";
    const reason = textOf(record.reason) || "需要访问工作区外的资源";
    const path = textOf(record.path);
    return { action: "request_access", kind, reason, path };
  }

  if (action === "write_file") {
    const path = textOf(record.path);
    const content = typeof record.content === "string" ? record.content : "";
    if (!path || content.length === 0) return null;
    return { action: "write_file", path, content };
  }

  if (action === "edit_file") {
    const path = textOf(record.path);
    const oldText =
      typeof record.old_text === "string"
        ? record.old_text
        : typeof record.oldText === "string"
          ? record.oldText
          : "";
    const newText =
      typeof record.new_text === "string"
        ? record.new_text
        : typeof record.newText === "string"
          ? record.newText
          : "";
    if (!path || oldText.length === 0) return null;
    return {
      action: "edit_file",
      path,
      oldText,
      newText,
      replaceAll: record.replace_all === true || record.replaceAll === true,
    };
  }

  return null;
}

/**
 * 从模型输出中提取全部动作标签。
 * 支持：纯 JSON、markdown 代码块、JSON 前后夹带解释文字、多个动作并列。
 */
export function parseAgentActions(text: string): AgentAction[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const actions: AgentAction[] = [];
  const seen = new Set<string>();

  const push = (value: unknown) => {
    const normalized = normalizeAction(value);
    if (!normalized) return;
    const key = JSON.stringify(normalized);
    if (seen.has(key)) return;
    seen.add(key);
    actions.push(normalized);
  };

  const parseInto = (candidate: string) => {
    for (const { value } of repairJsonValues(candidate)) {
      if (Array.isArray(value)) value.forEach(push);
      else push(value);
    }
  };

  const stripped = stripMarkdownFence(text);
  parseInto(stripped);
  for (const candidate of extractJsonCandidates(text)) {
    if (candidate !== stripped) parseInto(candidate);
  }
  // 候选文本里包含被截断/需要修复的片段时再兜一层
  if (actions.length === 0) {
    for (const candidate of jsonCandidateTexts(text)) parseInto(candidate);
  }

  return actions;
}

/** 模型反问用户的问题 */
export interface AskUserQuestion {
  question: string;
  options: string[];
  why: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseQuestionItem(value: unknown): AskUserQuestion | null {
  if (typeof value === "string") {
    const question = value.trim().slice(0, 600);
    return question ? { question, options: [], why: "" } : null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const question = (textOf(record.question) || textOf(record.text) || textOf(record.q)).slice(0, 600);
  if (!question) return null;
  const options = Array.isArray(record.options)
    ? record.options
        .map((option) => textOf(option).slice(0, 120))
        .filter((option) => option.length > 0)
        .slice(0, 6)
    : [];
  return {
    question,
    options,
    why: (textOf(record.why) || textOf(record.reason)).slice(0, 400),
  };
}

/**
 * 识别 `{"action":"ask_user","questions":[...]}`。
 * 与动作标签一样兼容 markdown 包裹、解释文字与轻微 JSON 损坏。
 */
export function parseAskUser(text: string): AskUserQuestion[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const questions: AskUserQuestion[] = [];
  const candidates = [stripMarkdownFence(text), ...extractJsonCandidates(text), ...jsonCandidateTexts(text)];

  const consider = (value: unknown) => {
    const record = asRecord(value);
    if (!record) return;
    if (textOf(record.action) !== ASK_USER_ACTION) return;
    const list = Array.isArray(record.questions) ? record.questions : [record];
    for (const item of list) {
      const question = parseQuestionItem(item);
      if (!question) continue;
      if (questions.some((existing) => existing.question === question.question)) continue;
      questions.push(question);
      if (questions.length >= 3) return;
    }
  };

  for (const candidate of candidates) {
    for (const { value } of repairJsonValues(candidate)) {
      consider(value);
      if (questions.length >= 3) return questions;
    }
  }
  return questions;
}

export function describeAction(action: AgentAction): string {
  switch (action.action) {
    case "execute_local":
      return `调用本地工具 ${action.tool}：${action.command}`;
    case "search":
      return `联网搜索：${action.query}`;
    case "fetch_page":
      return `抓取网页正文：${action.url}`;
    case "read_file":
      return `读取工作区文件：${action.path}`;
    case "write_file":
      return `写入工作区文件：${action.path}（${action.content.length} 字符）`;
    case "edit_file":
      return `修改工作区文件：${action.path}（替换 ${action.oldText.slice(0, 40)}…）`;
    case "request_access":
      return `向用户申请${action.kind === "elevated" ? "更高权限" : "工作区外访问"}：${action.reason}${action.path ? `（${action.path}）` : ""}`;
  }
}

