import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type {
  ApiEndpoint,
  ApiEndpointInput,
  EndpointQuota,
  LocalTool,
  LocalToolType,
  QuotaState,
  SearchConfig,
  SearchConfigInput,
  SearchCredentials,
  ToolExecutionLog,
} from "../shared/types";
import {
  ROLE_DEFINITIONS,
  type RoleBinding,
  type RoleBindingIssue,
  type RoleBindingState,
  type RoleCustomization,
  type RoleId,
} from "../shared/roles";
import { AI_LEVEL_DEFINITION_MAP, DEFAULT_AI_LEVEL, isAiLevel, type AiLevel } from "../shared/ai-level";
import { normalizeEndpointBaseUrl, normalizeEndpointProtocol } from "../shared/provider-catalog";
import { TOOL_TEMPLATES } from "../shared/tool-templates";
import {
  BUILTIN_PERMISSION_RULES,
  type PermissionKind,
  type PermissionList,
  type PermissionRule,
  type PermissionRuleInput,
} from "../shared/permissions";
import { isAttachmentKind, type RunAttachment } from "../shared/attachments";
import {
  STAGE_DEFINITIONS,
  type RunPlan,
  type RunMessage,
  type RunMessageKind,
  type RunQuestion,
  type RunStatus,
  type RunReview,
  type StageId,
  type StageLogRecord,
  type StageRecord,
  type StageStatus,
  type WorkflowRun,
  type WorkflowRunDetail,
} from "../shared/workflow";
import type { SecretCipher } from "./secret-cipher";

interface EndpointRow {
  id: string;
  provider: ApiEndpoint["provider"];
  base_url: string;
  api_key_enc: Uint8Array;
  key_fingerprint: string;
  model: string;
  supports_reasoning: number;
  enabled: number;
  quota_tokens: number;
  balance_config: string;
  created_at: number;
  updated_at: number;
}

interface UsageAggregateRow {
  endpoint_id: string;
  used_tokens: number;
  call_count: number;
  estimated_call_count: number;
  last_used_at: number | null;
}

interface SearchRow {
  provider: SearchConfig["provider"];
  api_key_enc: Uint8Array;
  max_results: number;
  enabled: number;
  updated_at: number;
}

interface ToolRow {
  id: string;
  name: string;
  path: string;
  type: string;
  auto_approve: number;
  category: string;
  manual_path: string;
}

interface BindingRow {
  role: string;
  endpoint_id: string | null;
  updated_at: number;
}

interface RunRow {
  id: string;
  project_name: string;
  status: RunStatus;
  current_stage: StageId;
  requirement: string;
  attachments_json: string | null;
  mode: string;
  created_at: number;
  updated_at: number;
  archived_at: number;
  error: string | null;
  review_json: string | null;
  plan_json: string | null;
  questions_json: string | null;
  written_json: string | null;
}

interface RunMessageRow {
  id: string;
  run_id: string;
  role: string;
  kind: string;
  content: string;
  stage: string | null;
  created_at: number;
}

interface StageRow {
  id: string;
  run_id: string;
  stage: StageId;
  role: string;
  ok: number;
  escalated: number;
  duration_ms: number;
  status: StageStatus;
  attempts: number;
  output_json: string | null;
  error: string | null;
  started_at: number | null;
  finished_at: number | null;
}

interface ToolLogRow {
  id: string;
  run_id: string;
  tool_id: string | null;
  command: string;
  output: string | null;
  success: number;
  created_at: number;
}

interface StageLogRow {
  id: number;
  run_id: string;
  stage: string;
  attempt: number;
  role: string;
  level: string;
  message: string;
  created_at: number;
}

interface PermissionRuleRow {
  id: string;
  list: string;
  kind: string;
  pattern: string;
  note: string;
  builtin: number;
  enabled: number;
  created_at: number;
}

/** 读取任务划分计划：历史运行的旧数据没有该字段，按 null 处理 */
function parseRunPlan(raw: string | null): RunPlan | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RunPlan;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.stages)) return null;
    return {
      scope: typeof parsed.scope === "string" ? parsed.scope : "fullstack",
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      deliverables: Array.isArray(parsed.deliverables) ? parsed.deliverables.filter((item) => typeof item === "string") : [],
      assumptions: Array.isArray(parsed.assumptions) ? parsed.assumptions.filter((item) => typeof item === "string") : [],
      roles: Array.isArray(parsed.roles)
        ? parsed.roles.filter((role) => role && typeof role.role === "string")
        : [],
      stages: parsed.stages.filter(
        (stage) => stage && typeof stage.id === "string" && typeof stage.needed === "boolean",
      ),
      skipped: Array.isArray(parsed.skipped) ? parsed.skipped.filter((item) => item && typeof item.id === "string") : [],
      projectState:
        parsed.projectState && typeof parsed.projectState === "object"
          ? {
              existing: Array.isArray(parsed.projectState.existing)
                ? parsed.projectState.existing.filter((item) => typeof item === "string")
                : [],
              missing: Array.isArray(parsed.projectState.missing)
                ? parsed.projectState.missing.filter((item) => typeof item === "string")
                : [],
            }
          : { existing: [], missing: [] },
      source: parsed.source === "fallback" ? "fallback" : "triage",
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
    };
  } catch {
    return null;
  }
}

/** 读取已写入工作区的文件列表 */
function parseWrittenFiles(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

/** 读取待回答的问题 */
function parseRunQuestions(raw: string | null): RunQuestion[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const questions: RunQuestion[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (typeof record.question !== "string" || !record.question.trim()) continue;
      questions.push({
        id: typeof record.id === "string" ? record.id : randomUUID(),
        stage: (typeof record.stage === "string" ? record.stage : "TRIAGE") as StageId,
        question: record.question,
        options: Array.isArray(record.options)
          ? record.options.filter((option): option is string => typeof option === "string").slice(0, 6)
          : [],
        why: typeof record.why === "string" ? record.why : "",
        createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
      });
    }
    return questions.slice(0, 6);
  } catch {
    return [];
  }
}

const DEFAULT_SEARCH_CONFIG: SearchConfig = {
  provider: "tavily",
  maxResults: 5,
  enabled: false,
  hasApiKey: false,
  updatedAt: null,
};

/** 密钥指纹：只暴露 SHA-256 前 8 位，用于确认每个端点用的是哪把密钥 */
export function fingerprintApiKey(apiKey: string): string {
  if (!apiKey) return "";
  return createHash("sha256").update(apiKey, "utf8").digest("hex").slice(0, 8);
}

/**
 * node:sqlite 返回的 BLOB 是 Uint8Array，而 safeStorage 需要 Buffer。
 * 不转换的话，跨重启读取密钥会把字节数组当成字符串，表现就是密钥失效/401。
 */
export function encryptedKeyBuffer(value: Uint8Array): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

