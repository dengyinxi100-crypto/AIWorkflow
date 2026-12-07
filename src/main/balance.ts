import { createContext, Script } from "node:vm";
import type { BalanceEntry, ProviderBalance } from "../shared/types";

/**
 * 按 CC Switch 的检测方法查询供应商官方账户余额。
 *
 * 只认供应商自己的域名，避免拿中转站的 Key 去查上游余额；不支持余额接口的
 * 供应商返回 supported=false，由界面显示“无余额接口”，不伪造金额。
 */
type FetchLike = typeof fetch;

const BALANCE_TIMEOUT_MS = 15_000;

type BalanceKind =
  | "deepseek"
  | "stepfun"
  | "siliconflow-cn"
  | "siliconflow-com"
  | "openrouter"
  | "novita"
  | "mimo"
  | "zhipu-cn"
  | "zhipu-intl";

function hostOf(baseUrl: string): string {
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(baseUrl) ? baseUrl : `https://${baseUrl}`);
    return parsed.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function detectKind(baseUrl: string): BalanceKind | null {
  const host = hostOf(baseUrl);
  if (hostMatches(host, "api.deepseek.com")) return "deepseek";
  if (hostMatches(host, "api.stepfun.com") || hostMatches(host, "api.stepfun.ai")) return "stepfun";
  if (hostMatches(host, "api.siliconflow.cn")) return "siliconflow-cn";
  if (hostMatches(host, "api.siliconflow.com")) return "siliconflow-com";
  if (hostMatches(host, "openrouter.ai")) return "openrouter";
  if (hostMatches(host, "api.novita.ai")) return "novita";
  if (hostMatches(host, "api.xiaomimimo.com")) return "mimo";
  if (hostMatches(host, "bigmodel.cn")) return "zhipu-cn";
  if (hostMatches(host, "api.z.ai")) return "zhipu-intl";
  return null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
  return numberValue(record[key]);
}

function failed(kindSupported: boolean, error: string): ProviderBalance {
  return { supported: kindSupported, success: false, entries: [], error, fetchedAt: Date.now() };
}

function succeeded(entries: BalanceEntry[]): ProviderBalance {
  return { supported: true, success: true, entries, error: null, fetchedAt: Date.now() };
}

type CustomBalanceConfig = {
  request?: {
    url?: unknown;
    method?: unknown;
    headers?: unknown;
    body?: unknown;
  };
  extractor?: unknown;
};

function substituteTemplate(value: unknown, variables: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{(\w+)\}\}/g, (match, key: string) => variables[key] ?? match);
  }
  if (Array.isArray(value)) return value.map((item) => substituteTemplate(item, variables));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = substituteTemplate(item, variables);
    }
    return result;
  }
  return value;
}

