import {
  API_PROVIDERS,
  SEARCH_PROVIDERS,
  type ApiEndpointInput,
  type LlmStreamTestInput,
  type ModelListInput,
  type SearchConfigInput,
} from "./types";
import { isRoleId, type RoleId } from "./roles";
import { isStageId, type WorkflowStartInput } from "./workflow";
import { AI_LEVEL_IDS, isAiLevel, type AiLevel } from "./ai-level";
import { normalizeEndpointBaseUrl, normalizeEndpointProtocol, normalizeModelName } from "./provider-catalog";
import {
  globToRegExp,
  PERMISSION_KINDS,
  PERMISSION_LISTS,
  type PermissionKind,
  type PermissionList,
  type PermissionRuleInput,
  type PermissionTarget,
} from "./permissions";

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

function optionalSecret(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new Error("API Key 格式无效");
  if (value.length > 8192) throw new Error("API Key 长度异常");
  return value.trim();
}

function normalizeHttpUrl(value: unknown): string {
  const raw = requiredText(value, "Base URL", 2048);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Base URL 不是有效地址，例如 https://api.openai.com/v1");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Base URL 仅支持 HTTP 或 HTTPS");
  }
  if (url.username || url.password) {
    throw new Error("Base URL 不能包含用户名或密码");
  }
  return url.toString().replace(/\/+$/, "");
}

export function validateApiEndpointInput(input: unknown): ApiEndpointInput {
  if (!input || typeof input !== "object") throw new Error("端点配置格式无效");
  const value = input as Partial<ApiEndpointInput>;
  if (typeof value.provider !== "string" || !(API_PROVIDERS as readonly string[]).includes(value.provider)) {
    throw new Error("请选择有效的模型服务商");
  }
  if (value.id !== undefined && (typeof value.id !== "string" || value.id.length > 100)) {
    throw new Error("端点 ID 格式无效");
  }
  if (
    value.quotaTokens !== undefined &&
    (typeof value.quotaTokens !== "number" ||
      !Number.isFinite(value.quotaTokens) ||
      value.quotaTokens < 0 ||
      value.quotaTokens > 1e12)
  ) {
    throw new Error("额度上限必须是不小于 0 的数字");
  }
  const baseUrl = normalizeEndpointBaseUrl(normalizeHttpUrl(value.baseUrl));
  const model = normalizeModelName(requiredText(value.model, "模型名称", 200));
  const apiKey = optionalSecret(value.apiKey);
  return {
    id: value.id,
    // 请求协议根据地址/密钥/模型自动识别，避免手动选错导致 401 或 400
    provider: normalizeEndpointProtocol(value.provider as ApiEndpointInput["provider"], {
      baseUrl,
      model,
      ...(apiKey !== undefined ? { apiKey } : {}),
    }),
    baseUrl,
    apiKey,
    model,
    supportsReasoning: value.supportsReasoning === true,
    enabled: value.enabled !== false,
    ...(value.quotaTokens !== undefined ? { quotaTokens: Math.round(value.quotaTokens) } : {}),
  };
}

export function validateQuotaTokens(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1e12) {
    throw new Error("额度上限必须是不小于 0 的数字");
  }
  return Math.round(value);
}

export function validateModelListInput(input: unknown): ModelListInput {
  if (!input || typeof input !== "object") throw new Error("模型列表参数格式无效");
  const value = input as Partial<ModelListInput>;
  if (typeof value.provider !== "string" || !(API_PROVIDERS as readonly string[]).includes(value.provider)) {
    throw new Error("请选择有效的模型服务商");
  }
  if (value.endpointId !== undefined && (typeof value.endpointId !== "string" || value.endpointId.length > 100)) {
    throw new Error("端点 ID 格式无效");
  }
  return {
    provider: value.provider as ModelListInput["provider"],
    baseUrl: normalizeHttpUrl(value.baseUrl),
    ...(value.apiKey !== undefined ? { apiKey: optionalSecret(value.apiKey) } : {}),
    ...(value.endpointId ? { endpointId: value.endpointId } : {}),
  };
}

export function validateSearchQuery(value: unknown): string {
  return requiredText(value, "搜索关键词", 500);
}

export function validatePublicHttpUrl(value: unknown): string {
  const url = normalizeHttpUrl(value);
  let hostname = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
  const blocked = (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    !hostname.includes(".") && !hostname.includes(":") ||
    hostname === "0.0.0.0" ||
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^169\.254\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(hostname) ||
    /^198\.18\./.test(hostname) ||
    hostname === "::1" || hostname === "::" ||
    /^f[cd]/.test(hostname) ||
    /^fe80:/.test(hostname)
  );
  if (blocked) throw new Error("为安全起见，禁止抓取本机、内网或保留地址");
  return url;
}

export function validateSearchConfigInput(input: unknown): SearchConfigInput {
  if (!input || typeof input !== "object") throw new Error("搜索配置格式无效");
  const value = input as Partial<SearchConfigInput>;
  if (
    typeof value.provider !== "string" ||
    !(SEARCH_PROVIDERS as readonly string[]).includes(value.provider)
  ) {
    throw new Error("请选择有效的搜索引擎");
  }
  if (!Number.isInteger(value.maxResults) || Number(value.maxResults) < 1 || Number(value.maxResults) > 20) {
    throw new Error("搜索结果数量必须是 1 到 20 之间的整数");
  }
  return {
    provider: value.provider as SearchConfigInput["provider"],
    apiKey: optionalSecret(value.apiKey),
    maxResults: Number(value.maxResults),
    enabled: value.enabled !== false,
  };
}

