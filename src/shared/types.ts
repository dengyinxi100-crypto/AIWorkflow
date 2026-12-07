import type { ActionKind } from "./actions";
import type { AiLevel } from "./ai-level";
import type {
  PermissionDecision,
  PermissionRule,
  PermissionRuleInput,
  PermissionTarget,
} from "./permissions";
import type { RoleBindingState, RoleCustomization, RoleId } from "./roles";
import type {
  StageLogRecord,
  WorkflowEvent,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStartInput,
} from "./workflow";

export const API_PROVIDERS = ["openai", "anthropic", "gemini", "deepseek", "custom"] as const;
export type ApiProvider = (typeof API_PROVIDERS)[number];

export const SEARCH_PROVIDERS = ["tavily", "serper", "bing", "puppeteer"] as const;
export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];

export interface ApiEndpoint {
  id: string;
  provider: ApiProvider;
  baseUrl: string;
  model: string;
  supportsReasoning: boolean;
  enabled: boolean;
  hasApiKey: boolean;
  /** 密钥指纹（仅用于确认密钥归属，不暴露明文）；未保存密钥时为空字符串 */
  keyFingerprint: string;
  /** 额度上限（token），0 表示未设置上限 */
  quotaTokens: number;
  /** CC Switch 格式的自定义余额查询配置；空字符串表示用内置检测 */
  balanceConfig: string;
  createdAt: number;
  updatedAt: number;
}

export interface ApiEndpointInput {
  id?: string;
  provider: ApiProvider;
  baseUrl: string;
  apiKey?: string;
  model: string;
  supportsReasoning: boolean;
  enabled: boolean;
  /** 额度上限（token），0 表示未设置上限 */
  quotaTokens?: number;
}

export interface SearchConfig {
  provider: SearchProvider;
  maxResults: number;
  enabled: boolean;
  hasApiKey: boolean;
  updatedAt: number | null;
}

export interface SearchConfigInput {
  provider: SearchProvider;
  apiKey?: string;
  maxResults: number;
  enabled: boolean;
}