function normalizeBalanceEntry(value: unknown): BalanceEntry | null {
  if (typeof value === "number" || typeof value === "string") {
    const remaining = numberValue(value);
    return remaining === null ? null : { planName: "自定义查询", remaining, total: null, used: null, unit: "USD" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const quota =
    record.quota && typeof record.quota === "object" && !Array.isArray(record.quota)
      ? (record.quota as Record<string, unknown>)
      : null;
  const remaining =
    readNumber(record, "remaining") ??
    (quota ? readNumber(quota, "remaining") : null) ??
    readNumber(record, "balance");
  if (remaining === null) return null;
  const unit =
    (typeof record.unit === "string" && record.unit) ||
    (quota && typeof quota.unit === "string" && quota.unit) ||
    "USD";
  return {
    planName: typeof record.planName === "string" && record.planName ? record.planName : "自定义查询",
    remaining,
    total: readNumber(record, "total"),
    used: readNumber(record, "used"),
    unit,
  };
}

/**
 * CC Switch 格式的自定义余额查询：
 * ({ request: { url, method, headers, body }, extractor(response) { return { remaining, unit, isValid } } })
 * 地址里可用 {{baseUrl}} / {{apiKey}} / {{model}} 占位符。
 */
async function queryCustomBalance(
  baseUrl: string,
  apiKey: string,
  model: string,
  configText: string,
  fetchImpl: FetchLike,
): Promise<ProviderBalance> {
  let config: CustomBalanceConfig;
  try {
    const context = createContext(Object.create(null));
    const source = configText.trim().startsWith("(") ? configText : `(${configText})`;
    const parsed = new Script(source, { filename: "cc-switch-balance-config.js" }).runInContext(context, {
      timeout: 1000,
    }) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...failed(true, "自定义余额配置必须是对象"), custom: true };
    }
    config = parsed as CustomBalanceConfig;
  } catch (error) {
    return {
      ...failed(true, `自定义余额配置解析失败：${error instanceof Error ? error.message : "语法错误"}`),
      custom: true,
    };
  }

  const request = config.request;
  if (!request || typeof request !== "object" || typeof request.url !== "string" || !request.url.trim()) {
    return { ...failed(true, "自定义余额配置缺少 request.url"), custom: true };
  }
  const variables = {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model,
  };
  let url = String(substituteTemplate(request.url, variables));
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      url = new URL(url, `${baseUrl.replace(/\/+$/, "")}/`).toString();
    } catch {
      return { ...failed(true, "自定义余额 URL 无效"), custom: true };
    }
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  if (request.headers && typeof request.headers === "object" && !Array.isArray(request.headers)) {
    for (const [key, value] of Object.entries(request.headers as Record<string, unknown>)) {
      if (typeof value === "string" || typeof value === "number") {
        headers[key] = String(substituteTemplate(value, variables));
      }
    }
  }
  const method = typeof request.method === "string" && request.method.trim() ? request.method.trim().toUpperCase() : "GET";
  let body: string | undefined;
  if (request.body !== undefined && method !== "GET" && method !== "HEAD") {
    if (typeof request.body === "string") {
      body = request.body;
    } else {
      body = JSON.stringify(request.body);
      if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
    }
  }
  const substitutedBody = body === undefined ? undefined : String(substituteTemplate(body, variables));

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(substitutedBody === undefined ? {} : { body: substitutedBody }),
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ...failed(true, `自定义余额查询网络失败：${error instanceof Error ? error.message : "未知错误"}`),
      custom: true,
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { ...failed(true, `自定义余额查询鉴权失败（HTTP ${response.status}）`), custom: true };
  }
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    return { ...failed(true, "读取自定义余额响应失败"), custom: true };
  }
  if (!response.ok) {
    return { ...failed(true, `自定义余额接口返回 HTTP ${response.status}${raw ? `：${raw.slice(0, 200)}` : ""}`), custom: true };
  }
  let responseJson: unknown;
  try {
    responseJson = JSON.parse(raw);
  } catch {
    return { ...failed(true, "自定义余额响应不是合法 JSON"), custom: true };
  }

  let extracted: unknown;
  try {
    const context = createContext({ response: responseJson });
    const source = configText.trim().startsWith("(") ? configText : `(${configText})`;
    extracted = new Script(
      `(function(){ const cfg = ${source}; return typeof cfg.extractor === "function" ? cfg.extractor(response) : null; })()`,
      { filename: "cc-switch-balance-extractor.js" },
    ).runInContext(context, { timeout: 1000 });
  } catch (error) {
    return {
      ...failed(true, `自定义 extractor 执行失败：${error instanceof Error ? error.message : "脚本错误"}`),
      custom: true,
    };
  }

  const resultRecord =
    extracted && typeof extracted === "object" && !Array.isArray(extracted)
      ? (extracted as Record<string, unknown>)
      : null;
  const valid =
    resultRecord && typeof resultRecord.isValid === "boolean"
      ? resultRecord.isValid
      : resultRecord && typeof resultRecord.is_valid === "boolean"
        ? Boolean(resultRecord.is_valid)
        : true;

  const rawItems = resultRecord && Array.isArray(resultRecord.entries)
    ? resultRecord.entries
    : resultRecord && Array.isArray(resultRecord.data)
      ? resultRecord.data
      : [extracted];
  const entries = rawItems.map(normalizeBalanceEntry).filter((entry): entry is BalanceEntry => entry !== null);
  if (entries.length === 0) {
    return { ...failed(true, "自定义 extractor 没有返回 remaining"), custom: true, valid };
  }
  return {
    supported: true,
    success: true,
    entries,
    error: null,
    fetchedAt: Date.now(),
    custom: true,
    valid,
  };
}

