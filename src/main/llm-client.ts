import type { ApiProvider } from "../shared/types";

/** 文档第十二章第 3 条：LLM 请求默认超时 180 秒 */
export const LLM_TIMEOUT_MS = 180_000;

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmEndpointInfo {
  provider: ApiProvider;
  baseUrl: string;
  model: string;
}

export interface LlmRequest {
  endpoint: LlmEndpointInfo;
  apiKey: string;
  messages: LlmMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onDelta?: (delta: LlmDelta) => void;
  /**
   * 是否请求供应商在流式响应中附带 usage。
   * OpenAI 兼容接口需要显式声明 stream_options.include_usage；
   * 部分自定义网关不认识该字段会返回 400，此时自动降级为不带该字段重试。
   */
  includeUsage?: boolean;
}

export interface LlmDelta {
  text: string;
  reasoning: string;
}

/** 一次调用的 token 用量；estimated 为 true 表示供应商未返回 usage，按字符估算 */
export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
}

export interface LlmResult {
  ok: boolean;
  text: string;
  reasoning: string;
  latencyMs: number;
  usage: LlmUsage;
  /** OpenAI 的 finish_reason / Anthropic 的 stop_reason / Gemini 的 finishReason */
  finishReason?: string;
  error?: string;
}

export interface LlmDeps {
  fetchImpl?: typeof fetch;
}

function endpointUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

export function redactSecret(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join("[已隐藏]");
}

/** 增量 SSE 解析器：按空行切分事件，只保留 data 行内容 */
export function createSseParser(): { push(chunk: string): string[]; flush(): string[] } {
  let buffer = "";
  const drain = (final: boolean): string[] => {
    const events: string[] = [];
    let separator = buffer.indexOf("\n\n");
    while (separator !== -1) {
      const raw = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      const data = raw
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (data) events.push(data);
      separator = buffer.indexOf("\n\n");
    }
    if (final && buffer.trim().length > 0) {
      const data = buffer
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      buffer = "";
      if (data) events.push(data);
    }
    return events;
  };

  return {
    push: (chunk: string) => {
      buffer += chunk.replace(/\r\n/g, "\n");
      return drain(false);
    },
    flush: () => drain(true),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

/**
 * 供应商未返回 usage 时的兜底估算。
 * 中文按 1 字 ≈ 1.4 token，其余字符按 4 字符 ≈ 1 token，仅用于让额度台账有量级参考。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
    else if (code >= 0xac00 && code <= 0xd7af) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 1.4 + other / 4);
}

/**
 * 从单个响应片段中提取 usage；字段可能分散在多个事件里（Anthropic 的 input/output 分开），
 * 因此返回部分值，由调用方累加。
 */
export function extractUsage(provider: ApiProvider, payload: unknown): Partial<LlmUsage> | null {
  const record = asRecord(payload);
  if (!record) return null;

  if (provider === "anthropic") {
    // message_start 带 input_tokens，message_delta 带 output_tokens
    const usage = asRecord(record.usage) ?? asRecord(asRecord(record.message)?.usage);
    if (!usage) return null;
    const promptTokens = countOf(usage.input_tokens);
    const completionTokens = countOf(usage.output_tokens);
    if (promptTokens === 0 && completionTokens === 0) return null;
    return { promptTokens, completionTokens };
  }

  if (provider === "gemini") {
    const meta = asRecord(record.usageMetadata);
    if (!meta) return null;
    const promptTokens = countOf(meta.promptTokenCount);
    const completionTokens = countOf(meta.candidatesTokenCount);
    const totalTokens = countOf(meta.totalTokenCount);
    if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return null;
    return { promptTokens, completionTokens, ...(totalTokens > 0 ? { totalTokens } : {}) };
  }

  // OpenAI 兼容：流式末尾的 usage 事件或非流式响应的 usage 字段
  const usage = asRecord(record.usage);
  if (!usage) return null;
  const promptTokens = countOf(usage.prompt_tokens);
  const completionTokens = countOf(usage.completion_tokens);
  const totalTokens = countOf(usage.total_tokens);
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return null;
  return { promptTokens, completionTokens, ...(totalTokens > 0 ? { totalTokens } : {}) };
}

/** 从不同服务商的流式片段中提取增量文本与推理内容 */
export function extractDelta(provider: ApiProvider, payload: unknown): LlmDelta {
  const record = asRecord(payload);
  if (!record) return { text: "", reasoning: "" };

  if (provider === "anthropic") {
    const delta = asRecord(record.delta);
    if (!delta) return { text: "", reasoning: "" };
    if (delta.type === "text_delta") return { text: textOf(delta.text), reasoning: "" };
    if (delta.type === "thinking_delta") return { text: "", reasoning: textOf(delta.thinking) };
    return { text: "", reasoning: "" };
  }

  if (provider === "gemini") {
    const candidates = Array.isArray(record.candidates) ? record.candidates : [];
    let text = "";
    let reasoning = "";
    for (const candidate of candidates) {
      const parts = asRecord(asRecord(candidate)?.content)?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        const item = asRecord(part);
        if (!item) continue;
        if (item.thought === true) reasoning += textOf(item.text);
        else text += textOf(item.text);
      }
    }
    return { text, reasoning };
  }

  // OpenAI 兼容（openai / deepseek / custom）
  const choices = Array.isArray(record.choices) ? record.choices : [];
  let text = "";
  let reasoning = "";
  for (const choice of choices) {
    const delta = asRecord(asRecord(choice)?.delta);
    if (!delta) continue;
    text += textOf(delta.content);
    reasoning += textOf(delta.reasoning_content) || textOf(delta.reasoning);
  }
  return { text, reasoning };
}

interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export function buildProviderRequest(request: LlmRequest): ProviderRequest {
  const { endpoint, apiKey, messages } = request;
  const temperature = request.temperature ?? 0.4;
  const maxTokens = request.maxTokens ?? 4096;

  if (endpoint.provider === "anthropic") {
    const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const conversation = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({ role: message.role === "assistant" ? "assistant" : "user", content: message.content }));
    return {
      url: endpointUrl(endpoint.baseUrl, "/v1/messages"),
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        model: endpoint.model,
        max_tokens: maxTokens,
        temperature,
        stream: true,
        ...(system ? { system } : {}),
        messages: conversation.length > 0 ? conversation : [{ role: "user", content: system || "你好" }],
      }),
    };
  }

  if (endpoint.provider === "gemini") {
    const url = new URL(endpointUrl(endpoint.baseUrl, `/v1beta/models/${encodeURIComponent(endpoint.model)}:streamGenerateContent`));
    url.searchParams.set("alt", "sse");
    url.searchParams.set("key", apiKey);
    const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const contents = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({
        role: message.role === "assistant" ? "model" : "user",
        parts: [{ text: message.content }],
      }));
    return {
      url: url.toString(),
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: contents.length > 0 ? contents : [{ role: "user", parts: [{ text: system || "你好" }] }],
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      }),
    };
  }

  return {
    url: endpointUrl(endpoint.baseUrl, "/chat/completions"),
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: endpoint.model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
      // 不认识该字段的网关会返回 400，由 streamChat 自动降级重试
      ...(request.includeUsage === false ? {} : { stream_options: { include_usage: true } }),
    }),
  };
}

