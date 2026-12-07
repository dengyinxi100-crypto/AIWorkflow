import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  ActionBridge,
  ApiEndpointInput,
  AttachmentsBridge,
  CcSwitchBridge,
  FileBridge,
  LlmBridge,
  ManualBridge,
  ModelListInput,
  PermissionBridge,
  PermissionState,
  QuotaBridge,
  QuotaState,
  RoleBridge,
  SearchConfigInput,
  SettingsBridge,
  ShellBridge,
  WindowBridge,
  WindowState,
  WorkspaceBridge,
  WorkflowBridge,
} from "../shared/types";
import type { AiLevel } from "../shared/ai-level";
import type { PermissionRuleInput, PermissionTarget } from "../shared/permissions";
import type { RoleId } from "../shared/roles";
import type { WorkflowEvent, WorkflowStartInput } from "../shared/workflow";
import type { ApprovalRequest, LlmStreamDelta, LlmStreamTestInput } from "../shared/types";

// 沙箱预加载脚本只显式依赖 electron；类型导入会在编译时擦除。
const channels = {
  getState: "settings:get-state",
  saveEndpoint: "settings:save-endpoint",
  deleteEndpoint: "settings:delete-endpoint",
  testEndpoint: "settings:test-endpoint",
  listModels: "settings:list-models",
  saveSearchConfig: "settings:save-search-config",
  testSearch: "search:test",
  search: "search:run",
  fetchPage: "search:fetch-page",
  scanTools: "tools:scan",
  setToolAutoApprove: "tools:set-auto-approve",
  disableAllToolAutoApprove: "tools:disable-all-auto-approve",
  pickToolPath: "tools:pick-path",
  setToolPath: "tools:set-path",
  getRoleState: "roles:get-state",
  bindRole: "roles:bind",
  getRoleCustomizations: "roles:get-customizations",
  saveRoleCustomization: "roles:save-customization",
  getQuotaState: "quota:get-state",
  setQuota: "quota:set",
  resetQuotaUsage: "quota:reset-usage",
  checkBalance: "quota:check-balance",
  setBalanceConfig: "quota:set-balance-config",
  quotaEvent: "quota:event",
  startWorkflow: "workflow:start",
  hasActiveWorkflow: "workflow:has-active",
  listWorkflows: "workflow:list",
  getWorkflow: "workflow:get",
  cancelWorkflow: "workflow:cancel",
  pauseWorkflow: "workflow:pause",
  resumeWorkflow: "workflow:resume",
  sendWorkflowMessage: "workflow:message",
  confirmReview: "workflow:confirm-review",
  cancelReview: "workflow:cancel-review",
  rejectReview: "workflow:reject-review",
  getStepReview: "workflow:get-step-review",
  setStepReview: "workflow:set-step-review",
  archiveWorkflow: "workflow:archive",
  unarchiveWorkflow: "workflow:unarchive",
  deleteWorkflow: "workflow:delete",
  listWorkflowLogs: "workflow:logs",
  workflowEvent: "workflow:event",
  interceptOutput: "actions:intercept-output",
  executeCommand: "actions:execute-command",
  listApprovals: "actions:list-approvals",
  decideApproval: "actions:decide-approval",
  listToolLogs: "actions:list-logs",
  approvalEvent: "actions:approval",
  llmStreamTest: "llm:stream-test",
  llmDelta: "llm:delta",
  windowMinimize: "window:minimize",
  windowToggleMaximize: "window:toggle-maximize",
  windowClose: "window:close",
  windowGetState: "window:get-state",
  windowState: "window:state",
  shellGetInfo: "shell:get-info",
  manualGet: "manual:get",
  getPermissionState: "permissions:get-state",
  setAiLevel: "permissions:set-ai-level",
  savePermissionRule: "permissions:save-rule",
  deletePermissionRule: "permissions:delete-rule",
  resetPermissionRules: "permissions:reset-rules",
  evaluatePermission: "permissions:evaluate",
  permissionEvent: "permissions:event",
  ccswitchScan: "ccswitch:scan",
  ccswitchImport: "ccswitch:import",
  filesHome: "files:home",
  filesList: "files:list",
  filesRead: "files:read",
  filesOpen: "files:open",
  filesReveal: "files:reveal",
  filesPickDirectory: "files:pick-directory",
  workspaceGet: "workspace:get",
  workspaceSet: "workspace:set",
  workspacePick: "workspace:pick",
  workspaceReveal: "workspace:reveal",
} as const;

