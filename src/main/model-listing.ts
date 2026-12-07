import {
  endpointAuthHint,
  looksLikeReasoningModel,
  normalizeEndpointBaseUrl,
  normalizeEndpointProtocol,
} from "../shared/provider-catalog";
import type { ApiProvider } from "../shared/types";

/** 文档第十二章第 3 条：网络请求超时 30 秒 */
export const MODEL_LIST_TIMEOUT_MS = 30_000;
const MAX_MODELS = 500;

export interface RemoteModel {
  id: string;
  label: string;
  reasoning: boolean;
  ownedBy: string;
}

export interface ModelListResult {
  ok: boolean;
  /** remote：供应商在线返回；catalog：在线失败，调用方应回退到内置目录 */
  source: "remote" | "catalog";
  models: RemoteModel[];
  message: string;
  latencyMs: number;
}

export interface ModelListRequest {
  provider: ApiProvider;
  baseUrl: string;
  apiKey: string;
}

export interface ModelListDeps {
  fetchImpl?: typeof fetch;
}

function endpointUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

function redact(message: string, secret: string): string {
  return secret ? message.split(secret).join("[已隐藏]") : message;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function buildModelUrl(request: ModelListRequest): string {
  if (request.provider === "anthropic") return endpointUrl(request.baseUrl, "/v1/models");
  if (request.provider === "gemini") {
    const url = new URL(endpointUrl(request.baseUrl, "/v1beta/models"));
    if (request.apiKey) url.searchParams.set("key", request.apiKey);
    url.searchParams.set("pageSize", "200");
    return url.toString();
  }
  return endpointUrl(request.baseUrl, "/models");
}

function buildHeaders(request: ModelListRequest): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (request.provider === "anthropic") {
    headers["x-api-key"] = request.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (request.provider !== "gemini" && request.apiKey) {
    headers.Authorization = `Bearer ${request.apiKey}`;
  }
  return headers;
}

/**
 * 解析各家模型列表响应。
 * - OpenAI 兼容：{ data: [{ id, owned_by }] }，部分聚合站返回 { models: [...] } 或纯数组
 * - Anthropic：{ data: [{ id, display_name }] }
 * - Gemini：{ models: [{ name: "models/gemini-2.5-pro", displayName, supportedGenerationMethods }] }
 */
export function parseModelList(provider: ApiProvider, payload: unknown): RemoteModel[] {
  const record = asRecord(payload);
  const raw: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(record?.data)
      ? (record.data as unknown[])
      : Array.isArray(record?.models)
        ? (record.models as unknown[])
        : [];

  const models: RemoteModel[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    const entry = asRecord(item);
    if (!entry) continue;

    let id = textOf(entry.id);
    if (!id) id = textOf(entry.name);
    if (!id) continue;
    // Gemini 返回 "models/gemini-2.5-pro"
    if (id.startsWith("models/")) id = id.slice("models/".length);
    if (!id || seen.has(id)) continue;

    if (provider === "gemini") {
      const methods = Array.isArray(entry.supportedGenerationMethods)
        ? (entry.supportedGenerationMethods as unknown[]).map(textOf)
        : [];
      if (methods.length > 0 && !methods.includes("generateContent")) continue;
    }

    seen.add(id);
    models.push({
      id,
      label: textOf(entry.display_name) || textOf(entry.displayName) || textOf(entry.description),
      reasoning: looksLikeReasoningModel(id),
      ownedBy: textOf(entry.owned_by) || textOf(entry.ownedBy) || textOf(entry.publisher),
    });
    if (models.length >= MAX_MODELS) break;
  }

  return models;
}

/** 按模型 ID 排序：把推理模型与常见对话模型分开，组内按字母序 */
export function sortModels(models: RemoteModel[]): RemoteModel[] {
  return [...models].sort((a, b) => {
    if (a.reasoning !== b.reasoning) return a.reasoning ? 1 : -1;
    return a.id.localeCompare(b.id, "en", { sensitivity: "base" });
  });
}

export async function listProviderModels(
  request: ModelListRequest,
  deps: ModelListDeps = {},
): Promise<ModelListResult> {
  const startedAt = Date.now();
  const fetchImpl = deps.fetchImpl ?? fetch;
  // 协议自动归一化，避免旧配置把 Kimi/OpenAI 兼容接口当成 Anthropic 等专用协议
  const baseUrl = normalizeEndpointBaseUrl(request.baseUrl);
  const provider = normalizeEndpointProtocol(request.provider, { ...request, baseUrl });
  const normalized: ModelListRequest = { ...request, baseUrl, provider };

  let url: string;
  try {
    url = buildModelUrl(normalized);
  } catch {
    return { ok: false, source: "catalog", models: [], message: "Base URL 无法拼接模型列表地址", latencyMs: 0 };
  }

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: buildHeaders(normalized),
      signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const hint = endpointAuthHint(baseUrl);
      return {
        ok: false,
        source: "catalog",
        models: [],
        message:
          response.status === 401
            ? `供应商返回 HTTP 401：密钥无效或权限不足${hint ? `。${hint}` : ""}，已回退到内置目录`
            : `供应商返回 HTTP ${response.status}，已回退到内置目录`,
        latencyMs,
      };
    }

    const payload: unknown = await response.json();
    const models = sortModels(parseModelList(provider, payload));
    if (models.length === 0) {
      return {
        ok: false,
        source: "catalog",
        models: [],
        message: "供应商未返回模型列表，已回退到内置目录",
        latencyMs,
      };
    }

    return {
      ok: true,
      source: "remote",
      models,
      message: `已从供应商获取 ${models.length} 个模型`,
      latencyMs,
    };
  } catch (error) {
    const raw = error instanceof Error ? error.message : "网络请求失败";
    const timedOut = raw.includes("TimeoutError") || raw.includes("timeout") || raw.includes("aborted");
    return {
      ok: false,
      source: "catalog",
      models: [],
      message: redact(
        timedOut ? `拉取超时（超过 ${MODEL_LIST_TIMEOUT_MS / 1000} 秒），已回退到内置目录` : `拉取失败：${raw}，已回退到内置目录`,
        request.apiKey,
      ),
      latencyMs: Date.now() - startedAt,
    };
  }
}