export interface SearchCredentials {
  provider: SearchProvider;
  apiKey: string;
  maxResults: number;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchRunResult {
  ok: boolean;
  provider: SearchProvider;
  mode: "api" | "crawler";
  query: string;
  results: SearchResult[];
  error?: string;
  latencyMs: number;
}

export interface PageFetchResult {
  ok: boolean;
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  error?: string;
  latencyMs: number;
}

export type LocalToolType = "cli" | "gui" | "api";

export interface LocalTool {
  id: string;
  name: string;
  /** 实际使用的路径：手动绑定时优先使用 manualPath，否则使用扫描路径 */
  path: string;
  type: LocalToolType;
  autoApprove: boolean;
  category: string;
  detected: boolean;
  /** 是否由用户手动绑定（优先级高于自动扫描） */
  manual?: boolean;
  /** 当前 path 是否仍指向存在的文件；手动绑定的文件被移动后可提示重新选择 */
  exists?: boolean;
}

export interface ToolScanResult {
  tools: LocalTool[];
  scannedAt: number;
  durationMs: number;
}

export interface StorageStatus {
  databasePath: string;
  encryptionAvailable: boolean;
}

export interface SettingsState {
  endpoints: ApiEndpoint[];
  searchConfig: SearchConfig;
  tools: LocalTool[];
  storage: StorageStatus;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

/** 拉取供应商现有模型列表的入参；endpointId 用于在未重新填写密钥时复用已保存密钥 */
export interface ModelListInput {
  provider: ApiProvider;
  baseUrl: string;
  apiKey?: string;
  endpointId?: string;
}

export interface RemoteModel {
  id: string;
  label: string;
  reasoning: boolean;
  ownedBy: string;
}

export interface ModelListResult {
  ok: boolean;
  source: "remote" | "catalog";
  models: RemoteModel[];
  message: string;
  latencyMs: number;
}

export interface SettingsBridge {
  getState(): Promise<SettingsState>;
  saveEndpoint(input: ApiEndpointInput): Promise<SettingsState>;
  deleteEndpoint(id: string): Promise<SettingsState>;
  testEndpoint(input: ApiEndpointInput): Promise<ConnectionTestResult>;
  listModels(input: ModelListInput): Promise<ModelListResult>;
  saveSearchConfig(input: SearchConfigInput): Promise<SettingsState>;
  testSearch(): Promise<SearchRunResult>;
  search(query: string): Promise<SearchRunResult>;
  fetchPage(url: string): Promise<PageFetchResult>;
  scanTools(): Promise<ToolScanResult>;
  setToolAutoApprove(id: string, autoApprove: boolean): Promise<SettingsState>;
  /** 关闭所有工具的自动执行，一键回到「每次调用都需确认」的安全默认 */
  disableAllToolAutoApprove(): Promise<SettingsState>;
  /** 打开系统文件选择框，为未检测到的工具手动指定可执行文件 */
  pickToolPath(id: string): Promise<ToolPathPickResult>;
  /** 保存手动绑定的路径；传 null 清除绑定，重新交给自动扫描 */
  setToolPath(id: string, path: string | null): Promise<SettingsState>;
}

export interface ToolPathPickResult {
  canceled: boolean;
  path: string | null;
}

/** 单个端点的额度与累计用量 */
export interface EndpointQuota {
  endpointId: string;
  model: string;
  provider: ApiProvider;
  baseUrl: string;
  enabled: boolean;
  /** 额度上限（token），0 表示未设置 */
  quotaTokens: number;
  /** 累计已用（token） */
  usedTokens: number;
  /** 剩余额度；未设置上限时为 null */
  remainingTokens: number | null;
  /** 已用占比 0~1；未设置上限时为 null */
  usedRatio: number | null;
  /** 调用次数 */
  callCount: number;
  /** 其中按字符估算的次数（供应商未返回 usage） */
  estimatedCallCount: number;
  lastUsedAt: number | null;
  /** 绑定到该端点的角色 */
  roles: RoleId[];
  /** 该端点保存的自定义余额查询配置（CC Switch 格式） */
  balanceConfig: string;
}

export interface QuotaState {
  endpoints: EndpointQuota[];
  totalQuotaTokens: number;
  totalUsedTokens: number;
}

/** 供应商官方余额接口返回的一项钱包/币种 */
export interface BalanceEntry {
  planName: string;
  remaining: number | null;
  total: number | null;
  used: number | null;
  unit: string;
}

/** 按 CC Switch 的余额检测方法查询官方账户余额 */
export interface ProviderBalance {
  supported: boolean;
  success: boolean;
  entries: BalanceEntry[];
  error: string | null;
  fetchedAt: number;
  /** 是否使用用户手写的 CC Switch 配置查询 */
  custom?: boolean;
  /** 自定义 extractor 返回的 isValid；缺省视为 true */
  valid?: boolean;
}

export interface QuotaBridge {
  getState(): Promise<QuotaState>;
  setQuota(endpointId: string, quotaTokens: number): Promise<QuotaState>;
  resetUsage(endpointId: string): Promise<QuotaState>;
  /** 调供应商官方余额接口；不支持的供应商返回 supported=false */
  checkBalance(endpointId: string): Promise<ProviderBalance>;
  /** 保存/清除 CC Switch 格式的自定义余额查询配置 */
  setBalanceConfig(endpointId: string, config: string): Promise<QuotaState>;
  onChange(listener: (state: QuotaState) => void): () => void;
}

export interface RoleBridge {
  getState(): Promise<RoleBindingState>;
  bind(role: RoleId, endpointId: string | null): Promise<RoleBindingState>;
  listCustomizations(): Promise<RoleCustomization[]>;
  saveCustomization(
    role: RoleId,
    input: { style: string; customPrompt: string },
  ): Promise<RoleCustomization[]>;
}

/** 待用户确认的动作请求（本地命令 / 搜索 / 抓取） */
export interface ApprovalRequest {
  id: string;
  kind: ActionKind;
  title: string;
  detail: string;
  toolId: string | null;
  toolName: string | null;
  runId: string | null;
  createdAt: number;
  /** 风险提示，例如可执行文件来源 */
  risk: string | null;
}

export interface InterceptResult {
  ok: boolean;
  kind: ActionKind;
  status: "executed" | "denied" | "blocked" | "failed";
  message: string;
  /** 命令输出或搜索结果摘要 */
  output: string;
  results: SearchResult[];
  durationMs: number;
  approvalId: string | null;
  /** write_file / edit_file 写盘后的文件内容；用于把文件挂到阶段产出上 */
  file?: { path: string; content: string };
}

export interface ToolExecutionLog {
  id: string;
  runId: string;
  toolId: string | null;
  command: string;
  output: string;
  success: boolean;
  createdAt: number;
}

export interface LlmStreamTestInput {
  endpointId: string;
  prompt: string;
  systemPrompt?: string;
}

export interface LlmStreamTestResult {
  ok: boolean;
  text: string;
  reasoning: string;
  latencyMs: number;
  error?: string;
}

export interface LlmStreamDelta {
  requestId: string;
  text: string;
  reasoning: string;
}

export interface ActionBridge {
  intercept(rawOutput: string, runId: string | null): Promise<InterceptResult[]>;
  executeCommand(toolId: string, command: string): Promise<InterceptResult>;
  listApprovals(): Promise<ApprovalRequest[]>;
  decideApproval(id: string, approved: boolean): Promise<boolean>;
  listLogs(): Promise<ToolExecutionLog[]>;
  onApproval(listener: (request: ApprovalRequest) => void): () => void;
}

export interface LlmBridge {
  streamTest(input: LlmStreamTestInput): Promise<LlmStreamTestResult>;
  onDelta(listener: (delta: LlmStreamDelta) => void): () => void;
}

export interface WorkflowBridge {
  start(input: WorkflowStartInput): Promise<WorkflowRunDetail>;
  /** 是否有未结束的运行；执行期间锁定角色绑定 */
  hasActive(): Promise<boolean>;
  /** includeArchived 为 true 时连同已归档运行一起返回 */
  list(includeArchived?: boolean): Promise<WorkflowRun[]>;
  get(runId: string): Promise<WorkflowRunDetail>;
  cancel(runId: string): Promise<WorkflowRunDetail>;
  /** 暂停：中断在途调用并保留已完成阶段 */
  pause(runId: string): Promise<WorkflowRunDetail>;
  resume(runId: string): Promise<WorkflowRunDetail>;
  /** 补充说明 / 回答 AI 的提问；运行中调用会先暂停再继续 */
  sendMessage(runId: string, text: string): Promise<WorkflowRunDetail>;
  /** 确认工作区文件变更；files 是用户可能修改过的最终内容 */
  confirmReview(runId: string, files: { path: string; content: string }[]): Promise<WorkflowRunDetail>;
  /** 取消当前等待确认的文件变更并终止运行 */
  cancelReview(runId: string): Promise<WorkflowRunDetail>;
  /** 退回修改：mode=auto 由管理模型判断重做起点；current=只重做本步；restart=全部打回 */
  rejectReview(runId: string, feedback: string, mode?: "auto" | "current" | "restart"): Promise<WorkflowRunDetail>;
  /** 每步确认：AI 阶段完成后是否暂停等用户放行 */
  getStepReview(): Promise<boolean>;
  setStepReview(enabled: boolean): Promise<boolean>;
  /** 归档/恢复：只隐藏，不删除任何阶段、日志或对话 */
  archive(runId: string): Promise<WorkflowRun>;
  unarchive(runId: string): Promise<WorkflowRun>;
  /** 永久删除运行及其阶段、日志、对话 */
  remove(runId: string): Promise<void>;
  listLogs(runId: string): Promise<StageLogRecord[]>;
  onEvent(listener: (event: WorkflowEvent) => void): () => void;
}

/** 自绘标题栏需要的窗口状态 */
export interface WindowState {
  maximized: boolean;
}

/** 无边框窗口的标题栏控制 */
export interface WindowBridge {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<boolean>;
  close(): Promise<void>;
  getState(): Promise<WindowState>;
  onStateChange(listener: (state: WindowState) => void): () => void;
}

/** 驱动壳信息：驱动只负责加载外部应用目录，业务更新不需要重新封装 */
export interface ShellInfo {
  shellVersion: string;
  electronVersion: string;
  appDir: string;
  appVersion: string | null;
  appName: string | null;
}

export interface ShellBridge {
  getInfo(): Promise<ShellInfo>;
}

/** AI 程度与权限名单的完整状态 */
export interface PermissionState {
  aiLevel: AiLevel;
  rules: PermissionRule[];
  /** 内置危险指令黑名单，只读展示 */
  dangerous: { reason: string; source: string }[];
}

export interface PermissionBridge {
  getState(): Promise<PermissionState>;
  setAiLevel(level: AiLevel): Promise<PermissionState>;
  saveRule(input: PermissionRuleInput): Promise<PermissionState>;
  deleteRule(id: string): Promise<PermissionState>;
  resetRules(): Promise<PermissionState>;
  /** 试算：不执行动作，只返回判定结果与命中的规则 */
  evaluate(target: PermissionTarget): Promise<PermissionDecision>;
  onChange(listener: (state: PermissionState) => void): () => void;
}

/** 应用内说明书：内容来自 app 目录，随应用更新，不需要重新封装驱动壳 */
export interface ManualSource {
  found: boolean;
  /** 实际读取到的文件路径；未找到时为 null */
  path: string | null;
  markdown: string;
  message: string;
}

export interface ManualBridge {
  get(): Promise<ManualSource>;
}

/** CC Switch 中一个可导入的供应商（不包含密钥明文） */
export interface CcSwitchCandidate {
  /** `${appType}:${providerId}` */
  id: string;
  appType: string;
  providerId: string;
  name: string;
  baseUrl: string;
  model: string;
  /** 模型是从地址推断出来的，导入后建议核对 */
  modelInferred: boolean;
  hasApiKey: boolean;
  protocol: ApiProvider;
  websiteUrl: string | null;
  notes: string | null;
  /** 本应用已有相同 baseUrl + model 的端点 */
  duplicate: boolean;
}

export interface CcSwitchScanResult {
  found: boolean;
  path: string;
  message: string;
  candidates: CcSwitchCandidate[];
}

export interface CcSwitchSkipped {
  name: string;
  reason: string;
}

export interface CcSwitchImportResult {
  imported: string[];
  skipped: CcSwitchSkipped[];
  endpoints: ApiEndpoint[];
}

export interface CcSwitchBridge {
  /** 只读扫描 ~/.cc-switch/cc-switch.db，不返回密钥明文 */
  scan(): Promise<CcSwitchScanResult>;
  /** 按候选 ID 导入；主进程直接从 CC Switch 数据库读取密钥并写入本应用加密库 */
  import(ids: string[]): Promise<CcSwitchImportResult>;
}

/** 本地文件浏览器：根目录快捷入口 */
export interface FileRoot {
  label: string;
  path: string;
}

export interface FileEntry {
  name: string;
  path: string;
  kind: "directory" | "file" | "other";
  size: number;
  modifiedAt: number;
  extension: string;
}

export interface FileListing {
  path: string;
  parent: string | null;
  entries: FileEntry[];
  roots: FileRoot[];
}

export interface FilePreview {
  path: string;
  name: string;
  kind: "text" | "image" | "binary" | "too-large" | "error";
  size: number;
  /** 文本预览内容 */
  text?: string;
  /** 图片 data URL */
  dataUrl?: string;
  mime?: string;
  truncated?: boolean;
  message?: string;
}

export interface FileBridge {
  /** 当前用户目录与常用目录/盘符 */
  home(): Promise<{ home: string; roots: FileRoot[] }>;
  /** 列出目录；路径必须是绝对路径 */
  list(path: string): Promise<FileListing>;
  /** 读取文本或图片预览，超大/二进制文件只返回元信息 */
  read(path: string): Promise<FilePreview>;
  /** 用系统默认程序打开 */
  open(path: string): Promise<{ ok: boolean; message: string }>;
  /** 在资源管理器中定位 */
  reveal(path: string): Promise<{ ok: boolean; message: string }>;
  /** 选择文件夹（系统对话框） */
  pickDirectory(defaultPath?: string): Promise<string | null>;
}

/** AI 工作流的当前工作区 */
export interface WorkspaceInfo {
  path: string;
  exists: boolean;
  writable: boolean;
}

export interface WorkspaceBridge {
  get(): Promise<WorkspaceInfo>;
  /** 设置工作区；传 null 清除 */
  set(path: string | null): Promise<WorkspaceInfo>;
  /** 系统对话框选择并保存 */
  pick(): Promise<WorkspaceInfo | null>;
  /** 在资源管理器中打开工作区 */
  reveal(): Promise<{ ok: boolean; message: string }>;
}

/** 首页附件：Electron 32 起 File.path 被移除，必须经 preload 的 webUtils 取本地路径 */
export interface AttachmentsBridge {
  /** 拖入/粘贴的本地文件返回绝对路径；剪贴板图片或合成 File 返回空字符串 */
  pathForFile(file: unknown): string;
}