async function requestJson(
  url: string,
  headers: Record<string, string>,
  fetchImpl: FetchLike,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: string }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, error: `网络请求失败：${error instanceof Error ? error.message : "未知错误"}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: `鉴权失败（HTTP ${response.status}）` };
  }
  let text = "";
  try {
    text = await response.text();
  } catch {
    return { ok: false, error: "读取余额响应失败" };
  }
  if (!response.ok) {
    return { ok: false, error: `余额接口返回 HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ""}` };
  }
  try {
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, error: "余额接口返回的不是 JSON 对象" };
    }
    return { ok: true, body: body as Record<string, unknown> };
  } catch {
    return { ok: false, error: "余额接口返回的 JSON 无法解析" };
  }
}

function parseDeepSeek(body: Record<string, unknown>): ProviderBalance {
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
  const entries: BalanceEntry[] = [];
  for (const item of infos) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const unit = typeof record.currency === "string" && record.currency ? record.currency : "CNY";
    const remaining = readNumber(record, "total_balance");
    if (remaining === null) continue;
    entries.push({
      planName: unit,
      remaining,
      total: null,
      used: null,
      unit,
    });
  }
  if (entries.length === 0) return failed(true, "余额响应里没有 balance_infos");
  // 同一账号会列出 CNY / USD 两个钱包；有余额时隐藏空钱包，避免空行干扰
  const funded = entries.filter((entry) => (entry.remaining ?? 0) > 0);
  return succeeded(funded.length > 0 ? funded : entries);
}

function parseStepFun(body: Record<string, unknown>): ProviderBalance {
  const balance = readNumber(body, "balance");
  if (balance === null) return failed(true, "余额响应里没有 balance");
  return succeeded([{ planName: "StepFun", remaining: balance, total: null, used: null, unit: "CNY" }]);
}

function parseSiliconFlow(body: Record<string, unknown>, unit: string): ProviderBalance {
  const data = body.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return failed(true, "余额响应里没有 data");
  }
  const balance = readNumber(data as Record<string, unknown>, "totalBalance");
  if (balance === null) return failed(true, "余额响应里没有 totalBalance");
  return succeeded([{ planName: unit === "CNY" ? "SiliconFlow" : "SiliconFlow (EN)", remaining: balance, total: null, used: null, unit }]);
}

function parseOpenRouter(body: Record<string, unknown>): ProviderBalance {
  const data =
    body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : body;
  const total = readNumber(data, "total_credits");
  const used = readNumber(data, "total_usage");
  if (total === null || used === null) return failed(true, "余额响应里缺少 total_credits / total_usage");
  const remaining = total - used;
  if (!Number.isFinite(remaining)) return failed(true, "OpenRouter 余额计算结果无效");
  return succeeded([{ planName: "OpenRouter", remaining, total, used, unit: "USD" }]);
}

function parseNovita(body: Record<string, unknown>): ProviderBalance {
  const raw = readNumber(body, "availableBalance");
  if (raw === null) return failed(true, "余额响应里没有 availableBalance");
  // Novita 的金额单位是 0.0001 USD
  return succeeded([{ planName: "Novita AI", remaining: raw / 10000, total: null, used: null, unit: "USD" }]);
}

function parseMimo(body: Record<string, unknown>): ProviderBalance {
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
  const entries: BalanceEntry[] = [];
  for (const item of infos) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const total = readNumber(record, "total_available");
    if (total === null) continue;
    const frozen = readNumber(record, "frozen_balance") ?? 0;
    entries.push({
      planName: "Xiaomi MiMo",
      remaining: total - frozen,
      total: null,
      used: null,
      unit: typeof record.currency === "string" && record.currency ? record.currency : "CNY",
    });
  }
  return entries.length > 0 ? succeeded(entries) : failed(true, "余额响应里没有 balance_infos");
}

function parseZhipu(body: Record<string, unknown>, unit: string): ProviderBalance {
  if (body.success === false) {
    const message = typeof body.msg === "string" ? body.msg : "智谱余额接口返回失败";
    return failed(true, message);
  }
  const data =
    body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : body;
  const balance = readNumber(data, "availableBalance") ?? readNumber(data, "balance");
  if (balance === null) return failed(true, "余额响应里没有 availableBalance");
  return succeeded([
    {
      planName: unit === "CNY" ? "Zhipu GLM" : "Z.ai",
      remaining: balance,
      total: null,
      used: null,
      unit,
    },
  ]);
}

export async function checkProviderBalance(
  baseUrl: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  customConfig = "",
  model = "",
): Promise<ProviderBalance> {
  if (customConfig.trim()) {
    return queryCustomBalance(baseUrl, apiKey, model, customConfig, fetchImpl);
  }
  const kind = detectKind(baseUrl);
  if (!kind) {
    return {
      supported: false,
      success: false,
      entries: [],
      error: "该供应商未提供官方余额接口（CC Switch 支持 DeepSeek、StepFun、硅基流动、OpenRouter、Novita、小米 MiMo、智谱）",
      fetchedAt: Date.now(),
    };
  }
  if (!apiKey.trim()) return failed(true, "API Key 为空，无法查询余额");

  const bearer = { Authorization: `Bearer ${apiKey.trim()}` };
  const request = (url: string, headers: Record<string, string> = bearer) => requestJson(url, headers, fetchImpl);

  let response: Awaited<ReturnType<typeof requestJson>>;
  switch (kind) {
    case "deepseek":
      response = await request("https://api.deepseek.com/user/balance");
      break;
    case "stepfun":
      response = await request("https://api.stepfun.com/v1/accounts");
      break;
    case "siliconflow-cn":
      response = await request("https://api.siliconflow.cn/v1/user/info");
      break;
    case "siliconflow-com":
      response = await request("https://api.siliconflow.com/v1/user/info");
      break;
    case "openrouter":
      response = await request("https://openrouter.ai/api/v1/credits");
      break;
    case "novita":
      response = await request("https://api.novita.ai/v3/user/balance");
      break;
    case "mimo":
      response = await request("https://api.xiaomimimo.com/v1/platform/balance");
      break;
    case "zhipu-cn":
      response = await request("https://open.bigmodel.cn/api/biz/account/query-customer-account-report", {
        Authorization: apiKey.trim(),
        "Accept-Language": "en-US,en",
      });
      break;
    case "zhipu-intl":
      response = await request("https://api.z.ai/api/biz/account/query-customer-account-report", {
        Authorization: apiKey.trim(),
        "Accept-Language": "en-US,en",
      });
      break;
  }

  if (!response.ok) return failed(true, response.error);
  switch (kind) {
    case "deepseek":
      return parseDeepSeek(response.body);
    case "stepfun":
      return parseStepFun(response.body);
    case "siliconflow-cn":
      return parseSiliconFlow(response.body, "CNY");
    case "siliconflow-com":
      return parseSiliconFlow(response.body, "USD");
    case "openrouter":
      return parseOpenRouter(response.body);
    case "novita":
      return parseNovita(response.body);
    case "mimo":
      return parseMimo(response.body);
    case "zhipu-cn":
      return parseZhipu(response.body, "CNY");
    case "zhipu-intl":
      return parseZhipu(response.body, "USD");
  }
}