export function validateRoleId(value: unknown): RoleId {
  if (!isRoleId(value)) throw new Error("角色 ID 无效");
  return value;
}

export function validateEndpointIdOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || value.length > 100) throw new Error("端点 ID 无效");
  return value;
}

export function validateRunIdOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || value.length > 100) throw new Error("运行 ID 无效");
  return value;
}

export function validateCommandInput(toolId: unknown, command: unknown): { toolId: string; command: string } {
  return {
    toolId: requiredText(toolId, "工具标识", 100),
    command: requiredText(command, "命令", 4000),
  };
}

export function validateLlmStreamTestInput(input: unknown): LlmStreamTestInput {
  if (!input || typeof input !== "object") throw new Error("模型测试参数格式无效");
  const value = input as Partial<LlmStreamTestInput>;
  return {
    endpointId: requiredText(value.endpointId, "端点", 100),
    prompt: requiredText(value.prompt, "提示词", 8000),
    ...(value.systemPrompt ? { systemPrompt: requiredText(value.systemPrompt, "系统提示词", 8000) } : {}),
  };
}

/** AI 程度：只接受 off / low / high / max */
export function validateAiLevel(value: unknown): AiLevel {
  if (!isAiLevel(value)) {
    throw new Error(`AI 程度无效，可选值：${AI_LEVEL_IDS.join(" / ")}`);
  }
  return value;
}

/** 权限规则：名单、匹配维度与 glob 模式 */
export function validatePermissionRuleInput(input: unknown): PermissionRuleInput {
  if (!input || typeof input !== "object") throw new Error("权限规则格式无效");
  const value = input as Partial<PermissionRuleInput>;

  if (typeof value.list !== "string" || !(PERMISSION_LISTS as readonly string[]).includes(value.list)) {
    throw new Error("请选择有效的名单类型");
  }
  if (typeof value.kind !== "string" || !(PERMISSION_KINDS as readonly string[]).includes(value.kind)) {
    throw new Error("请选择有效的匹配维度");
  }
  if (value.id !== undefined && (typeof value.id !== "string" || value.id.length > 100)) {
    throw new Error("规则 ID 格式无效");
  }
  if (value.note !== undefined && typeof value.note !== "string") {
    throw new Error("备注格式无效");
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error("启用状态格式无效");
  }

  const pattern = requiredText(value.pattern, "匹配模式", 200);
  if (/[ -]/.test(pattern)) throw new Error("匹配模式不能包含控制字符");
  // 提前验证 glob 可编译，避免运行时抛错
  try {
    globToRegExp(pattern);
  } catch {
    throw new Error("匹配模式不是合法的 glob");
  }

  return {
    ...(value.id ? { id: value.id } : {}),
    list: value.list as PermissionList,
    kind: value.kind as PermissionKind,
    pattern,
    note: value.note ? value.note.trim().slice(0, 200) : "",
    ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
  };
}

/** 权限判定试算：只需要动作类型与可选字段 */
export function validatePermissionTarget(input: unknown): PermissionTarget {
  if (!input || typeof input !== "object") throw new Error("判定参数格式无效");
  const value = input as Partial<PermissionTarget>;
  if (value.action !== "execute_local" && value.action !== "search" && value.action !== "fetch_page" && value.action !== "read_file") {
    throw new Error("动作类型无效");
  }
  const target: PermissionTarget = { action: value.action };
  if (typeof value.tool === "string" && value.tool.trim()) target.tool = value.tool.trim().slice(0, 100);
  if (typeof value.command === "string" && value.command.trim()) target.command = value.command.trim().slice(0, 4000);
  if (typeof value.domain === "string" && value.domain.trim()) target.domain = value.domain.trim().slice(0, 255);
  if (typeof value.path === "string" && value.path.trim()) target.path = value.path.trim().slice(0, 1000);
  return target;
}

export function validateWorkflowStartInput(input: unknown): WorkflowStartInput {
  if (!input || typeof input !== "object") throw new Error("运行参数格式无效");
  const value = input as Partial<WorkflowStartInput>;
  const failStages: WorkflowStartInput["failStages"] = [];

  if (value.failStages !== undefined) {
    if (!Array.isArray(value.failStages)) throw new Error("失败注入参数无效");
    if (value.failStages.length > 12) throw new Error("失败注入项过多");
    for (const item of value.failStages) {
      if (!item || typeof item !== "object") throw new Error("失败注入参数无效");
      const entry = item as { stage?: unknown; times?: unknown };
      if (!isStageId(entry.stage)) throw new Error("失败注入的阶段无效");
      if (!Number.isInteger(entry.times) || Number(entry.times) < 0 || Number(entry.times) > 5) {
        throw new Error("失败次数必须是 0 到 5 之间的整数");
      }
      failStages.push({ stage: entry.stage, times: Number(entry.times) });
    }
  }

  return {
    projectName: requiredText(value.projectName, "项目名称", 120),
    requirement: requiredText(value.requirement, "需求描述", 4000),
    ...(failStages.length > 0 ? { failStages } : {}),
  };
}

/** 运行内补充说明/回答：允许换行，长度与首次需求一致 */
export function validateWorkflowMessage(value: unknown): string {
  if (typeof value !== "string") throw new Error("补充内容必须是文本");
  const text = value.trim();
  if (!text) throw new Error("补充内容不能为空");
  if (text.length > 4000) throw new Error("补充内容不能超过 4000 字");
  return text;
}