const settings: SettingsBridge = {
  getState: () => ipcRenderer.invoke(channels.getState),
  saveEndpoint: (input: ApiEndpointInput) => ipcRenderer.invoke(channels.saveEndpoint, input),
  deleteEndpoint: (id: string) => ipcRenderer.invoke(channels.deleteEndpoint, id),
  testEndpoint: (input: ApiEndpointInput) => ipcRenderer.invoke(channels.testEndpoint, input),
  listModels: (input: ModelListInput) => ipcRenderer.invoke(channels.listModels, input),
  saveSearchConfig: (input: SearchConfigInput) =>
    ipcRenderer.invoke(channels.saveSearchConfig, input),
  testSearch: () => ipcRenderer.invoke(channels.testSearch),
  search: (query: string) => ipcRenderer.invoke(channels.search, query),
  fetchPage: (url: string) => ipcRenderer.invoke(channels.fetchPage, url),
  scanTools: () => ipcRenderer.invoke(channels.scanTools),
  setToolAutoApprove: (id: string, autoApprove: boolean) =>
    ipcRenderer.invoke(channels.setToolAutoApprove, id, autoApprove),
  disableAllToolAutoApprove: () => ipcRenderer.invoke(channels.disableAllToolAutoApprove),
  pickToolPath: (id: string) => ipcRenderer.invoke(channels.pickToolPath, id),
  setToolPath: (id: string, path: string | null) =>
    ipcRenderer.invoke(channels.setToolPath, id, path),
};

const roles: RoleBridge = {
  getState: () => ipcRenderer.invoke(channels.getRoleState),
  bind: (role: RoleId, endpointId: string | null) =>
    ipcRenderer.invoke(channels.bindRole, role, endpointId),
  listCustomizations: () => ipcRenderer.invoke(channels.getRoleCustomizations),
  saveCustomization: (role: RoleId, input: { style: string; customPrompt: string }) =>
    ipcRenderer.invoke(channels.saveRoleCustomization, role, input),
};

const quota: QuotaBridge = {
  getState: () => ipcRenderer.invoke(channels.getQuotaState),
  setQuota: (endpointId: string, quotaTokens: number) =>
    ipcRenderer.invoke(channels.setQuota, endpointId, quotaTokens),
  resetUsage: (endpointId: string) => ipcRenderer.invoke(channels.resetQuotaUsage, endpointId),
  checkBalance: (endpointId: string) => ipcRenderer.invoke(channels.checkBalance, endpointId),
  setBalanceConfig: (endpointId: string, config: string) =>
    ipcRenderer.invoke(channels.setBalanceConfig, endpointId, config),
  onChange: (listener: (state: QuotaState) => void) => {
    const handler = (_event: unknown, payload: QuotaState) => listener(payload);
    ipcRenderer.on(channels.quotaEvent, handler);
    return () => ipcRenderer.removeListener(channels.quotaEvent, handler);
  },
};

const workflow: WorkflowBridge = {
  start: (input: WorkflowStartInput) => ipcRenderer.invoke(channels.startWorkflow, input),
  hasActive: () => ipcRenderer.invoke(channels.hasActiveWorkflow),
  list: (includeArchived = false) => ipcRenderer.invoke(channels.listWorkflows, includeArchived),
  get: (runId: string) => ipcRenderer.invoke(channels.getWorkflow, runId),
  cancel: (runId: string) => ipcRenderer.invoke(channels.cancelWorkflow, runId),
  pause: (runId: string) => ipcRenderer.invoke(channels.pauseWorkflow, runId),
  resume: (runId: string) => ipcRenderer.invoke(channels.resumeWorkflow, runId),
  sendMessage: (runId: string, text: string) =>
    ipcRenderer.invoke(channels.sendWorkflowMessage, runId, text),
  confirmReview: (runId: string, files: { path: string; content: string }[]) =>
    ipcRenderer.invoke(channels.confirmReview, runId, files),
  cancelReview: (runId: string) => ipcRenderer.invoke(channels.cancelReview, runId),
  rejectReview: (runId: string, feedback: string, mode?: "auto" | "current" | "restart") =>
    ipcRenderer.invoke(channels.rejectReview, runId, feedback, mode),
  getStepReview: () => ipcRenderer.invoke(channels.getStepReview),
  setStepReview: (enabled: boolean) => ipcRenderer.invoke(channels.setStepReview, enabled),
  archive: (runId: string) => ipcRenderer.invoke(channels.archiveWorkflow, runId),
  unarchive: (runId: string) => ipcRenderer.invoke(channels.unarchiveWorkflow, runId),
  remove: (runId: string) => ipcRenderer.invoke(channels.deleteWorkflow, runId),
  listLogs: (runId: string) => ipcRenderer.invoke(channels.listWorkflowLogs, runId),
  onEvent: (listener: (event: WorkflowEvent) => void) => {
    const handler = (_event: unknown, payload: WorkflowEvent) => listener(payload);
    ipcRenderer.on(channels.workflowEvent, handler);
    return () => ipcRenderer.removeListener(channels.workflowEvent, handler);
  },
};

