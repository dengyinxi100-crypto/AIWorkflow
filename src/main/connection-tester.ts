import type { ApiEndpointInput, ConnectionTestResult } from "../shared/types";
import { endpointAuthHint, normalizeEndpointBaseUrl, normalizeEndpointProtocol } from "../shared/provider-catalog";
import type { AppDatabase } from "./database";

function endpointUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

export async function testApiConnection(
  input: ApiEndpointInput,
  database: AppDatabase,
): Promise<ConnectionTestResult> {
  const startedAt = Date.now();
  const apiKey = await database.resolveEndpointApiKey(input);
  if (!apiKey && input.provider !== "custom") {
    return { ok: false, message: "请先填写或保存 API Key，再测试连接", latencyMs: 0 };
  }

  // 协议由地址/密钥/模型自动识别；旧配置即使保存成 custom，也按实际供应商协议测试
  const baseUrl = normalizeEndpointBaseUrl(input.baseUrl);
  const provider = normalizeEndpointProtocol(input.provider, {
    baseUrl,
    model: input.model,
    ...(apiKey ? { apiKey } : {}),
  });

  let url = endpointUrl(baseUrl, "/models");
  const headers: Record<string, string> = { Accept: "application/json" };

  if (provider === "anthropic") {
    url = endpointUrl(baseUrl, "/v1/models");
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (provider === "gemini") {
    const geminiUrl = new URL(endpointUrl(baseUrl, "/v1beta/models"));
    geminiUrl.searchParams.set("key", apiKey);
    url = geminiUrl.toString();
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const response = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      if (response.status === 401) {
        const hint = endpointAuthHint(baseUrl);
        return {
          ok: false,
          message: `HTTP 401：密钥无效或权限不足${hint ? `。${hint}` : "，请检查密钥、Base URL 与账户权限"}`,
          latencyMs,
        };
      }
      return {
        ok: false,
        message: `服务已响应，但返回 HTTP ${response.status}。请检查密钥、模型权限和 Base URL`,
        latencyMs,
      };
    }
    return {
      ok: true,
      message: `连接成功（HTTP ${response.status}）`,
      latencyMs,
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : "未知网络错误";
    const safeMessage = apiKey ? rawMessage.split(apiKey).join("[已隐藏]") : rawMessage;
    return {
      ok: false,
      message: `连接失败：${safeMessage}`,
      latencyMs: Date.now() - startedAt,
    };
  }
}
