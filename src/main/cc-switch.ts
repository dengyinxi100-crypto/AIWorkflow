import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  VENDOR_BY_ID,
  detectEndpointProtocol,
  looksLikeReasoningModel,
  matchVendorsByBaseUrl,
  normalizeEndpointBaseUrl,
  normalizeModelName,
  type VendorDefinition,
} from "../shared/provider-catalog";
import type {
  ApiEndpoint,
  ApiEndpointInput,
  ApiProvider,
  CcSwitchCandidate,
  CcSwitchImportResult,
  CcSwitchScanResult,
} from "../shared/types";
import type { AppDatabase } from "./database";

/**
 * CC Switch 导入器（只读）。
 *
 * CC Switch 默认把供应商放在 ~/.cc-switch/cc-switch.db 的 providers 表：
 *   id, app_type, name, settings_config(JSON), website_url, category, notes...
 * 本模块只读该库，把各 app 的配置归一化成我们自己的端点，密钥随后写入本应用加密库。
 * 不会修改 CC Switch 的任何文件。
 */

const PROVIDER_QUERY = `
  SELECT id, app_type, name, settings_config, website_url, category, notes
  FROM providers
  ORDER BY app_type ASC, sort_index ASC, created_at ASC
`;

interface CcSwitchRow {
  id: string;
  app_type: string;
  name: string;
  settings_config: string;
  website_url: string | null;
  category: string | null;
  notes: string | null;
}

interface CandidateInternal extends CcSwitchCandidate {
  apiKey: string;
}

export function resolveCcSwitchDbPath(): string {
  const explicit = process.env.AIWORKFLOW_CCSWITCH_DB;
  if (explicit) return explicit;
  const configDir = process.env.CC_SWITCH_CONFIG_DIR;
  if (configDir) return join(configDir, "cc-switch.db");
  return join(homedir(), ".cc-switch", "cc-switch.db");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function tomlString(config: string, key: string): string {
  const match = config.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m"));
  return match?.[1]?.trim() ?? "";
}

/** 在嵌套对象里按常见键名找字符串，避免为每个 app 写死完整结构 */
function findText(value: unknown, keys: readonly string[], depth = 0): string {
  if (depth > 6 || value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findText(item, keys, depth + 1);
      if (found) return found;
    }
    return "";
  }
  const record = asRecord(value);
  if (!record) return "";
  for (const [key, item] of Object.entries(record)) {
    if (keys.includes(key.toLowerCase()) && typeof item === "string" && item.trim()) {
      return item.trim();
    }
  }
  for (const item of Object.values(record)) {
    const found = findText(item, keys, depth + 1);
    if (found) return found;
  }
  return "";
}

function firstModelId(value: unknown): string {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) return item.trim();
      const record = asRecord(item);
      const id = text(record?.id) || text(record?.model) || text(record?.name);
      if (id) return id;
    }
    return "";
  }
  const record = asRecord(value);
  if (!record) return "";
  return Object.keys(record)[0] ?? "";
}

function defaultBaseUrl(appType: string): string {
  if (appType.includes("claude")) return "https://api.anthropic.com";
  if (appType.includes("codex")) return "https://api.openai.com/v1";
  if (appType.includes("gemini")) return "https://generativelanguage.googleapis.com";
  if (appType === "kimi") return "https://api.moonshot.cn/v1";
  if (appType === "minimax") return "https://api.minimax.cn/v1";
  return "";
}

function inferModel(baseUrl: string): string {
  const vendor: VendorDefinition | undefined = matchVendorsByBaseUrl(baseUrl)[0]?.vendor;
  return vendor?.models[0]?.id ?? "";
}

function protocolForApp(appType: string, baseUrl: string, model: string): ApiProvider {
  if (appType.includes("claude")) return "anthropic";
  if (appType.includes("gemini")) return "gemini";
  if (appType === "codex" || appType === "kimi" || appType === "minimax") return "openai";
  if (appType.includes("kimi")) return "openai";
  return detectEndpointProtocol({ baseUrl, model }).protocol;
}

