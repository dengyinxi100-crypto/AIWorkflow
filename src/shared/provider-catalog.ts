import type { ApiProvider } from "./types";

/**
 * 供应商目录：用于「模型接入」页的自动匹配与模型搜索。
 *
 * 说明：内置模型清单只是**兜底参考**，各家模型版本更新很快，
 * 实际可用模型以「拉取供应商模型」在线返回的列表为准。
 */

export interface VendorModel {
  id: string;
  /** 中文说明，便于搜索 */
  label?: string;
  reasoning?: boolean;
}

export interface VendorDefinition {
  id: string;
  name: string;
  /** 请求协议：决定主进程如何拼装请求与模型列表接口 */
  protocol: ApiProvider;
  baseUrl: string;
  /** Base URL 自动匹配用（小写，可带端口） */
  hosts: string[];
  /** API Key 前缀自动匹配用，按长度优先 */
  keyPrefixes: string[];
  models: VendorModel[];
  region: "domestic" | "international" | "local";
  note?: string;
}

const m = (id: string, label?: string, reasoning = false): VendorModel => ({ id, label, reasoning });

export const VENDOR_CATALOG: readonly VendorDefinition[] = [
  // ───────────── 国内 ─────────────
  {
    id: "dashscope",
    name: "阿里云百炼（通义千问）",
    protocol: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    hosts: ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"],
    keyPrefixes: ["sk-"],
    region: "domestic",
    models: [
      m("qwen3-max", "通义千问旗舰"),
      m("qwen3-max-preview", "通义千问旗舰预览"),
      m("qwen-plus", "通义千问均衡"),
      m("qwen-turbo", "通义千问高速"),
      m("qwen-max", "通义千问上一代旗舰"),
      m("qwen3-coder-plus", "代码专用"),
      m("qwq-plus", "推理模型", true),
      m("deepseek-r1", "托管 DeepSeek R1", true),
      m("deepseek-v3", "托管 DeepSeek V3"),
      m("qwen-vl-max", "视觉多模态"),
    ],
  },
  {
    id: "zhipu",
    name: "智谱 BigModel（GLM）",
    protocol: "openai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    hosts: ["open.bigmodel.cn"],
    keyPrefixes: [],
    region: "domestic",
    note: "密钥形如 id.secret",
    models: [
      m("glm-4.6", "GLM 旗舰"),
      m("glm-4-plus", "GLM 增强"),
      m("glm-4-air", "GLM 轻量"),
      m("glm-4-flash", "GLM 免费高速"),
      m("glm-z1-air", "GLM 推理", true),
      m("glm-4v-plus", "视觉多模态"),
    ],
  },
  {
    id: "moonshot",
    name: "月之暗面（Kimi 国内）",
    protocol: "openai",
    baseUrl: "https://api.moonshot.cn/v1",
    hosts: ["api.moonshot.cn"],
    keyPrefixes: ["sk-"],
    region: "domestic",
    note: "国内平台密钥只能配 api.moonshot.cn；国际密钥请选「Kimi 国际」",
    models: [
      m("kimi-k3.1-pro", "Kimi K3.1 Pro 旗舰", true),
      m("kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro 高速", true),
      m("kimi-k3", "Kimi K3", true),
      m("kimi-k2-0905-preview", "Kimi K2"),
      m("kimi-k2-turbo-preview", "Kimi K2 高速"),
      m("kimi-latest", "Kimi 自动指向最新"),
      m("moonshot-v1-8k", "8K 上下文"),
      m("moonshot-v1-32k", "32K 上下文"),
      m("moonshot-v1-128k", "128K 上下文"),
    ],
  },
  {
    id: "moonshot-intl",
    name: "Moonshot AI（Kimi 国际）",
    protocol: "openai",
    baseUrl: "https://api.moonshot.ai/v1",
    hosts: ["api.moonshot.ai"],
    keyPrefixes: ["sk-"],
    region: "international",
    note: "国际平台密钥只能配 api.moonshot.ai；国内密钥请选「Kimi 国内」",
    models: [
      m("kimi-k3.1-pro", "Kimi K3.1 Pro 旗舰", true),
      m("kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro 高速", true),
      m("kimi-k3", "Kimi K3", true),
      m("kimi-k2-0905-preview", "Kimi K2"),
      m("kimi-k2-turbo-preview", "Kimi K2 高速"),
      m("kimi-latest", "Kimi 自动指向最新"),
    ],
  },
  {
    id: "volcengine",
    name: "火山方舟（豆包）",
    protocol: "openai",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    hosts: ["ark.cn-beijing.volces.com", "ark.cn-shanghai.volces.com", "volces.com"],
    keyPrefixes: [],
    region: "domestic",
    note: "也可填写推理接入点 ID（ep-xxxx）",
    models: [
      m("doubao-1-5-pro-32k", "豆包 Pro"),
      m("doubao-1-5-lite-32k", "豆包 Lite"),
      m("doubao-1-5-vision-pro-32k", "豆包视觉"),
      m("doubao-seed-1-6", "豆包 Seed"),
      m("deepseek-r1", "托管 DeepSeek R1", true),
      m("deepseek-v3", "托管 DeepSeek V3"),
    ],
  },
  {
    id: "qianfan",
    name: "百度千帆（文心一言）",
    protocol: "openai",
    baseUrl: "https://qianfan.baidubce.com/v2",
    hosts: ["qianfan.baidubce.com"],
    keyPrefixes: [],
    region: "domestic",
    models: [
      m("ernie-4.5-turbo-128k", "文心 4.5"),
      m("ernie-4.0-turbo-8k", "文心 4.0"),
      m("ernie-x1-turbo", "文心推理", true),
      m("ernie-speed-8k", "文心高速"),
    ],
  },
  {
    id: "spark",
    name: "讯飞星火",
    protocol: "openai",
    baseUrl: "https://spark-api-open.xf-yun.com/v1",
    hosts: ["spark-api-open.xf-yun.com"],
    keyPrefixes: [],
    region: "domestic",
    models: [
      m("spark-4.0-ultra", "星火旗舰"),
      m("spark-max-32k", "星火 Max"),
      m("spark-pro-128k", "星火 Pro"),
      m("spark-lite-32k", "星火 Lite"),
    ],
  },
  {
    id: "hunyuan",
    name: "腾讯混元",
    protocol: "openai",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    hosts: ["api.hunyuan.cloud.tencent.com", "hunyuan.tencentcloudapi.com"],
    keyPrefixes: ["sk-"],
    region: "domestic",
    models: [
      m("hunyuan-turbos", "混元旗舰"),
      m("hunyuan-t1", "混元推理", true),
      m("hunyuan-pro", "混元 Pro"),
      m("hunyuan-lite", "混元 Lite"),
      m("hunyuan-turbos-longctx", "混元长上下文"),
    ],
  },
  {
    id: "minimax",
    name: "MiniMax",
    protocol: "openai",
    baseUrl: "https://api.minimax.cn/v1",
    hosts: ["api.minimax.cn", "api.minimaxi.chat", "api.minimax.chat"],
    keyPrefixes: [],
    region: "domestic",
    note: "OpenAI 兼容用 api.minimax.cn/v1；Anthropic 兼容用 api.minimax.cn/anthropic；旧地址 api.minimaxi.chat 已迁移",
    models: [
      m("MiniMax-M4", "MiniMax M4 原生多模态旗舰", true),
      m("MiniMax-M3.1-Flash", "MiniMax M3.1 Flash 长上下文", true),
      m("MiniMax-M3", "MiniMax M3 原生多模态", true),
    ],
  },
  {
    id: "baichuan",
    name: "百川智能",
    protocol: "openai",
    baseUrl: "https://api.baichuan-ai.com/v1",
    hosts: ["api.baichuan-ai.com"],
    keyPrefixes: ["sk-"],
    region: "domestic",
    models: [m("Baichuan4", "百川 4"), m("Baichuan4-Turbo", "百川 4 高速"), m("Baichuan4-Air", "百川 4 轻量")],
  },
  {
    id: "yi",
    name: "零一万物（Yi）",
    protocol: "openai",
    baseUrl: "https://api.lingyiwanwu.com/v1",
    hosts: ["api.lingyiwanwu.com"],
    keyPrefixes: ["sk-"],
    region: "domestic",
    models: [m("yi-large", "Yi 旗舰"), m("yi-lightning", "Yi 高速"), m("yi-medium", "Yi 均衡")],
  },
  {
    id: "stepfun",
    name: "阶跃星辰",
    protocol: "openai",
    baseUrl: "https://api.stepfun.com/v1",
    hosts: ["api.stepfun.com"],
    keyPrefixes: ["sk-"],
    region: "domestic",
    models: [m("step-2-16k", "Step 2"), m("step-1-32k", "Step 1"), m("step-1-flash", "Step 1 高速")],
  },
  {
    id: "siliconflow",
    name: "硅基流动 SiliconFlow",
    protocol: "openai",
    baseUrl: "https://api.siliconflow.cn/v1",
    hosts: ["api.siliconflow.cn"],
    keyPrefixes: ["sk-"],
    region: "domestic",
    models: [
      m("Qwen/Qwen3-235B-A22B", "通义千问 3"),
      m("deepseek-ai/DeepSeek-V3", "DeepSeek V3"),
      m("deepseek-ai/DeepSeek-R1", "DeepSeek R1", true),
      m("zai-org/GLM-4.6", "GLM 4.6"),
      m("moonshotai/Kimi-K2-Instruct", "Kimi K2"),
    ],
  },
  {
    id: "modelscope",
    name: "魔搭 ModelScope",
    protocol: "openai",
    baseUrl: "https://api-inference.modelscope.cn/v1",
    hosts: ["api-inference.modelscope.cn"],
    keyPrefixes: ["ms-"],
    region: "domestic",
    models: [
      m("Qwen/Qwen3-235B-A22B", "通义千问 3"),
      m("deepseek-ai/DeepSeek-V3", "DeepSeek V3"),
      m("deepseek-ai/DeepSeek-R1", "DeepSeek R1", true),
    ],
  },

  // ───────────── 国际 ─────────────
  {
    id: "openai",
    name: "OpenAI",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    hosts: ["api.openai.com"],
    keyPrefixes: ["sk-proj-", "sk-"],
    region: "international",
    models: [
      m("gpt-5", "GPT-5 旗舰", true),
      m("gpt-5-mini", "GPT-5 轻量", true),
      m("gpt-5-nano", "GPT-5 极速", true),
      m("gpt-4.1", "GPT-4.1"),
      m("gpt-4.1-mini", "GPT-4.1 轻量"),
      m("gpt-4.1-nano", "GPT-4.1 极速"),
      m("gpt-4o", "GPT-4o"),
      m("gpt-4o-mini", "GPT-4o 轻量"),
      m("o3", "o3 推理", true),
      m("o4-mini", "o4-mini 推理", true),
      m("o3-mini", "o3-mini 推理", true),
      m("o1", "o1 推理", true),
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    hosts: ["api.anthropic.com"],
    keyPrefixes: ["sk-ant-"],
    region: "international",
    models: [
      m("claude-sonnet-4-5", "Claude Sonnet 4.5"),
      m("claude-opus-4-1", "Claude Opus 4.1"),
      m("claude-haiku-4-5", "Claude Haiku 4.5"),
      m("claude-3-7-sonnet-latest", "Claude 3.7 Sonnet"),
      m("claude-3-5-haiku-latest", "Claude 3.5 Haiku"),
    ],
  },
  {
    id: "gemini",
    name: "Google Gemini",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    hosts: ["generativelanguage.googleapis.com"],
    keyPrefixes: ["AIza"],
    region: "international",
    models: [
      m("gemini-2.5-pro", "Gemini 2.5 Pro", true),
      m("gemini-2.5-flash", "Gemini 2.5 Flash", true),
      m("gemini-2.5-flash-lite", "Gemini 2.5 轻量"),
      m("gemini-2.0-flash", "Gemini 2.0 Flash"),
      m("gemini-1.5-pro", "Gemini 1.5 Pro"),
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "deepseek",
    baseUrl: "https://api.deepseek.com",
    hosts: ["api.deepseek.com"],
    keyPrefixes: ["sk-"],
    region: "international",
    note: "OpenAI 兼容用 https://api.deepseek.com；Anthropic 兼容用 https://api.deepseek.com/anthropic",
    models: [
      m("deepseek-flash", "DeepSeek V4.1 Flash（1M 上下文）", true),
      m("deepseek-v4-pro", "DeepSeek V4 Pro 旗舰", true),
      m("deepseek-chat", "DeepSeek 旧版对话模型（兼容保留）"),
      m("deepseek-reasoner", "DeepSeek 旧版推理模型（兼容保留）", true),
    ],
  },
  {
    id: "xai",
    name: "xAI（Grok）",
    protocol: "openai",
    baseUrl: "https://api.x.ai/v1",
    hosts: ["api.x.ai"],
    keyPrefixes: ["xai-"],
    region: "international",
    models: [
      m("grok-4", "Grok 4", true),
      m("grok-4-fast", "Grok 4 高速"),
      m("grok-3", "Grok 3"),
      m("grok-3-mini", "Grok 3 轻量", true),
      m("grok-2", "Grok 2"),
    ],
  },
  {
    id: "mistral",
    name: "Mistral AI",
    protocol: "openai",
    baseUrl: "https://api.mistral.ai/v1",
    hosts: ["api.mistral.ai"],
    keyPrefixes: [],
    region: "international",
    models: [
      m("mistral-large-latest", "Mistral 旗舰"),
      m("mistral-medium-latest", "Mistral 均衡"),
      m("mistral-small-latest", "Mistral 轻量"),
      m("codestral-latest", "代码专用"),
      m("ministral-8b-latest", "小模型"),
    ],
  },
  {
    id: "groq",
    name: "Groq",
    protocol: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    hosts: ["api.groq.com"],
    keyPrefixes: ["gsk_"],
    region: "international",
    models: [
      m("llama-3.3-70b-versatile", "Llama 3.3 70B"),
      m("llama-3.1-8b-instant", "Llama 3.1 8B"),
      m("qwen3-32b", "通义千问 3 32B"),
      m("moonshotai/kimi-k2-instruct", "Kimi K2"),
      m("openai/gpt-oss-120b", "GPT-OSS 120B"),
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter（聚合）",
    protocol: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    hosts: ["openrouter.ai"],
    keyPrefixes: ["sk-or-v1-"],
    region: "international",
    models: [
      m("openai/gpt-4o", "GPT-4o"),
      m("anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5"),
      m("google/gemini-2.5-pro", "Gemini 2.5 Pro"),
      m("deepseek/deepseek-chat", "DeepSeek V3"),
      m("qwen/qwen3-max", "通义千问 3 Max"),
    ],
  },
  {
    id: "together",
    name: "Together AI",
    protocol: "openai",
    baseUrl: "https://api.together.xyz/v1",
    hosts: ["api.together.xyz"],
    keyPrefixes: [],
    region: "international",
    models: [
      m("meta-llama/Llama-3.3-70B-Instruct-Turbo", "Llama 3.3 70B"),
      m("Qwen/Qwen2.5-72B-Instruct-Turbo", "通义千问 2.5 72B"),
      m("deepseek-ai/DeepSeek-V3", "DeepSeek V3"),
    ],
  },
  {
    id: "fireworks",
    name: "Fireworks AI",
    protocol: "openai",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    hosts: ["api.fireworks.ai"],
    keyPrefixes: ["fw_"],
    region: "international",
    models: [
      m("accounts/fireworks/models/llama-v3p3-70b-instruct", "Llama 3.3 70B"),
      m("accounts/fireworks/models/qwen3-235b-a22b", "通义千问 3"),
    ],
  },
  {
    id: "perplexity",
    name: "Perplexity",
    protocol: "openai",
    baseUrl: "https://api.perplexity.ai",
    hosts: ["api.perplexity.ai"],
    keyPrefixes: ["pplx-"],
    region: "international",
    models: [
      m("sonar-pro", "Sonar Pro"),
      m("sonar-reasoning-pro", "Sonar 推理", true),
      m("sonar", "Sonar"),
      m("sonar-reasoning", "Sonar 推理轻量", true),
    ],
  },
  {
    id: "cohere",
    name: "Cohere",
    protocol: "openai",
    baseUrl: "https://api.cohere.ai/compatibility/v1",
    hosts: ["api.cohere.ai", "api.cohere.com"],
    keyPrefixes: [],
    region: "international",
    models: [m("command-a-03-2025", "Command A"), m("command-r-plus", "Command R+"), m("command-r", "Command R")],
  },
  {
    id: "cerebras",
    name: "Cerebras",
    protocol: "openai",
    baseUrl: "https://api.cerebras.ai/v1",
    hosts: ["api.cerebras.ai"],
    keyPrefixes: ["csk-"],
    region: "international",
    models: [m("llama-3.3-70b", "Llama 3.3 70B"), m("qwen-3-32b", "通义千问 3 32B"), m("llama3.1-8b", "Llama 3.1 8B")],
  },
  {
    id: "deepinfra",
    name: "DeepInfra",
    protocol: "openai",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    hosts: ["api.deepinfra.com"],
    keyPrefixes: [],
    region: "international",
    models: [
      m("meta-llama/Llama-3.3-70B-Instruct", "Llama 3.3 70B"),
      m("Qwen/Qwen3-235B-A22B", "通义千问 3"),
    ],
  },

  // ───────────── 本地 ─────────────
  {
    id: "ollama",
    name: "Ollama（本地）",
    protocol: "openai",
    baseUrl: "http://localhost:11434/v1",
    hosts: ["localhost:11434", "127.0.0.1:11434"],
    keyPrefixes: [],
    region: "local",
    note: "本地服务通常无需 API Key",
    models: [
      m("qwen3:8b", "通义千问 3 8B"),
      m("llama3.2", "Llama 3.2"),
      m("deepseek-r1:8b", "DeepSeek R1 8B", true),
      m("gemma3:12b", "Gemma 3 12B"),
    ],
  },
  {
    id: "lmstudio",
    name: "LM Studio（本地）",
    protocol: "openai",
    baseUrl: "http://localhost:1234/v1",
    hosts: ["localhost:1234", "127.0.0.1:1234"],
    keyPrefixes: [],
    region: "local",
    note: "模型取决于本机已加载的模型",
    models: [],
  },
] as const;

export const VENDOR_BY_ID: Readonly<Record<string, VendorDefinition>> = Object.fromEntries(
  VENDOR_CATALOG.map((vendor) => [vendor.id, vendor]),
);

export type MatchField = "baseUrl" | "apiKey" | "model";

export interface VendorMatch {
  vendor: VendorDefinition;
  field: MatchField;
  /** high：唯一确定；medium：存在歧义，仅作建议 */
  confidence: "high" | "medium";
  reason: string;
}

function parseUrl(value: string): URL | null {
  const raw = value.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    return new URL(withScheme);
  } catch {
    return null;
  }
}

function hostMatches(host: string, hostname: string, candidate: string): boolean {
  const target = candidate.toLowerCase();
  if (host === target || hostname === target) return true;
  return !target.includes(":") && hostname.endsWith(`.${target}`);
}

/** 按 Base URL 匹配供应商：主机名精确或后缀命中即视为确定匹配 */
export function matchVendorsByBaseUrl(baseUrl: string): VendorMatch[] {
  const url = parseUrl(baseUrl);
  if (!url) return [];
  const host = url.host.toLowerCase();
  const hostname = url.hostname.toLowerCase();

  return VENDOR_CATALOG.filter((vendor) =>
    vendor.hosts.some((candidate) => hostMatches(host, hostname, candidate)),
  ).map((vendor) => ({
    vendor,
    field: "baseUrl" as const,
    confidence: "high" as const,
    reason: `地址主机 ${host} 属于 ${vendor.name}`,
  }));
}

/** 按 API Key 前缀匹配：越长的前缀越可信，通用前缀（如 sk-）只作建议 */
export function matchVendorsByApiKey(apiKey: string): VendorMatch[] {
  const key = apiKey.trim();
  if (key.length < 8) return [];

  const hits: { vendor: VendorDefinition; prefix: string }[] = [];
  for (const vendor of VENDOR_CATALOG) {
    const prefix = vendor.keyPrefixes.find((candidate) => key.startsWith(candidate));
    if (prefix) hits.push({ vendor, prefix });
  }
  if (hits.length === 0) return [];

  const longest = hits.reduce((max, item) => Math.max(max, item.prefix.length), 0);
  const best = hits.filter((item) => item.prefix.length === longest);
  const unique = best.length === 1;

  return best.map(({ vendor, prefix }) => ({
    vendor,
    field: "apiKey" as const,
    confidence: unique ? ("high" as const) : ("medium" as const),
    reason: unique
      ? `密钥前缀 ${prefix} 属于 ${vendor.name}`
      : `密钥前缀 ${prefix} 在多家供应商通用，建议再核对地址`,
  }));
}

function normalizeModelId(value: string): string {
  return value.trim().toLowerCase();
}

/** 按模型名匹配：精确命中唯一供应商视为确定，否则仅作建议 */
export function matchVendorsByModel(model: string): VendorMatch[] {
  const target = normalizeModelId(model);
  if (target.length < 3) return [];

  const exact: VendorDefinition[] = [];
  const partial: VendorDefinition[] = [];
  for (const vendor of VENDOR_CATALOG) {
    const ids = vendor.models.map((item) => normalizeModelId(item.id));
    if (ids.includes(target)) exact.push(vendor);
    else if (ids.some((id) => id.endsWith(`/${target}`) || target.endsWith(`/${id}`))) partial.push(vendor);
  }

  const matched = exact.length > 0 ? exact : partial;
  if (matched.length === 0) return [];

  return matched.map((vendor) => ({
    vendor,
    field: "model" as const,
    confidence: matched.length === 1 ? ("high" as const) : ("medium" as const),
    reason:
      matched.length === 1
        ? `模型 ${model} 在目录中属于 ${vendor.name}`
        : `模型 ${model} 在多家供应商目录中出现`,
  }));
}

/**
 * 综合自动匹配：地址优先，其次密钥，最后模型名。
 * 只有 high 置信度才建议直接改写表单。
 */
export function autoMatchVendor(input: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}): VendorMatch | null {
  const byUrl = matchVendorsByBaseUrl(input.baseUrl ?? "");
  if (byUrl.length > 0) return byUrl[0] ?? null;

  const byKey = matchVendorsByApiKey(input.apiKey ?? "");
  if (byKey.length === 1) return byKey[0] ?? null;

  const byModel = matchVendorsByModel(input.model ?? "");
  if (byModel.length === 1) return byModel[0] ?? null;

  return null;
}

export interface ProtocolDetection {
  /** 实际请求协议；custom 表示 OpenAI 兼容，不会被自动识别结果返回 */
  protocol: ApiProvider;
  /** 给界面展示的识别依据 */
  reason: string;
  vendor: VendorDefinition | null;
  confidence: "high" | "medium";
}

const ANTHROPIC_HINT = /anthropic|claude/i;
const GEMINI_HINT = /generativelanguage\.googleapis\.com|gemini/i;
const DEEPSEEK_HINT = /api\.deepseek\.com|deepseek/i;
const KIMI_HINT = /moonshot|kimi/i;

/**
 * 自动识别请求协议，避免用户手动选错导致 401/400。
 * 判定优先级：Base URL 供应商 → 密钥前缀 → 模型名 → 域名/模型关键字 → OpenAI 兼容兜底。
 */
export function detectEndpointProtocol(input: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}): ProtocolDetection {
  const parsedBaseUrl = parseUrl(input.baseUrl ?? "");
  const pathname = parsedBaseUrl?.pathname.toLowerCase() ?? "";
  const baseVendor = matchVendorsByBaseUrl(input.baseUrl ?? "")[0]?.vendor ?? null;

  // MiniMax 等供应商同时提供 Anthropic 兼容路径（/anthropic），路径优先级高于供应商默认协议
  if (/\/anthropic(?:\/|$)/.test(pathname)) {
    return {
      protocol: "anthropic",
      reason: `地址包含 /anthropic 兼容路径${baseVendor ? `（${baseVendor.name}）` : ""}`,
      vendor: baseVendor,
      confidence: "high",
    };
  }

  const byUrl = matchVendorsByBaseUrl(input.baseUrl ?? "")[0];
  if (byUrl) {
    return {
      protocol: byUrl.vendor.protocol,
      reason: `Base URL 属于 ${byUrl.vendor.name}`,
      vendor: byUrl.vendor,
      confidence: "high",
    };
  }

  const byKey = matchVendorsByApiKey(input.apiKey ?? "");
  if (byKey.length === 1 && byKey[0]) {
    return {
      protocol: byKey[0].vendor.protocol,
      reason: `API Key 前缀属于 ${byKey[0].vendor.name}`,
      vendor: byKey[0].vendor,
      confidence: "high",
    };
  }

  const byModel = matchVendorsByModel(input.model ?? "");
  if (byModel.length === 1 && byModel[0]) {
    return {
      protocol: byModel[0].vendor.protocol,
      reason: `模型名属于 ${byModel[0].vendor.name}`,
      vendor: byModel[0].vendor,
      confidence: "high",
    };
  }

  const text = `${input.baseUrl ?? ""}\n${input.apiKey ?? ""}\n${input.model ?? ""}`;
  if (ANTHROPIC_HINT.test(text)) {
    return { protocol: "anthropic", reason: "域名或模型名包含 Anthropic/Claude 特征", vendor: null, confidence: "medium" };
  }
  if (GEMINI_HINT.test(text)) {
    return { protocol: "gemini", reason: "域名或模型名包含 Gemini 特征", vendor: null, confidence: "medium" };
  }
  if (DEEPSEEK_HINT.test(text)) {
    return { protocol: "deepseek", reason: "域名或模型名包含 DeepSeek 特征", vendor: null, confidence: "medium" };
  }
  if (KIMI_HINT.test(text)) {
    return { protocol: "openai", reason: "Kimi / Moonshot 使用 OpenAI 兼容协议", vendor: null, confidence: "medium" };
  }

  return {
    protocol: "openai",
    reason: "未识别到专用协议，按 OpenAI 兼容接口处理",
    vendor: null,
    confidence: "medium",
  };
}