/** 读取运行时容错：历史数据或手工改库导致字段缺失时退回空附件，不影响运行列表 */
function parseRunAttachments(raw: string | null): RunAttachment[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const attachments: RunAttachment[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || !isAttachmentKind(record.kind)) continue;
    if (typeof record.name !== "string" || record.name.length === 0) continue;
    attachments.push({
      id: record.id,
      kind: record.kind,
      name: record.name,
      source: typeof record.source === "string" ? record.source : "",
      size: typeof record.size === "number" && Number.isFinite(record.size) ? record.size : 0,
      mime: typeof record.mime === "string" ? record.mime : "",
      excerpt: typeof record.excerpt === "string" ? record.excerpt : "",
      ...(typeof record.preview === "string" && record.preview.length > 0
        ? { preview: record.preview }
        : {}),
      ...(typeof record.note === "string" && record.note.length > 0 ? { note: record.note } : {}),
    });
  }
  return attachments;
}

export class AppDatabase {
  private readonly db: DatabaseSync;

  constructor(
    readonly databasePath: string,
    private readonly cipher: SecretCipher,
  ) {
    this.db = new DatabaseSync(databasePath);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    this.createSchema();
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS api_endpoint (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key_enc BLOB NOT NULL,
        key_fingerprint TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        supports_reasoning INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS search_config (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        api_key_enc BLOB NOT NULL,
        max_results INTEGER NOT NULL DEFAULT 5,
        enabled INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_tool (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        type TEXT NOT NULL,
        auto_approve INTEGER NOT NULL DEFAULT 0,
        category TEXT NOT NULL DEFAULT '其他',
        manual_path TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS workflow_run (
        id TEXT PRIMARY KEY,
        project_name TEXT NOT NULL,
        status TEXT NOT NULL,
        current_stage TEXT NOT NULL,
        archived_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS stage_record (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        role TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0,
        escalated INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (run_id) REFERENCES workflow_run(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS role_binding (
        role TEXT PRIMARY KEY,
        endpoint_id TEXT,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (endpoint_id) REFERENCES api_endpoint(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS role_customization (
        role TEXT PRIMARY KEY,
        style TEXT NOT NULL DEFAULT '',
        custom_prompt TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS tool_exec_log (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tool_id TEXT,
        command TEXT NOT NULL,
        output TEXT,
        success INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_run(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_stage_record_run ON stage_record(run_id);
        CREATE INDEX IF NOT EXISTS idx_tool_exec_log_run ON tool_exec_log(run_id);

      CREATE TABLE IF NOT EXISTS stage_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        role TEXT NOT NULL DEFAULT '',
        level TEXT NOT NULL DEFAULT 'info',
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_run(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_stage_log_run ON stage_log(run_id, id);

      CREATE TABLE IF NOT EXISTS run_message (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        stage TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_run(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_run_message_run ON run_message(run_id, created_at, id);

      CREATE TABLE IF NOT EXISTS endpoint_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        endpoint_id TEXT NOT NULL,
        run_id TEXT,
        stage TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT '',
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        estimated INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_endpoint_usage_endpoint ON endpoint_usage(endpoint_id, id);

      CREATE TABLE IF NOT EXISTS permission_rule (
        id TEXT PRIMARY KEY,
        list TEXT NOT NULL,
        kind TEXT NOT NULL,
        pattern TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        builtin INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_setting (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.migrateSchema();
    this.seedPermissionRules();
  }

  /** 首次启动写入内置权限规则；已存在则跳过，保证用户改动不被覆盖 */
  private seedPermissionRules(): void {
    const count = this.db.prepare("SELECT COUNT(*) AS count FROM permission_rule").get() as { count: number };
    if (count.count > 0) return;
    const now = Date.now();
    const insert = this.db.prepare(`
      INSERT INTO permission_rule (id, list, kind, pattern, note, builtin, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    `);
    this.db.exec("BEGIN");
    try {
      for (const rule of BUILTIN_PERMISSION_RULES) {
        insert.run(rule.id, rule.list, rule.kind, rule.pattern, rule.note, rule.enabled ? 1 : 0, now);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private migrateSchema(): void {
    const toolColumns = this.db.prepare("PRAGMA table_info(local_tool)").all() as { name: string }[];
    if (!toolColumns.some((column) => column.name === "category")) {
      this.db.exec("ALTER TABLE local_tool ADD COLUMN category TEXT NOT NULL DEFAULT '其他'");
    }
    if (!toolColumns.some((column) => column.name === "manual_path")) {
      this.db.exec("ALTER TABLE local_tool ADD COLUMN manual_path TEXT NOT NULL DEFAULT ''");
    }

    // 自动执行是高风险授权，升级时一次性重置为关闭；之后用户逐项开启的选择不再被覆盖
    const reset = this.db
      .prepare("SELECT value FROM app_setting WHERE key = 'tools_auto_approve_reset_v1'")
      .get() as { value: string } | undefined;
    if (!reset) {
      this.db.exec("UPDATE local_tool SET auto_approve = 0");
      this.db
        .prepare("INSERT INTO app_setting (key, value, updated_at) VALUES ('tools_auto_approve_reset_v1', '1', ?)")
        .run(Date.now());
    }

    // Step 3 扩展：运行与阶段记录需要需求描述、执行模式、状态、尝试次数与产出
    const runColumns = this.db.prepare("PRAGMA table_info(workflow_run)").all() as { name: string }[];
    const addRunColumn = (name: string, definition: string) => {
      if (!runColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE workflow_run ADD COLUMN ${name} ${definition}`);
      }
    };
    addRunColumn("requirement", "TEXT NOT NULL DEFAULT ''");
    addRunColumn("attachments_json", "TEXT");
    addRunColumn("mode", "TEXT NOT NULL DEFAULT 'mock'");
    addRunColumn("created_at", "INTEGER NOT NULL DEFAULT 0");
    addRunColumn("updated_at", "INTEGER NOT NULL DEFAULT 0");
    addRunColumn("error", "TEXT");
    addRunColumn("review_json", "TEXT");
    // 任务划分计划与 AI 提问：让「暂停 → 补充 → 继续」能继承上下文
    addRunColumn("plan_json", "TEXT");
    addRunColumn("questions_json", "TEXT");
    // 已确认写入工作区的文件：后续角色在此基础上增量修改
    addRunColumn("written_json", "TEXT");
    // 归档：只从默认列表隐藏，阶段记录、日志与对话仍保留
    addRunColumn("archived_at", "INTEGER NOT NULL DEFAULT 0");

    const stageColumns = this.db.prepare("PRAGMA table_info(stage_record)").all() as { name: string }[];
    const addStageColumn = (name: string, definition: string) => {
      if (!stageColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE stage_record ADD COLUMN ${name} ${definition}`);
      }
    };
    addStageColumn("status", "TEXT NOT NULL DEFAULT 'pending'");
    addStageColumn("attempts", "INTEGER NOT NULL DEFAULT 0");
    addStageColumn("output_json", "TEXT");
    addStageColumn("error", "TEXT");
    addStageColumn("started_at", "INTEGER");
    addStageColumn("finished_at", "INTEGER");

    // 额度台账：端点额度上限 + 每次调用的 token 用量
    const endpointColumns = this.db.prepare("PRAGMA table_info(api_endpoint)").all() as { name: string }[];
    if (!endpointColumns.some((column) => column.name === "quota_tokens")) {
      this.db.exec("ALTER TABLE api_endpoint ADD COLUMN quota_tokens INTEGER NOT NULL DEFAULT 0");
    }
    // 密钥指纹：用于确认每个端点各自保存了哪把密钥，不保存明文
    if (!endpointColumns.some((column) => column.name === "key_fingerprint")) {
      this.db.exec("ALTER TABLE api_endpoint ADD COLUMN key_fingerprint TEXT NOT NULL DEFAULT ''");
    }
    if (!endpointColumns.some((column) => column.name === "balance_config")) {
      this.db.exec("ALTER TABLE api_endpoint ADD COLUMN balance_config TEXT NOT NULL DEFAULT ''");
    }
  }

  listEndpoints(): ApiEndpoint[] {
    const rows = this.db
      .prepare("SELECT * FROM api_endpoint ORDER BY created_at ASC, id ASC")
      .all() as unknown as EndpointRow[];
    return rows.map((row) => this.toEndpoint(row));
  }

  async saveEndpoint(input: ApiEndpointInput): Promise<ApiEndpoint> {
    const existing = input.id ? this.getEndpointRow(input.id) : undefined;
    if (input.id && !existing) throw new Error("要更新的端点不存在，可能已被删除");
    if (!existing) {
      const count = this.db.prepare("SELECT COUNT(*) AS count FROM api_endpoint").get() as { count: number };
      if (count.count >= 10) throw new Error("最多只能配置 10 个 API 端点");
    }

    const now = Date.now();
    const id = existing?.id ?? randomUUID();
    const encryptedKey =
      input.apiKey !== undefined
        ? await this.cipher.encrypt(input.apiKey)
        : existing?.api_key_enc ?? Buffer.alloc(0);
    const keyFingerprint =
      input.apiKey !== undefined
        ? fingerprintApiKey(input.apiKey)
        : existing?.key_fingerprint ?? "";
    const provider = normalizeEndpointProtocol(input.provider, {
      baseUrl: input.baseUrl,
      model: input.model,
      ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    });
    // MiniMax 旧域名等历史地址在保存时纠正，避免下次调用仍然 401
    const baseUrl = normalizeEndpointBaseUrl(input.baseUrl);

    this.db
      .prepare(`
        INSERT INTO api_endpoint (
          id, provider, base_url, api_key_enc, key_fingerprint, model, supports_reasoning,
          enabled, quota_tokens, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider,
          base_url = excluded.base_url,
          api_key_enc = excluded.api_key_enc,
          key_fingerprint = excluded.key_fingerprint,
          model = excluded.model,
          supports_reasoning = excluded.supports_reasoning,
          enabled = excluded.enabled,
          quota_tokens = excluded.quota_tokens,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        provider,
        baseUrl,
        encryptedKey,
        keyFingerprint,
        input.model,
        input.supportsReasoning ? 1 : 0,
        input.enabled ? 1 : 0,
        input.quotaTokens === undefined ? (existing?.quota_tokens ?? 0) : Math.max(0, Math.round(input.quotaTokens)),
        existing?.created_at ?? now,
        now,
      );

    const saved = this.getEndpointRow(id);
    if (!saved) throw new Error("端点保存后读取失败");
    return this.toEndpoint(saved);
  }

  deleteEndpoint(id: string): void {
    if (!id || typeof id !== "string") throw new Error("端点 ID 无效");
    const result = this.db.prepare("DELETE FROM api_endpoint WHERE id = ?").run(id);
    if (result.changes === 0) throw new Error("端点不存在或已被删除");
  }

  /** 为旧版本保存的密钥补指纹；顺带验证历史密钥仍能解密 */
  async backfillKeyFingerprints(): Promise<void> {
    const rows = this.db
      .prepare("SELECT id, api_key_enc FROM api_endpoint WHERE key_fingerprint = '' AND length(api_key_enc) > 0")
      .all() as { id: string; api_key_enc: Uint8Array }[];
    for (const row of rows) {
      try {
        const apiKey = await this.cipher.decrypt(encryptedKeyBuffer(row.api_key_enc));
        if (!apiKey) continue;
        this.db.prepare("UPDATE api_endpoint SET key_fingerprint = ? WHERE id = ?").run(
          fingerprintApiKey(apiKey),
          row.id,
        );
      } catch {
        // 安全存储暂不可用时保持空指纹，下次启动再补
      }
    }
  }

  async resolveEndpointApiKey(input: ApiEndpointInput): Promise<string> {
    if (input.apiKey !== undefined) return input.apiKey;
    if (!input.id) return "";
    const row = this.getEndpointRow(input.id);
    if (!row) throw new Error("端点不存在，无法读取已保存的密钥");
    return await this.cipher.decrypt(encryptedKeyBuffer(row.api_key_enc));
  }

  /** 供 LLM 客户端使用：取出端点信息与解密后的密钥（仅在主进程内流转） */
  async resolveEndpointForLlm(id: string): Promise<{
    provider: ApiEndpoint["provider"];
    baseUrl: string;
    model: string;
    apiKey: string;
    enabled: boolean;
  }> {
    const row = this.getEndpointRow(id);
    if (!row) throw new Error("端点不存在或已被删除");
    const apiKey = row.api_key_enc.length > 0 ? await this.cipher.decrypt(encryptedKeyBuffer(row.api_key_enc)) : "";
    const baseUrl = normalizeEndpointBaseUrl(row.base_url);
    return {
      provider: normalizeEndpointProtocol(row.provider, {
        baseUrl,
        model: row.model,
        ...(apiKey ? { apiKey } : {}),
      }),
      baseUrl,
      model: row.model,
      apiKey,
      enabled: row.enabled === 1,
    };
  }

  getSearchConfig(): SearchConfig {
    const row = this.db.prepare("SELECT * FROM search_config WHERE id = 'default'").get() as
      | SearchRow
      | undefined;
    if (!row) return { ...DEFAULT_SEARCH_CONFIG };
    return {
      provider: row.provider,
      maxResults: row.max_results,
      enabled: row.enabled === 1,
      hasApiKey: row.api_key_enc.length > 0,
      updatedAt: row.updated_at,
    };
  }

  async saveSearchConfig(input: SearchConfigInput): Promise<SearchConfig> {
    const existing = this.db.prepare("SELECT * FROM search_config WHERE id = 'default'").get() as
      | SearchRow
      | undefined;
    const canReuseKey = existing?.provider === input.provider;
    let encryptedKey: Buffer = Buffer.alloc(0);

    if (input.provider !== "puppeteer") {
      encryptedKey =
        input.apiKey !== undefined
          ? await this.cipher.encrypt(input.apiKey)
          : canReuseKey
            ? encryptedKeyBuffer(existing.api_key_enc)
            : Buffer.alloc(0);
      if (encryptedKey.length === 0) {
        throw new Error("首次配置此搜索引擎时需要填写 API Key");
      }
    }

    this.db
      .prepare(`
        INSERT INTO search_config (id, provider, api_key_enc, max_results, enabled, updated_at)
        VALUES ('default', ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider,
          api_key_enc = excluded.api_key_enc,
          max_results = excluded.max_results,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `)
      .run(
        input.provider,
        encryptedKey,
        input.maxResults,
        input.enabled ? 1 : 0,
        Date.now(),
      );
    return this.getSearchConfig();
  }

  async getSearchCredentials(): Promise<SearchCredentials | null> {
    const row = this.db.prepare("SELECT * FROM search_config WHERE id = 'default'").get() as
      | SearchRow
      | undefined;
    if (!row) return null;
    return {
      provider: row.provider,
      apiKey: row.api_key_enc.length > 0 ? await this.cipher.decrypt(encryptedKeyBuffer(row.api_key_enc)) : "",
      maxResults: row.max_results,
    };
  }

  listTools(): LocalTool[] {
    const rows = this.db.prepare("SELECT * FROM local_tool ORDER BY name ASC").all() as unknown as ToolRow[];
    return rows
      .map((row) => {
        // 手动绑定优先：扫描路径只作为回退，避免重新扫描覆盖用户选择
        const path = row.manual_path || row.path;
        return {
          id: row.id,
          name: row.name,
          path,
          type: row.type as LocalToolType,
          autoApprove: row.auto_approve === 1,
          category: row.category,
          detected: path.length > 0,
          manual: row.manual_path.length > 0,
          exists: path.length > 0 && existsSync(path),
        };
      })
      .filter((tool) => tool.path.length > 0);
  }

  replaceTools(tools: LocalTool[]): LocalTool[] {
    const previous = new Map(this.listTools().map((tool) => [tool.id, tool.autoApprove]));
    const statement = this.db.prepare(`
      INSERT INTO local_tool (id, name, path, type, auto_approve, category, manual_path)
      VALUES (?, ?, ?, ?, ?, ?, '')
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        path = excluded.path,
        type = excluded.type,
        category = excluded.category
    `);

    // 手动绑定的文件被移动/删除时，先释放绑定，让本次扫描结果可以接手
    const manualRows = this.db
      .prepare("SELECT id, manual_path FROM local_tool WHERE manual_path <> ''")
      .all() as { id: string; manual_path: string }[];
    for (const row of manualRows) {
      if (!existsSync(row.manual_path)) {
        this.db.prepare("UPDATE local_tool SET manual_path = '' WHERE id = ?").run(row.id);
      }
    }

    this.db.exec("BEGIN");
    try {
      const ids = tools.map((tool) => tool.id);
      if (ids.length > 0) {
        const placeholders = ids.map(() => "?").join(", ");
        // 只删除既没有扫描到、也没有手动绑定的工具
        this.db
          .prepare(`DELETE FROM local_tool WHERE manual_path = '' AND id NOT IN (${placeholders})`)
          .run(...ids);
      } else {
        this.db.exec("DELETE FROM local_tool WHERE manual_path = ''");
      }
      for (const tool of tools) {
        statement.run(tool.id, tool.name, tool.path, tool.type, (previous.get(tool.id) ?? false) ? 1 : 0, tool.category);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.listTools();
  }

  setToolAutoApprove(id: string, autoApprove: boolean): void {
    if (typeof id !== "string" || !id) throw new Error("工具 ID 无效");
    const result = this.db.prepare("UPDATE local_tool SET auto_approve = ? WHERE id = ?").run(autoApprove ? 1 : 0, id);
    if (result.changes === 0) throw new Error("工具不存在，请先重新扫描");
  }

  /** 一键关闭全部自动执行（也用于升级后的安全重置） */
  disableAllToolAutoApprove(): void {
    this.db.prepare("UPDATE local_tool SET auto_approve = 0").run();
  }

  /**
   * 手动绑定工具路径。path 为 null 时清除绑定：
   * 仍有扫描路径的工具回退到自动路径，纯手动工具则整行删除。
   */
  setToolManualPath(id: string, path: string | null): void {
    const template = TOOL_TEMPLATES.find((item) => item.id === id);
    if (!template) throw new Error("未知的本地工具");
    const existing = this.db.prepare("SELECT path FROM local_tool WHERE id = ?").get(id) as
      | { path: string }
      | undefined;

    if (!path) {
      if (!existing) throw new Error("该工具尚未手动绑定");
      if (existing.path.length === 0) {
        this.db.prepare("DELETE FROM local_tool WHERE id = ?").run(id);
      } else {
        this.db.prepare("UPDATE local_tool SET manual_path = '' WHERE id = ?").run(id);
      }
      return;
    }

    this.db
      .prepare(`
        INSERT INTO local_tool (id, name, path, type, auto_approve, category, manual_path)
        VALUES (?, ?, '', ?, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          type = excluded.type,
          category = excluded.category,
          manual_path = excluded.manual_path
      `)
      .run(template.id, template.name, template.type, template.category, path);
  }

  listRoleBindings(): RoleBinding[] {
    const rows = this.db.prepare("SELECT role, endpoint_id, updated_at FROM role_binding").all() as unknown as BindingRow[];
    const byRole = new Map(rows.map((row) => [row.role, row]));
    const endpoints = new Map(this.listEndpoints().map((endpoint) => [endpoint.id, endpoint]));

    return ROLE_DEFINITIONS.map((definition) => {
      const row = byRole.get(definition.id);
      const endpoint = row?.endpoint_id ? endpoints.get(row.endpoint_id) : undefined;
      return {
        role: definition.id,
        endpointId: endpoint?.id ?? null,
        endpointLabel: endpoint ? `${endpoint.model} · ${endpoint.baseUrl}` : null,
        updatedAt: row?.updated_at ?? null,
      };
    });
  }

  setRoleBinding(role: RoleId, endpointId: string | null): void {
    if (endpointId !== null && !this.getEndpointRow(endpointId)) {
      throw new Error("要绑定的 API 端点不存在，可能已被删除");
    }
    this.db
      .prepare(`
        INSERT INTO role_binding (role, endpoint_id, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(role) DO UPDATE SET endpoint_id = excluded.endpoint_id, updated_at = excluded.updated_at
      `)
      .run(role, endpointId, Date.now());
  }

  listRoleCustomizations(): RoleCustomization[] {
    const rows = this.db
      .prepare("SELECT role, style, custom_prompt, updated_at FROM role_customization")
      .all() as unknown as { role: RoleId; style: string; custom_prompt: string; updated_at: number }[];
    const byRole = new Map(rows.map((row) => [row.role, row]));
    return ROLE_DEFINITIONS.map((definition) => {
      const row = byRole.get(definition.id);
      return {
        role: definition.id,
        style: row?.style ?? "",
        customPrompt: row?.custom_prompt ?? "",
        updatedAt: row?.updated_at ?? 0,
      };
    });
  }

  getRoleCustomization(role: RoleId): RoleCustomization {
    const row = this.db
      .prepare("SELECT role, style, custom_prompt, updated_at FROM role_customization WHERE role = ?")
      .get(role) as { role: RoleId; style: string; custom_prompt: string; updated_at: number } | undefined;
    return {
      role,
      style: row?.style ?? "",
      customPrompt: row?.custom_prompt ?? "",
      updatedAt: row?.updated_at ?? 0,
    };
  }

  saveRoleCustomization(role: RoleId, style: string, customPrompt: string): void {
    if (!ROLE_DEFINITIONS.some((definition) => definition.id === role)) {
      throw new Error("角色不存在");
    }
    if (typeof style !== "string" || typeof customPrompt !== "string") {
      throw new Error("提示词和风格必须是文本");
    }
    if (style.length > 500) throw new Error("风格不能超过 500 字符");
    if (customPrompt.length > 4000) throw new Error("角色提示词不能超过 4000 字符");
    this.db
      .prepare(`
        INSERT INTO role_customization (role, style, custom_prompt, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(role) DO UPDATE SET
          style = excluded.style,
          custom_prompt = excluded.custom_prompt,
          updated_at = excluded.updated_at
      `)
      .run(role, style.trim(), customPrompt.trim(), Date.now());
  }

  /**
   * 绑定检查：
   * - manager 必须绑定（阻断运行）
   * - manager 不能与其他角色使用完全相同的 API Key（阻断运行，防止自我兜底死锁）
   * - 绑定了已停用端点给出警告
   */
  async getRoleBindingState(): Promise<RoleBindingState> {
    const bindings = this.listRoleBindings();
    const issues: RoleBindingIssue[] = [];
    const endpoints = new Map(this.listEndpoints().map((endpoint) => [endpoint.id, endpoint]));
    const manager = bindings.find((binding) => binding.role === "manager") ?? null;

    if (!manager?.endpointId) {
      issues.push({
        role: "manager",
        level: "blocking",
        message: "管理模型（manager）尚未绑定 API 端点，运行已被拦截",
      });
    }

    for (const binding of bindings) {
      if (!binding.endpointId) continue;
      const endpoint = endpoints.get(binding.endpointId);
      if (endpoint && !endpoint.enabled) {
        issues.push({
          role: binding.role,
          level: "warning",
          message: "绑定的端点已停用，真实调用时将无法使用",
        });
      }
    }

    if (manager?.endpointId) {
      const managerKey = await this.getEndpointKey(manager.endpointId);
      if (managerKey) {
        for (const binding of bindings) {
          if (binding.role === "manager" || !binding.endpointId) continue;
          const key = await this.getEndpointKey(binding.endpointId);
          if (key && key === managerKey) {
            issues.push({
              role: binding.role,
              level: "blocking",
              message: "与管理模型使用完全相同的 API Key，会导致自我兜底死锁，请改绑其他端点",
            });
          }
        }
      }
    }

    return {
      bindings,
      issues,
      managerBound: Boolean(manager?.endpointId),
      runnable: !issues.some((issue) => issue.level === "blocking"),
    };
  }

  createRun(
    projectName: string,
    requirement: string,
    mode: WorkflowRun["mode"],
    options: { id?: string; attachments?: readonly RunAttachment[] } = {},
  ): WorkflowRunDetail {
    const id = options.id ?? randomUUID();
    const attachments = options.attachments ?? [];
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO workflow_run (
          id, project_name, status, current_stage, requirement, attachments_json, mode, created_at, updated_at, error
        ) VALUES (?, ?, 'running', 'INIT', ?, ?, ?, ?, ?, NULL)
      `)
      .run(
        id,
        projectName,
        requirement,
        attachments.length > 0 ? JSON.stringify(attachments) : null,
        mode,
        now,
        now,
      );

    const insertStage = this.db.prepare(`
      INSERT INTO stage_record (
        id, run_id, stage, role, ok, escalated, duration_ms,
        status, attempts, output_json, error, started_at, finished_at
      ) VALUES (?, ?, ?, ?, 0, 0, 0, 'pending', 0, NULL, NULL, NULL, NULL)
    `);
    this.db.exec("BEGIN");
    try {
      for (const definition of STAGE_DEFINITIONS) {
        insertStage.run(randomUUID(), id, definition.id, definition.role ?? "");
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    const detail = this.getRun(id);
    if (!detail) throw new Error("运行创建后读取失败");
    return detail;
  }

  updateRun(
    id: string,
    patch: {
      status?: RunStatus;
      currentStage?: StageId;
      error?: string | null;
      mode?: WorkflowRun["mode"];
      review?: RunReview | null;
      plan?: RunPlan | null;
      questions?: RunQuestion[] | null;
    },
  ): void {
    const current = this.getRunRow(id);
    if (!current) throw new Error("运行不存在");
    this.db
      .prepare(`
        UPDATE workflow_run
        SET status = ?, current_stage = ?, error = ?, mode = ?, review_json = ?,
            plan_json = ?, questions_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.status ?? current.status,
        patch.currentStage ?? current.current_stage,
        patch.error === undefined ? current.error : patch.error,
        patch.mode ?? current.mode,
        patch.review === undefined
          ? current.review_json
          : patch.review === null
            ? null
            : JSON.stringify(patch.review),
        patch.plan === undefined
          ? current.plan_json
          : patch.plan === null
            ? null
            : JSON.stringify(patch.plan),
        patch.questions === undefined
          ? current.questions_json
          : patch.questions === null || patch.questions.length === 0
            ? null
            : JSON.stringify(patch.questions),
        Date.now(),
        id,
      );
  }

  updateStage(
    id: string,
    patch: {
      role?: RoleId | null;
      status?: StageStatus;
      ok?: boolean;
      escalated?: boolean;
      attempts?: number;
      durationMs?: number;
      output?: unknown;
      error?: string | null;
      startedAt?: number | null;
      finishedAt?: number | null;
    },
  ): void {
    const row = this.db.prepare("SELECT * FROM stage_record WHERE id = ?").get(id) as StageRow | undefined;
    if (!row) throw new Error("阶段记录不存在");

    const outputJson =
      patch.output === undefined ? row.output_json : patch.output === null ? null : JSON.stringify(patch.output);

    this.db
      .prepare(`
        UPDATE stage_record
        SET role = ?, status = ?, ok = ?, escalated = ?, attempts = ?, duration_ms = ?,
            output_json = ?, error = ?, started_at = ?, finished_at = ?
        WHERE id = ?
      `)
      .run(
        patch.role === undefined ? row.role : (patch.role ?? ""),
        patch.status ?? row.status,
        (patch.ok ?? row.ok === 1) ? 1 : 0,
        (patch.escalated ?? row.escalated === 1) ? 1 : 0,
        patch.attempts ?? row.attempts,
        patch.durationMs ?? row.duration_ms,
        outputJson,
        patch.error === undefined ? row.error : patch.error,
        patch.startedAt === undefined ? row.started_at : patch.startedAt,
        patch.finishedAt === undefined ? row.finished_at : patch.finishedAt,
        id,
      );
  }

  /** 记录本次运行已确认写入工作区的文件（去重、保持稳定顺序） */
  appendWrittenFiles(id: string, files: readonly string[]): string[] {
    const row = this.getRunRow(id);
    if (!row) throw new Error("运行不存在");
    const current = parseWrittenFiles(row.written_json);
    const next = [...current];
    for (const file of files) {
      const path = file.trim();
      if (path && !next.includes(path)) next.push(path);
    }
    this.db
      .prepare("UPDATE workflow_run SET written_json = ?, updated_at = ? WHERE id = ?")
      .run(next.length > 0 ? JSON.stringify(next) : null, Date.now(), id);
    return next;
  }

  listRuns(includeArchived = false): WorkflowRun[] {
    // manual-run 只是工具日志的外键宿主，不属于用户历史
    const where = includeArchived
      ? "WHERE id <> 'manual-run'"
      : "WHERE id <> 'manual-run' AND archived_at = 0";
    const rows = this.db
      .prepare(`SELECT * FROM workflow_run ${where} ORDER BY created_at DESC, id DESC LIMIT 100`)
      .all() as unknown as RunRow[];
    return rows.map((row) => this.toRun(row));
  }

  /** 归档/恢复运行；内置 manual-run 支撑工具日志，不允许操作 */
  setRunArchived(id: string, archived: boolean): WorkflowRun {
    if (id === "manual-run") throw new Error("内置运行不能归档");
    const row = this.getRunRow(id);
    if (!row) throw new Error("运行不存在或已被删除");
    const now = Date.now();
    this.db
      .prepare("UPDATE workflow_run SET archived_at = ?, updated_at = ? WHERE id = ?")
      .run(archived ? now : 0, now, id);
    const updated = this.getRunRow(id);
    if (!updated) throw new Error("运行不存在或已被删除");
    return this.toRun(updated);
  }

  /**
   * 永久删除运行：阶段记录、动作日志、工具日志、人机对话由外键级联删除。
   * 额度台账保留已发生的 token 消耗，只把 run_id 置空，避免删历史把账目一起删掉。
   */
  deleteRun(id: string): void {
    if (id === "manual-run") throw new Error("内置运行不能删除");
    const row = this.getRunRow(id);
    if (!row) throw new Error("运行不存在或已被删除");
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE endpoint_usage SET run_id = NULL WHERE run_id = ?").run(id);
      this.db.prepare("DELETE FROM workflow_run WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 追加一条运行内人机对话；补充说明、回答、AI 提问都走这里 */
  addRunMessage(input: {
    runId: string;
    role: RunMessage["role"];
    kind: RunMessageKind;
    content: string;
    stage?: StageId | null;
    id?: string;
  }): RunMessage {
    const message: RunMessage = {
      id: input.id ?? randomUUID(),
      runId: input.runId,
      role: input.role,
      kind: input.kind,
      content: input.content.slice(0, 4000),
      stage: input.stage ?? null,
      createdAt: Date.now(),
    };
    this.db
      .prepare(`
        INSERT INTO run_message (id, run_id, role, kind, content, stage, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        message.id,
        message.runId,
        message.role,
        message.kind,
        message.content,
        message.stage,
        message.createdAt,
      );
    return message;
  }

  listRunMessages(runId: string, limit = 500): RunMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM run_message WHERE run_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?")
      .all(runId, limit) as unknown as RunMessageRow[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      role: row.role === "user" ? "user" : "ai",
      kind: (row.kind === "answer" || row.kind === "question" || row.kind === "decision" ? row.kind : "guidance") as RunMessageKind,
      content: row.content,
      stage: row.stage ? (row.stage as StageId) : null,
      createdAt: row.created_at,
    }));
  }

  /** 手动测试动作没有所属运行，固定挂到一个专用运行上以满足外键约束 */
  ensureManualRun(): string {
    const id = "manual-run";
    if (!this.getRunRow(id)) {
      const now = Date.now();
      this.db
        .prepare(`
          INSERT INTO workflow_run (
            id, project_name, status, current_stage, requirement, mode, created_at, updated_at, error
          ) VALUES (?, '手动测试', 'completed', 'DONE', '拦截器手动测试', 'mock', ?, ?, NULL)
        `)
        .run(id, now, now);
    }
    return id;
  }

  logToolExecution(input: {
    runId: string;
    toolId: string | null;
    command: string;
    output: string;
    success: boolean;
  }): void {
    this.db
      .prepare(`
        INSERT INTO tool_exec_log (id, run_id, tool_id, command, output, success, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        randomUUID(),
        input.runId,
        input.toolId,
        input.command.slice(0, 4000),
        input.output.slice(0, 20_000),
        input.success ? 1 : 0,
        Date.now(),
      );
  }

  /** Step 6：阶段动作日志持久化，供界面回溯 */
  logStageEvent(input: {
    runId: string;
    stage: string;
    attempt: number;
    role: string;
    level: string;
    message: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO stage_log (run_id, stage, attempt, role, level, message, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.runId,
        input.stage,
        input.attempt,
        input.role,
        input.level,
        input.message.slice(0, 4000),
        Date.now(),
      );
  }

  listStageLogs(runId: string, limit = 500): StageLogRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM stage_log WHERE run_id = ? ORDER BY id ASC LIMIT ?")
      .all(runId, limit) as unknown as StageLogRow[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      stage: row.stage as StageLogRecord["stage"],
      attempt: row.attempt,
      role: row.role ? (row.role as StageLogRecord["role"]) : null,
      level: row.level as StageLogRecord["level"],
      message: row.message,
      createdAt: row.created_at,
    }));
  }

  listToolExecutionLogs(limit = 50): ToolExecutionLog[] {
    const rows = this.db
      .prepare("SELECT * FROM tool_exec_log ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(limit) as unknown as ToolLogRow[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      toolId: row.tool_id,
      command: row.command,
      output: row.output ?? "",
      success: row.success === 1,
      createdAt: row.created_at,
    }));
  }

  getRun(id: string): WorkflowRunDetail | null {
    const row = this.getRunRow(id);
    if (!row) return null;
    const stageRows = this.db
      .prepare("SELECT * FROM stage_record WHERE run_id = ?")
      .all(id) as unknown as StageRow[];
    const order = new Map(STAGE_DEFINITIONS.map((definition, index) => [definition.id, index]));
    const stages = stageRows
      .map((stage) => this.toStage(stage))
      .sort((a, b) => (order.get(a.stage) ?? 0) - (order.get(b.stage) ?? 0));
    return { run: this.toRun(row), stages, messages: this.listRunMessages(id) };
  }

  close(): void {
    this.db.close();
  }

  private getEndpointRow(id: string): EndpointRow | undefined {
    return this.db.prepare("SELECT * FROM api_endpoint WHERE id = ?").get(id) as
      | EndpointRow
      | undefined;
  }

  private async getEndpointKey(id: string): Promise<string> {
    const row = this.getEndpointRow(id);
    if (!row || row.api_key_enc.length === 0) return "";
    try {
      return await this.cipher.decrypt(encryptedKeyBuffer(row.api_key_enc));
    } catch {
      return "";
    }
  }

  private getRunRow(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM workflow_run WHERE id = ?").get(id) as RunRow | undefined;
  }

  private toRun(row: RunRow): WorkflowRun {
    let review: RunReview | null = null;
    if (row.review_json) {
      try {
        const parsed = JSON.parse(row.review_json) as RunReview;
        if (parsed && Array.isArray(parsed.files)) {
          review = { ...parsed, kind: parsed.kind === "step" ? "step" : "files" };
        }
      } catch {
        review = null;
      }
    }
    return {
      id: row.id,
      projectName: row.project_name,
      requirement: row.requirement,
      attachments: parseRunAttachments(row.attachments_json),
      status: row.status,
      currentStage: row.current_stage,
      mode: row.mode === "real" ? "real" : "mock",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at > 0 ? row.archived_at : null,
      error: row.error,
      review,
      plan: parseRunPlan(row.plan_json),
      questions: parseRunQuestions(row.questions_json),
      writtenFiles: parseWrittenFiles(row.written_json),
    };
  }

  private toStage(row: StageRow): StageRecord {
    let output: unknown = null;
    if (row.output_json) {
      try {
        output = JSON.parse(row.output_json);
      } catch {
        output = null;
      }
    }
    return {
      id: row.id,
      runId: row.run_id,
      stage: row.stage,
      role: row.role ? (row.role as RoleId) : null,
      status: row.status,
      ok: row.ok === 1,
      escalated: row.escalated === 1,
      attempts: row.attempts,
      durationMs: row.duration_ms,
      output,
      error: row.error,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    };
  }

  private toEndpoint(row: EndpointRow): ApiEndpoint {
    const baseUrl = normalizeEndpointBaseUrl(row.base_url);
    return {
      id: row.id,
      provider: normalizeEndpointProtocol(row.provider, { baseUrl, model: row.model }),
      baseUrl,
      model: row.model,
      supportsReasoning: row.supports_reasoning === 1,
      enabled: row.enabled === 1,
      hasApiKey: row.api_key_enc.length > 0,
      keyFingerprint: row.key_fingerprint ?? "",
      quotaTokens: row.quota_tokens ?? 0,
      balanceConfig: row.balance_config ?? "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** 记录一次模型调用的 token 用量；endpointId 指向的端点已被删除时静默跳过 */
  recordLlmUsage(input: {
    endpointId: string;
    runId: string | null;
    stage: string;
    role: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimated: boolean;
  }): void {
    if (typeof input.endpointId !== "string" || !input.endpointId) return;
    if (!this.getEndpointRow(input.endpointId)) return;
    const clamp = (value: number) => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
    this.db
      .prepare(`
        INSERT INTO endpoint_usage (
          endpoint_id, run_id, stage, role, prompt_tokens, completion_tokens,
          total_tokens, estimated, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.endpointId,
        input.runId,
        input.stage,
        input.role,
        clamp(input.promptTokens),
        clamp(input.completionTokens),
        clamp(input.totalTokens),
        input.estimated ? 1 : 0,
        Date.now(),
      );
  }

  getQuotaState(): QuotaState {
    const endpoints = this.listEndpoints();
    const aggregates = this.db
      .prepare(`
        SELECT
          endpoint_id,
          SUM(total_tokens) AS used_tokens,
          COUNT(*) AS call_count,
          SUM(estimated) AS estimated_call_count,
          MAX(created_at) AS last_used_at
        FROM endpoint_usage
        GROUP BY endpoint_id
      `)
      .all() as unknown as UsageAggregateRow[];
    const usageByEndpoint = new Map(aggregates.map((row) => [row.endpoint_id, row]));

    const rolesByEndpoint = new Map<string, RoleId[]>();
    for (const binding of this.listRoleBindings()) {
      if (!binding.endpointId) continue;
      const list = rolesByEndpoint.get(binding.endpointId) ?? [];
      list.push(binding.role);
      rolesByEndpoint.set(binding.endpointId, list);
    }

    const items: EndpointQuota[] = endpoints.map((endpoint) => {
      const usage = usageByEndpoint.get(endpoint.id);
      const usedTokens = usage?.used_tokens ?? 0;
      const quotaTokens = endpoint.quotaTokens;
      return {
        endpointId: endpoint.id,
        model: endpoint.model,
        provider: endpoint.provider,
        baseUrl: endpoint.baseUrl,
        enabled: endpoint.enabled,
        quotaTokens,
        usedTokens,
        remainingTokens: quotaTokens > 0 ? Math.max(0, quotaTokens - usedTokens) : null,
        usedRatio: quotaTokens > 0 ? Math.min(1, usedTokens / quotaTokens) : null,
        callCount: usage?.call_count ?? 0,
        estimatedCallCount: usage?.estimated_call_count ?? 0,
        lastUsedAt: usage?.last_used_at ?? null,
        roles: rolesByEndpoint.get(endpoint.id) ?? [],
        balanceConfig: endpoint.balanceConfig,
      };
    });

    return {
      endpoints: items,
      totalQuotaTokens: items.reduce((sum, item) => sum + item.quotaTokens, 0),
      totalUsedTokens: items.reduce((sum, item) => sum + item.usedTokens, 0),
    };
  }

  setEndpointQuota(endpointId: string, quotaTokens: number): void {
    if (typeof endpointId !== "string" || !endpointId) throw new Error("端点 ID 无效");
    if (!this.getEndpointRow(endpointId)) throw new Error("端点不存在或已被删除");
    if (!Number.isFinite(quotaTokens) || quotaTokens < 0) throw new Error("额度必须是不小于 0 的数字");
    this.db
      .prepare("UPDATE api_endpoint SET quota_tokens = ?, updated_at = ? WHERE id = ?")
      .run(Math.round(quotaTokens), Date.now(), endpointId);
  }

  getEndpointBalanceConfig(endpointId: string): string {
    const row = this.getEndpointRow(endpointId);
    if (!row) throw new Error("端点不存在或已被删除");
    return row.balance_config ?? "";
  }

  setEndpointBalanceConfig(endpointId: string, config: string): void {
    if (typeof endpointId !== "string" || !endpointId) throw new Error("端点 ID 无效");
    if (!this.getEndpointRow(endpointId)) throw new Error("端点不存在或已被删除");
    if (typeof config !== "string") throw new Error("余额查询配置必须是文本");
    if (config.length > 20_000) throw new Error("余额查询配置不能超过 20000 字符");
    this.db
      .prepare("UPDATE api_endpoint SET balance_config = ?, updated_at = ? WHERE id = ?")
      .run(config.trim(), Date.now(), endpointId);
  }

  resetEndpointUsage(endpointId: string): void {
    if (typeof endpointId !== "string" || !endpointId) throw new Error("端点 ID 无效");
    if (!this.getEndpointRow(endpointId)) throw new Error("端点不存在或已被删除");
    this.db.prepare("DELETE FROM endpoint_usage WHERE endpoint_id = ?").run(endpointId);
  }

  // ———————————————— 工作区 ————————————————

  getWorkspacePath(): string {
    const row = this.db.prepare("SELECT value FROM app_setting WHERE key = 'workspace_path'").get() as
      | { value: string }
      | undefined;
    return row?.value?.trim() ?? "";
  }

  setWorkspacePath(path: string): void {
    this.db
      .prepare(`
        INSERT INTO app_setting (key, value, updated_at) VALUES ('workspace_path', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(path, Date.now());
  }

  // ———————————————— 每步确认 ————————————————

  /**
   * 每个 AI 阶段完成后是否暂停等待用户确认。
   * 默认开启：宁可多一次确认，也不让 AI 在没有审查机会的情况下自动把整条链路跑完。
   */
  getStepReviewEnabled(): boolean {
    const row = this.db.prepare("SELECT value FROM app_setting WHERE key = 'step_review'").get() as
      | { value: string }
      | undefined;
    return row?.value !== "0";
  }

  setStepReviewEnabled(enabled: boolean): boolean {
    this.db
      .prepare(`
        INSERT INTO app_setting (key, value, updated_at) VALUES ('step_review', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(enabled ? "1" : "0", Date.now());
    return enabled;
  }

  // ———————————————— AI 程度 ————————————————

  getAiLevel(): AiLevel {
    const row = this.db.prepare("SELECT value FROM app_setting WHERE key = 'ai_level'").get() as
      | { value: string }
      | undefined;
    return row && isAiLevel(row.value) ? row.value : DEFAULT_AI_LEVEL;
  }

  setAiLevel(level: AiLevel): AiLevel {
    if (!isAiLevel(level)) throw new Error("AI 程度无效");
    if (!AI_LEVEL_DEFINITION_MAP[level]) throw new Error("AI 程度无效");
    this.db
      .prepare(`
        INSERT INTO app_setting (key, value, updated_at) VALUES ('ai_level', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(level, Date.now());
    return level;
  }

  // ———————————————— 权限名单 ————————————————

  listPermissionRules(): PermissionRule[] {
    const rows = this.db
      .prepare("SELECT * FROM permission_rule ORDER BY builtin DESC, list ASC, created_at ASC, id ASC")
      .all() as unknown as PermissionRuleRow[];
    return rows.map((row) => ({
      id: row.id,
      list: row.list as PermissionList,
      kind: row.kind as PermissionKind,
      pattern: row.pattern,
      note: row.note,
      builtin: row.builtin === 1,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
    }));
  }

  /** 新增或更新一条权限规则；内置规则只允许改启用状态与备注 */
  savePermissionRule(input: PermissionRuleInput): PermissionRule {
    const existing = input.id
      ? (this.db.prepare("SELECT * FROM permission_rule WHERE id = ?").get(input.id) as
          | PermissionRuleRow
          | undefined)
      : undefined;
    if (input.id && !existing) throw new Error("要更新的规则不存在，可能已被删除");

    if (existing?.builtin === 1) {
      this.db
        .prepare("UPDATE permission_rule SET enabled = ?, note = ? WHERE id = ?")
        .run(input.enabled === undefined ? existing.enabled : input.enabled ? 1 : 0, input.note ?? existing.note, existing.id);
      const saved = this.db.prepare("SELECT * FROM permission_rule WHERE id = ?").get(existing.id) as unknown as PermissionRuleRow;
      return this.toPermissionRule(saved);
    }

    const id = existing?.id ?? randomUUID();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO permission_rule (id, list, kind, pattern, note, builtin, enabled, created_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          list = excluded.list,
          kind = excluded.kind,
          pattern = excluded.pattern,
          note = excluded.note,
          enabled = excluded.enabled
      `)
      .run(id, input.list, input.kind, input.pattern, input.note ?? "", input.enabled === false ? 0 : 1, existing?.created_at ?? now);

    const saved = this.db.prepare("SELECT * FROM permission_rule WHERE id = ?").get(id) as PermissionRuleRow | undefined;
    if (!saved) throw new Error("规则保存后读取失败");
    return this.toPermissionRule(saved);
  }

  deletePermissionRule(id: string): void {
    if (typeof id !== "string" || !id) throw new Error("规则 ID 无效");
    const row = this.db.prepare("SELECT builtin FROM permission_rule WHERE id = ?").get(id) as
      | { builtin: number }
      | undefined;
    if (!row) throw new Error("规则不存在或已被删除");
    if (row.builtin === 1) throw new Error("内置规则不可删除，只能停用");
    this.db.prepare("DELETE FROM permission_rule WHERE id = ?").run(id);
  }

  /** 恢复内置规则：删除全部自定义规则并重置内置规则的启用状态 */
  resetPermissionRules(): PermissionRule[] {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM permission_rule WHERE builtin = 0");
      this.db.exec("UPDATE permission_rule SET enabled = 1");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.listPermissionRules();
  }

  private toPermissionRule(row: PermissionRuleRow): PermissionRule {
    return {
      id: row.id,
      list: row.list as PermissionList,
      kind: row.kind as PermissionKind,
      pattern: row.pattern,
      note: row.note,
      builtin: row.builtin === 1,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
    };
  }
}