function decodeCandidate(row: CcSwitchRow): CandidateInternal | null {
  let settings: unknown;
  try {
    settings = JSON.parse(row.settings_config);
  } catch {
    return null;
  }
  const root = asRecord(settings) ?? {};
  const env = asRecord(root.env) ?? {};
  const appType = row.app_type.trim().toLowerCase();

  let baseUrl = "";
  let apiKey = "";
  let model = "";

  if (appType.includes("claude")) {
    baseUrl = text(env.ANTHROPIC_BASE_URL);
    apiKey =
      text(env.ANTHROPIC_AUTH_TOKEN) ||
      text(env.ANTHROPIC_API_KEY) ||
      text(env.OPENROUTER_API_KEY) ||
      text(env.GOOGLE_API_KEY);
    model = text(env.ANTHROPIC_MODEL) || text(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
  } else if (appType.includes("gemini")) {
    baseUrl = text(env.GOOGLE_GEMINI_BASE_URL);
    apiKey = text(env.GEMINI_API_KEY) || text(env.GOOGLE_API_KEY);
    model = text(env.GEMINI_MODEL);
  } else if (appType.includes("codex")) {
    const auth = asRecord(root.auth) ?? {};
    baseUrl = text(root.base_url) || text(root.baseUrl);
    apiKey = text(auth.OPENAI_API_KEY) || text(auth.OPENAI_AUTH_TOKEN);
    const config = text(root.config);
    baseUrl = tomlString(config, "base_url") || baseUrl;
    model = tomlString(config, "model") || text(root.model);
  } else if (appType === "kimi" || appType.includes("kimi")) {
    const provider = asRecord(root.provider) ?? root;
    baseUrl = text(provider.base_url) || text(provider.baseUrl) || text(provider.baseURL);
    apiKey = text(provider.api_key) || text(provider.apiKey);
    model = text(provider.model) || firstModelId(root.models);
  } else if (appType === "opencode" || appType === "mcode") {
    const options = asRecord(root.options) ?? {};
    baseUrl = text(options.baseURL) || text(options.baseUrl);
    apiKey = text(options.apiKey);
    model = firstModelId(root.models);
  } else if (appType === "minimax") {
    baseUrl = findText(root, ["base_url", "baseurl", "openai_base_url"]);
    apiKey = findText(root, ["api_key", "apikey", "openai_api_key"]);
    model = firstModelId(root.models);
  } else {
    baseUrl = findText(root, ["base_url", "baseurl", "anthropic_base_url", "openai_base_url"]);
    apiKey = findText(root, ["api_key", "apikey", "anthropic_auth_token", "openai_api_key", "api_key"]);
    model = firstModelId(root.models);
  }

  // 兜底：不同 app 的字段名差异很大，最后统一按常见键递归找一次
  if (!baseUrl) {
    baseUrl = findText(root, [
      "base_url",
      "baseurl",
      "anthropic_base_url",
      "openai_base_url",
      "google_gemini_base_url",
    ]);
  }
  if (!apiKey) {
    apiKey = findText(root, [
      "api_key",
      "apikey",
      "anthropic_auth_token",
      "anthropic_api_key",
      "openai_api_key",
      "gemini_api_key",
      "google_api_key",
      "bearertoken",
    ]);
  }
  if (!model) {
    model =
      findText(root, ["model", "anthropic_model", "gemini_model", "openai_model"]) ||
      firstModelId(root.models);
  }

  baseUrl = normalizeEndpointBaseUrl(baseUrl || defaultBaseUrl(appType));
  let modelInferred = false;
  if (!model && baseUrl) {
    model = inferModel(baseUrl);
    modelInferred = Boolean(model);
  }
  model = normalizeModelName(model);

  if (!baseUrl) return null;

  const vendor = matchVendorsByBaseUrl(baseUrl)[0]?.vendor;
  const genericName = /^(default|custom|provider|默认|自定义)$/i.test(row.name.trim());
  const displayName = genericName && vendor ? `${row.name}（${vendor.name}）` : row.name || row.id;

  return {
    id: `${row.app_type}:${row.id}`,
    appType: row.app_type,
    providerId: row.id,
    name: displayName,
    baseUrl,
    model,
    modelInferred,
    hasApiKey: Boolean(apiKey),
    apiKey,
    protocol: protocolForApp(appType, baseUrl, model),
    websiteUrl: row.website_url,
    notes: row.notes,
    duplicate: false,
  };
}

function readRows(path: string): CcSwitchRow[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(PROVIDER_QUERY).all() as unknown as CcSwitchRow[];
  } finally {
    db.close();
  }
}