/**
 * 归一化已保存配置的协议：供应商明确时以供应商为准，custom 统一转成实际兼容协议。
 * 用户显式选择、且地址无法识别的 Anthropic/Gemini 兼容代理会被保留。
 */
export function normalizeEndpointProtocol(
  provider: ApiProvider,
  input: { baseUrl?: string; apiKey?: string; model?: string },
): ApiProvider {
  const detected = detectEndpointProtocol(input);
  if (detected.vendor && detected.protocol !== provider) return detected.protocol;
  if (provider === "custom") return detected.protocol;
  return provider;
}

/** MiniMax 已从 api.minimaxi.chat / api.minimax.chat 迁移到 api.minimax.cn，旧地址直接纠正 */
export function normalizeEndpointBaseUrl(baseUrl: string): string {
  const raw = baseUrl.trim();
  if (!raw) return raw;
  const url = parseUrl(raw);
  if (url && (url.hostname === "api.minimaxi.chat" || url.hostname === "api.minimax.chat")) {
    return "https://api.minimax.cn/v1";
  }
  return raw;
}

/** 401 排查提示：按当前地址给出该供应商的区域/协议说明，避免所有 401 都提示 Kimi */
export function endpointAuthHint(baseUrl: string): string {
  const url = parseUrl(baseUrl);
  const host = url?.hostname.toLowerCase() ?? "";
  if (host === "api.moonshot.cn" || host === "api.moonshot.ai") {
    return "Kimi 国内密钥只能配 https://api.moonshot.cn/v1，国际密钥只能配 https://api.moonshot.ai/v1";
  }
  if (host === "api.minimax.cn" || host.endsWith(".minimax.cn") || host.includes("minimax")) {
    return "MiniMax 需要 https://api.minimax.cn/v1（OpenAI 兼容）或 https://api.minimax.cn/anthropic（Anthropic 兼容）；旧地址 api.minimaxi.chat 已不可用";
  }
  return "";
}