/** 非流式响应兜底解析（部分自定义接口会忽略 stream 参数） */
export function extractFullText(provider: ApiProvider, payload: unknown): LlmDelta {
  const record = asRecord(payload);
  if (!record) return { text: "", reasoning: "" };

  if (provider === "anthropic") {
    const content = Array.isArray(record.content) ? record.content : [];
    let text = "";
    let reasoning = "";
    for (const block of content) {
      const item = asRecord(block);
      if (!item) continue;
      if (item.type === "text") text += textOf(item.text);
      if (item.type === "thinking") reasoning += textOf(item.thinking);
    }
    return { text, reasoning };
  }

  if (provider === "gemini") {
    return extractDelta("gemini", payload);
  }

  const choices = Array.isArray(record.choices) ? record.choices : [];
  let text = "";
  let reasoning = "";
  for (const choice of choices) {
    const message = asRecord(asRecord(choice)?.message);
    if (!message) continue;
    text += textOf(message.content);
    reasoning += textOf(message.reasoning_content) || textOf(message.reasoning);
  }
  return { text, reasoning };
}

/** 提取结束原因：用于识别「预算被思考耗尽 / 输出被截断」 */
export function extractFinishReason(provider: ApiProvider, payload: unknown): string {
  const record = asRecord(payload);
  if (!record) return "";
  if (provider === "anthropic") {
    return (
      textOf(asRecord(record.delta)?.stop_reason) ||
      textOf(asRecord(record.message)?.stop_reason) ||
      textOf(record.stop_reason)
    );
  }
  if (provider === "gemini") {
    const candidate = Array.isArray(record.candidates) ? asRecord(record.candidates[0]) : null;
    return textOf(candidate?.finishReason);
  }
  const choices = Array.isArray(record.choices) ? record.choices : [];
  for (const choice of choices) {
    const reason = textOf(asRecord(choice)?.finish_reason);
    if (reason) return reason;
  }
  return textOf(record.stop_reason) || textOf(record.finish_reason);
}