const actions: ActionBridge = {
  intercept: (rawOutput: string, runId: string | null) =>
    ipcRenderer.invoke(channels.interceptOutput, rawOutput, runId),
  executeCommand: (toolId: string, command: string) =>
    ipcRenderer.invoke(channels.executeCommand, toolId, command),
  listApprovals: () => ipcRenderer.invoke(channels.listApprovals),
  decideApproval: (id: string, approved: boolean) =>
    ipcRenderer.invoke(channels.decideApproval, id, approved),
  listLogs: () => ipcRenderer.invoke(channels.listToolLogs),
  onApproval: (listener: (request: ApprovalRequest) => void) => {
    const handler = (_event: unknown, payload: ApprovalRequest) => listener(payload);
    ipcRenderer.on(channels.approvalEvent, handler);
    return () => ipcRenderer.removeListener(channels.approvalEvent, handler);
  },
};

const llm: LlmBridge = {
  streamTest: (input: LlmStreamTestInput) => ipcRenderer.invoke(channels.llmStreamTest, input),
  onDelta: (listener: (delta: LlmStreamDelta) => void) => {
    const handler = (_event: unknown, payload: LlmStreamDelta) => listener(payload);
    ipcRenderer.on(channels.llmDelta, handler);
    return () => ipcRenderer.removeListener(channels.llmDelta, handler);
  },
};

const windowControls: WindowBridge = {
  minimize: () => ipcRenderer.invoke(channels.windowMinimize),
  toggleMaximize: () => ipcRenderer.invoke(channels.windowToggleMaximize),
  close: () => ipcRenderer.invoke(channels.windowClose),
  getState: () => ipcRenderer.invoke(channels.windowGetState),
  onStateChange: (listener: (state: WindowState) => void) => {
    const handler = (_event: unknown, payload: WindowState) => listener(payload);
    ipcRenderer.on(channels.windowState, handler);
    return () => ipcRenderer.removeListener(channels.windowState, handler);
  },
};

const shell: ShellBridge = {
  getInfo: () => ipcRenderer.invoke(channels.shellGetInfo),
};

const manual: ManualBridge = {
  get: () => ipcRenderer.invoke(channels.manualGet),
};

const ccswitch: CcSwitchBridge = {
  scan: () => ipcRenderer.invoke(channels.ccswitchScan),
  import: (ids: string[]) => ipcRenderer.invoke(channels.ccswitchImport, ids),
};

const files: FileBridge = {
  home: () => ipcRenderer.invoke(channels.filesHome),
  list: (path: string) => ipcRenderer.invoke(channels.filesList, path),
  read: (path: string) => ipcRenderer.invoke(channels.filesRead, path),
  open: (path: string) => ipcRenderer.invoke(channels.filesOpen, path),
  reveal: (path: string) => ipcRenderer.invoke(channels.filesReveal, path),
  pickDirectory: (defaultPath?: string) => ipcRenderer.invoke(channels.filesPickDirectory, defaultPath),
};

const workspace: WorkspaceBridge = {
  get: () => ipcRenderer.invoke(channels.workspaceGet),
  set: (path: string | null) => ipcRenderer.invoke(channels.workspaceSet, path),
  pick: () => ipcRenderer.invoke(channels.workspacePick),
  reveal: () => ipcRenderer.invoke(channels.workspaceReveal),
};

// Electron 32 起 File.path 被移除：拖拽/粘贴的本地文件路径只能经 webUtils 读取。
// 剪贴板里合成的图片 File 没有磁盘路径，这里返回空字符串，由渲染层改走 dataUrl。
const attachments: AttachmentsBridge = {
  pathForFile: (file: unknown) => {
    try {
      return webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]);
    } catch {
      return "";
    }
  },
};

const permissions: PermissionBridge = {
  getState: () => ipcRenderer.invoke(channels.getPermissionState),
  setAiLevel: (level: AiLevel) => ipcRenderer.invoke(channels.setAiLevel, level),
  saveRule: (input: PermissionRuleInput) => ipcRenderer.invoke(channels.savePermissionRule, input),
  deleteRule: (id: string) => ipcRenderer.invoke(channels.deletePermissionRule, id),
  resetRules: () => ipcRenderer.invoke(channels.resetPermissionRules),
  evaluate: (target: PermissionTarget) => ipcRenderer.invoke(channels.evaluatePermission, target),
  onChange: (listener: (state: PermissionState) => void) => {
    const handler = (_event: unknown, payload: PermissionState) => listener(payload);
    ipcRenderer.on(channels.permissionEvent, handler);
    return () => ipcRenderer.removeListener(channels.permissionEvent, handler);
  },
};

contextBridge.exposeInMainWorld("aiWorkflow", {
  settings,
  roles,
  quota,
  workflow,
  actions,
  llm,
  window: windowControls,
  shell,
  manual,
  permissions,
  ccswitch,
  files,
  workspace,
  attachments,
});