/** 某些客户端用 `deepseek-v4-pro[1m]` 表示 1M 上下文，DeepSeek API 实际模型名不带后缀 */
export function normalizeModelName(model: string): string {
  return model.trim().replace(/\[1m\]$/i, "").trim();
}

/** 根据已保存的端点推断展示用的供应商名称 */
export function resolveVendorName(baseUrl: string, provider: ApiProvider): string {
  const matched = matchVendorsByBaseUrl(baseUrl);
  const first = matched[0];
  if (first) return first.vendor.name;
  if (provider === "anthropic") return "Anthropic 兼容接口";
  if (provider === "gemini") return "Gemini 兼容接口";
  if (provider === "deepseek") return "DeepSeek 兼容接口";
  if (provider === "custom") return "自定义兼容接口";
  return "OpenAI 兼容接口";
}

export interface VendorModelHit {
  vendor: VendorDefinition;
  model: VendorModel;
  /** 命中方式：id 精确、id 包含、中文说明包含 */
  how: "id" | "id-partial" | "label";
}

export interface ModelSearchOptions {
  /** 只搜索指定供应商 */
  vendorId?: string;
  limit?: number;
}

/** 在内置目录中搜索模型：支持模型 ID、中文说明、供应商名 */
export function searchVendorModels(query: string, options: ModelSearchOptions = {}): VendorModelHit[] {
  const keyword = query.trim().toLowerCase();
  const vendors = options.vendorId
    ? VENDOR_CATALOG.filter((vendor) => vendor.id === options.vendorId)
    : [...VENDOR_CATALOG];
  const hits: VendorModelHit[] = [];

  for (const vendor of vendors) {
    const vendorMatched = keyword.length > 0 && vendor.name.toLowerCase().includes(keyword);
    for (const model of vendor.models) {
      const id = model.id.toLowerCase();
      const label = (model.label ?? "").toLowerCase();
      let how: VendorModelHit["how"] | null = null;
      if (keyword.length === 0) how = "id";
      else if (id === keyword) how = "id";
      else if (id.includes(keyword) || vendorMatched) how = "id-partial";
      else if (label.includes(keyword)) how = "label";
      if (how) hits.push({ vendor, model, how });
    }
  }

  const rank: Record<VendorModelHit["how"], number> = { id: 0, "id-partial": 1, label: 2 };
  hits.sort((a, b) => rank[a.how] - rank[b.how]);
  return options.limit ? hits.slice(0, options.limit) : hits;
}

/** 已知支持推理输出的模型名片段，用于给在线拉取的模型打标记 */
const REASONING_HINTS = [
  "reasoner",
  "reasoning",
  "thinking",
  "deepseek-r1",
  "deepseek-v4",
  "deepseek-flash",
  "qwq",
  "glm-z1",
  "hunyuan-t1",
  "grok-3-mini",
  "grok-4",
  "sonar-reasoning",
  "minimax-m1",
  "minimax-m3",
  "minimax-m4",
  "ernie-x1",
  "o1",
  "o3",
  "o4-mini",
  "gpt-5",
  "kimi-k3",
  "kimi-k2-thinking",
];

export function looksLikeReasoningModel(model: string): boolean {
  const id = normalizeModelId(model);
  return REASONING_HINTS.some((hint) =>
    hint.length <= 3 ? id === hint || id.startsWith(`${hint}-`) || id.includes(`/${hint}-`) : id.includes(hint),
  );
}