export async function streamChat(request: LlmRequest, deps: LlmDeps = {}): Promise<LlmResult> {
  const startedAt = Date.now();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = request.timeoutMs ?? LLM_TIMEOUT_MS;
  const provider = request.endpoint.provider;
  let text = "";
  let reasoning = "";
  let finishReason = "";
  let usage: Partial<LlmUsage> | null = null;

  const mergeUsage = (payload: unknown): void => {
    const extracted = extractUsage(provider, payload);
    if (!extracted) return;
    // Anthropic 把 input/output 拆在两个事件里，因此按字段取较大值累加
    usage = {
      promptTokens: Math.max(usage?.promptTokens ?? 0, extracted.promptTokens ?? 0),
      completionTokens: Math.max(usage?.completionTokens ?? 0, extracted.completionTokens ?? 0),
      totalTokens: Math.max(usage?.totalTokens ?? 0, extracted.totalTokens ?? 0),
    };
  };

  /** 供应商没给 usage 时按字符估算，保证额度台账始终有数 */
  const finalizeUsage = (): LlmUsage => {
    if (usage && (usage.promptTokens || usage.completionTokens || usage.totalTokens)) {
      const promptTokens = usage.promptTokens ?? 0;
      const completionTokens = usage.completionTokens ?? 0;
      return {
        promptTokens,
        completionTokens,
        totalTokens: usage.totalTokens || promptTokens + completionTokens,
        estimated: false,
      };
    }
    const promptTokens = estimateTokens(request.messages.map((message) => message.content).join("\n"));
    const completionTokens = estimateTokens(`${text}${reasoning}`);
    return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, estimated: true };
  };

  try {
    if (request.messages.length === 0) throw new Error("请求缺少消息内容");
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (request.signal) signals.push(request.signal);
    const signal = AbortSignal.any(signals);

    const send = async (includeUsage: boolean): Promise<Response> => {
      const { url, headers, body } = buildProviderRequest({ ...request, includeUsage });
      return fetchImpl(url, { method: "POST", headers, body, signal });
    };

    let response = await send(request.includeUsage !== false);

    // 部分自定义网关不认识 stream_options，会直接返回 400；去掉该字段重试一次
    if (!response.ok && response.status === 400 && request.includeUsage !== false) {
      const detail = await response.text().catch(() => "");
      if (/stream_options|include_usage|unknown|unsupported|extra fields/i.test(detail)) {
        response = await send(false);
      } else {
        throw new Error(`模型服务返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 300)}` : ""}`);
      }
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `模型服务返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 300)}` : ""}`,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    const body = response.body;
    const isStream = contentType.includes("text/event-stream") && body !== null;

    if (!isStream || body === null) {
      const payload: unknown = await response.json();
      const delta = extractFullText(provider, payload);
      text = delta.text;
      reasoning = delta.reasoning;
      finishReason = extractFinishReason(provider, payload);
      mergeUsage(payload);
      if (text || reasoning) request.onDelta?.(delta);
      if (!text && !reasoning) throw new Error("模型未返回任何内容");
      return { ok: true, text, reasoning, finishReason, latencyMs: Date.now() - startedAt, usage: finalizeUsage() };
    }

    const parser = createSseParser();
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let done = false;

    const handleEvent = (data: string) => {
      if (data === "[DONE]") {
        done = true;
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(data);
      } catch {
        return;
      }
      // usage 事件通常不含增量文本，必须在提前 return 之前采集
      mergeUsage(payload);
      finishReason = extractFinishReason(provider, payload) || finishReason;
      const delta = extractDelta(provider, payload);
      if (!delta.text && !delta.reasoning) return;
      text += delta.text;
      reasoning += delta.reasoning;
      request.onDelta?.(delta);
    };

    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) break;
      for (const event of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        handleEvent(event);
      }
    }
    for (const event of parser.flush()) handleEvent(event);

    if (!text && !reasoning) throw new Error("模型未返回任何内容");
    return { ok: true, text, reasoning, finishReason, latencyMs: Date.now() - startedAt, usage: finalizeUsage() };
  } catch (error) {
    const raw = error instanceof Error ? error.message : "模型调用失败";
    const timedOut = raw.includes("TimeoutError") || raw.includes("aborted") || raw.includes("timeout");
    const message = timedOut ? `模型请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒）` : raw;
    return {
      ok: false,
      text,
      reasoning,
      finishReason,
      error: redactSecret(message, request.apiKey),
      latencyMs: Date.now() - startedAt,
      usage: finalizeUsage(),
    };
  }
}