function scanInternal(database: AppDatabase): {
  found: boolean;
  path: string;
  message: string;
  candidates: CandidateInternal[];
} {
  const path = resolveCcSwitchDbPath();
  if (!existsSync(path)) {
    return {
      found: false,
      path,
      message: `未找到 CC Switch 数据库：${path}。请先打开一次 CC Switch，或安装后在其设置里确认数据目录。`,
      candidates: [],
    };
  }

  let rows: CcSwitchRow[];
  try {
    rows = readRows(path);
  } catch (error) {
    return {
      found: false,
      path,
      message: `读取 CC Switch 数据库失败：${error instanceof Error ? error.message : "未知错误"}`,
      candidates: [],
    };
  }

  const existing = database.listEndpoints();
  const seen = new Set<string>();
  const candidates: CandidateInternal[] = [];
  let invalid = 0;

  for (const row of rows) {
    const candidate = decodeCandidate(row);
    if (!candidate) {
      invalid += 1;
      continue;
    }
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    candidate.duplicate = existing.some(
      (endpoint) =>
        normalizeEndpointBaseUrl(endpoint.baseUrl) === candidate.baseUrl && endpoint.model === candidate.model,
    );
    candidates.push(candidate);
  }

  return {
    found: true,
    path,
    message:
      candidates.length > 0
        ? `从 CC Switch 读取到 ${candidates.length} 个供应商${invalid > 0 ? `，另有 ${invalid} 条配置无法解析已跳过` : ""}。`
        : "CC Switch 数据库里没有可导入的供应商配置。",
    candidates,
  };
}

export function scanCcSwitch(database: AppDatabase): CcSwitchScanResult {
  const result = scanInternal(database);
  return {
    found: result.found,
    path: result.path,
    message: result.message,
    candidates: result.candidates.map(({ apiKey: _apiKey, ...candidate }) => candidate),
  };
}

export async function importCcSwitch(
  database: AppDatabase,
  ids: readonly string[],
): Promise<CcSwitchImportResult> {
  const scan = scanInternal(database);
  if (!scan.found) return { imported: [], skipped: [], endpoints: database.listEndpoints() };

  const selected = new Set(ids);
  const imported: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const existing = database.listEndpoints();

  for (const candidate of scan.candidates) {
    if (!selected.has(candidate.id)) continue;
    if (existing.length + imported.length >= 10) {
      skipped.push({ name: candidate.name, reason: "已达到 10 个端点上限" });
      continue;
    }
    if (!candidate.model) {
      skipped.push({ name: candidate.name, reason: "没有可用模型，请先在 CC Switch 中配置模型" });
      continue;
    }
    if (
      existing.some(
        (endpoint) =>
          normalizeEndpointBaseUrl(endpoint.baseUrl) === candidate.baseUrl && endpoint.model === candidate.model,
      )
    ) {
      skipped.push({ name: candidate.name, reason: "本应用已有相同地址与模型的端点" });
      continue;
    }

    const input: ApiEndpointInput = {
      provider: candidate.protocol,
      baseUrl: candidate.baseUrl,
      apiKey: candidate.apiKey,
      model: candidate.model,
      supportsReasoning: looksLikeReasoningModel(candidate.model),
      enabled: true,
    };
    try {
      await database.saveEndpoint(input);
      imported.push(candidate.name);
    } catch (error) {
      skipped.push({
        name: candidate.name,
        reason: error instanceof Error ? error.message : "导入失败",
      });
    }
  }

  const endpoints: ApiEndpoint[] = database.listEndpoints();
  return { imported, skipped, endpoints };
}

/** 供测试检查模型推断和地址归一化 */
export function ccSwitchVendorForBaseUrl(baseUrl: string): string {
  return matchVendorsByBaseUrl(normalizeEndpointBaseUrl(baseUrl))[0]?.vendor.id ?? "";
}

export { VENDOR_BY_ID };
