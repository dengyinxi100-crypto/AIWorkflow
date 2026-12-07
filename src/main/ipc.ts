import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { dialog, ipcMain, shell, BrowserWindow, type OpenDialogOptions } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";
import { TOOL_TEMPLATES } from "../shared/tool-templates";
import type { LlmStreamDelta, ManualSource, PermissionState, QuotaState, SettingsState } from "../shared/types";
import {
  validateAiLevel,
  validateApiEndpointInput,
  validateCommandInput,
  validateEndpointIdOrNull,
  validateLlmStreamTestInput,
  validateModelListInput,
  validatePermissionRuleInput,
  validatePermissionTarget,
  validatePublicHttpUrl,
  validateQuotaTokens,
  validateRoleId,
  validateRunIdOrNull,
  validateSearchConfigInput,
  validateSearchQuery,
  validateWorkflowMessage,
} from "../shared/validation";
import { validateRunStartInput } from "../shared/attachment-validation";
import { listDangerousPatterns } from "../shared/dangerous-patterns";
import type { ActionInterceptor } from "./action-interceptor";
import type { ApprovalHub } from "./approval-hub";
import { importCcSwitch, scanCcSwitch } from "./cc-switch";
import { checkProviderBalance } from "./balance";
import { testApiConnection } from "./connection-tester";
import { fileRoots, listLocalDirectory, readLocalFile, resolveLocalPath } from "./files";
import { workspaceInfo, workspaceWritable } from "./workspace-files";
import type { AppDatabase } from "./database";
import { streamChat } from "./llm-client";
import { listProviderModels } from "./model-listing";
import type { SecretCipher } from "./secret-cipher";
import { appRootFromMainDir, MANUAL_FILE_NAME, readManualFile } from "./manual";
import { scanLocalTools, normalizeToolPath } from "./local-tool-scanner";
import { fetchPageText, runSearch } from "./search-service";
import type { WorkflowEngine } from "./workflow-engine";

const SEARCH_TEST_QUERY = "AI 自动化工作流 竞品分析";

/** 说明书：按主进程自身位置定位 app 目录，因此随 app 更新而不需要重封装 exe */
export function registerManualIpc(): void {
  ipcMain.handle(IPC_CHANNELS.manualGet, async (): Promise<ManualSource> => {
    const appRoot = appRootFromMainDir(__dirname);
    const file = await readManualFile(appRoot);
    if (!file) {
      return {
        found: false,
        path: null,
        markdown: "",
        message: `未在应用目录中找到 ${MANUAL_FILE_NAME}，请确认 app 目录完整`,
      };
    }
    return { found: true, path: file.path, markdown: file.markdown, message: "" };
  });
}

export function registerSettingsIpc(database: AppDatabase, cipher: SecretCipher): void {
  const getState = async (): Promise<SettingsState> => ({
    endpoints: database.listEndpoints(),
    searchConfig: database.getSearchConfig(),
    tools: database.listTools(),
    storage: {
      databasePath: database.databasePath,
      encryptionAvailable: await cipher.isEncryptionAvailable(),
    },
  });

  ipcMain.handle(IPC_CHANNELS.getState, () => getState());

  ipcMain.handle(IPC_CHANNELS.saveEndpoint, async (_event, rawInput: unknown) => {
    const input = validateApiEndpointInput(rawInput);
    await database.saveEndpoint(input);
    return getState();
  });

  ipcMain.handle(IPC_CHANNELS.deleteEndpoint, (_event, id: unknown) => {
    if (typeof id !== "string") throw new Error("端点 ID 无效");
    database.deleteEndpoint(id);
    return getState();
  });

  ipcMain.handle(IPC_CHANNELS.testEndpoint, (_event, rawInput: unknown) => {
    const input = validateApiEndpointInput(rawInput);
    return testApiConnection(input, database);
  });

  ipcMain.handle(IPC_CHANNELS.listModels, async (_event, rawInput: unknown) => {
    const input = validateModelListInput(rawInput);
    // 优先使用本次填写的密钥；留空时复用已保存端点的密钥
    let apiKey = "";
    try {
      apiKey = await database.resolveEndpointApiKey({
        id: input.endpointId,
        provider: input.provider,
        baseUrl: input.baseUrl,
        model: "-",
        supportsReasoning: false,
        enabled: true,
        ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
      });
    } catch {
      // 端点可能已被删除，此时按无密钥继续，由供应商返回 401 提示
      apiKey = input.apiKey ?? "";
    }
    return listProviderModels({ provider: input.provider, baseUrl: input.baseUrl, apiKey });
  });

  ipcMain.handle(IPC_CHANNELS.saveSearchConfig, async (_event, rawInput: unknown) => {
    const input = validateSearchConfigInput(rawInput);
    await database.saveSearchConfig(input);
    return getState();
  });

  ipcMain.handle(IPC_CHANNELS.testSearch, async () => {
    const credentials = await database.getSearchCredentials();
    if (!credentials) return { ok: false, provider: "tavily", mode: "api", query: SEARCH_TEST_QUERY, results: [], error: "请先保存搜索配置", latencyMs: 0 } as const;
    return runSearch(SEARCH_TEST_QUERY, credentials);
  });

  ipcMain.handle(IPC_CHANNELS.search, async (_event, rawQuery: unknown) => {
    const query = validateSearchQuery(rawQuery);
    const credentials = await database.getSearchCredentials();
    if (!credentials) throw new Error("请先在「联网搜索」中保存配置");
    return runSearch(query, credentials);
  });

  ipcMain.handle(IPC_CHANNELS.fetchPage, (_event, rawUrl: unknown) => fetchPageText(validatePublicHttpUrl(rawUrl)));

  ipcMain.handle(IPC_CHANNELS.scanTools, async () => {
    const startedAt = Date.now();
    const found = await scanLocalTools();
    return { tools: database.replaceTools(found), scannedAt: Date.now(), durationMs: Date.now() - startedAt };
  });

  ipcMain.handle(IPC_CHANNELS.setToolAutoApprove, async (_event, id: unknown, autoApprove: unknown) => {
    if (typeof autoApprove !== "boolean") throw new Error("自动批准参数无效");
    if (typeof id !== "string") throw new Error("工具 ID 无效");
    database.setToolAutoApprove(id, autoApprove);
    return getState();
  });

  const requireToolId = (raw: unknown): string => {
    if (typeof raw !== "string") throw new Error("工具 ID 无效");
    const template = TOOL_TEMPLATES.find((item) => item.id === raw);
    if (!template) throw new Error("未知的本地工具");
    return template.id;
  };

  ipcMain.handle(IPC_CHANNELS.disableAllToolAutoApprove, () => {
    database.disableAllToolAutoApprove();
    return getState();
  });

  // 只负责弹出文件选择框并返回路径；保存由 tools:set-path 完成，便于界面先展示再确认
  ipcMain.handle(IPC_CHANNELS.pickToolPath, async (_event, rawId: unknown) => {
    const id = requireToolId(rawId);
    const template = TOOL_TEMPLATES.find((item) => item.id === id)!;
    const current = database.listTools().find((tool) => tool.id === id);
    const options: OpenDialogOptions = {
      title: `为「${template.name}」选择可执行文件`,
      ...(current?.path ? { defaultPath: dirname(current.path) } : {}),
      properties: ["openFile"],
      filters: [
        { name: "可执行文件", extensions: ["exe", "cmd", "bat", "com", "py", "jar"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    };
    const parent = BrowserWindow.getFocusedWindow();
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    const picked = result.filePaths[0];
    if (result.canceled || !picked) return { canceled: true, path: null } as const;
    return { canceled: false, path: picked } as const;
  });

  ipcMain.handle(IPC_CHANNELS.setToolPath, (_event, rawId: unknown, rawPath: unknown) => {
    const id = requireToolId(rawId);
    if (rawPath === null || rawPath === undefined || rawPath === "") {
      database.setToolManualPath(id, null);
      return getState();
    }
    database.setToolManualPath(id, normalizeToolPath(rawPath));
    return getState();
  });
}

export function registerRoleIpc(database: AppDatabase): void {
  /** 运行执行中（含暂停/等回答/等确认）不允许改角色，避免同一运行里换模型 */
  const assertRolesEditable = (): void => {
    const active = new Set(["running", "paused", "awaiting_review", "awaiting_input"]);
    if (database.listRuns().some((run) => active.has(run.status))) {
      throw new Error("运行执行中，暂时不能更改角色绑定；等运行结束或取消后再改");
    }
  };

  ipcMain.handle(IPC_CHANNELS.getRoleState, () => database.getRoleBindingState());

  ipcMain.handle(IPC_CHANNELS.bindRole, async (_event, rawRole: unknown, rawEndpointId: unknown) => {
    assertRolesEditable();
    const role = validateRoleId(rawRole);
    const endpointId = validateEndpointIdOrNull(rawEndpointId);
    database.setRoleBinding(role, endpointId);
    return database.getRoleBindingState();
  });

  ipcMain.handle(IPC_CHANNELS.getRoleCustomizations, () => database.listRoleCustomizations());

  ipcMain.handle(
    IPC_CHANNELS.saveRoleCustomization,
    (_event, rawRole: unknown, rawInput: unknown) => {
      assertRolesEditable();
      const role = validateRoleId(rawRole);
      if (!rawInput || typeof rawInput !== "object") throw new Error("个性化参数格式无效");
      const input = rawInput as { style?: unknown; customPrompt?: unknown };
      if (typeof input.style !== "string" || typeof input.customPrompt !== "string") {
        throw new Error("提示词和风格必须是文本");
      }
      database.saveRoleCustomization(role, input.style, input.customPrompt);
      return database.listRoleCustomizations();
    },
  );
}

/** 额度台账：查询、设置上限、清零已用量；变更后广播给所有窗口 */
export function registerQuotaIpc(
  database: AppDatabase,
  broadcast: (state: QuotaState) => void,
): void {
  const requireEndpointId = (value: unknown): string => {
    if (typeof value !== "string" || !value) throw new Error("端点 ID 无效");
    return value;
  };

  ipcMain.handle(IPC_CHANNELS.getQuotaState, () => database.getQuotaState());

  ipcMain.handle(IPC_CHANNELS.setQuota, (_event, rawEndpointId: unknown, rawQuota: unknown) => {
    database.setEndpointQuota(requireEndpointId(rawEndpointId), validateQuotaTokens(rawQuota));
    const state = database.getQuotaState();
    broadcast(state);
    return state;
  });

  ipcMain.handle(IPC_CHANNELS.resetQuotaUsage, (_event, rawEndpointId: unknown) => {
    database.resetEndpointUsage(requireEndpointId(rawEndpointId));
    const state = database.getQuotaState();
    broadcast(state);
    return state;
  });

  ipcMain.handle(IPC_CHANNELS.checkBalance, async (_event, rawEndpointId: unknown) => {
    const endpointId = requireEndpointId(rawEndpointId);
    const endpoint = await database.resolveEndpointForLlm(endpointId);
    const customConfig = database.getEndpointBalanceConfig(endpointId);
    return checkProviderBalance(endpoint.baseUrl, endpoint.apiKey, fetch, customConfig, endpoint.model);
  });

  ipcMain.handle(IPC_CHANNELS.setBalanceConfig, (_event, rawEndpointId: unknown, rawConfig: unknown) => {
    if (typeof rawConfig !== "string") throw new Error("余额查询配置必须是文本");
    database.setEndpointBalanceConfig(requireEndpointId(rawEndpointId), rawConfig);
    const state = database.getQuotaState();
    broadcast(state);
    return state;
  });
}

/** AI 程度与权限名单：变更后广播给所有窗口 */
export function registerPermissionIpc(
  database: AppDatabase,
  interceptor: ActionInterceptor,
  broadcast: (state: PermissionState) => void,
): void {
  const getState = (): PermissionState => ({
    aiLevel: database.getAiLevel(),
    rules: database.listPermissionRules(),
    dangerous: listDangerousPatterns(),
  });

  ipcMain.handle(IPC_CHANNELS.getPermissionState, () => getState());

  ipcMain.handle(IPC_CHANNELS.setAiLevel, (_event, rawLevel: unknown) => {
    database.setAiLevel(validateAiLevel(rawLevel));
    const state = getState();
    broadcast(state);
    return state;
  });

  ipcMain.handle(IPC_CHANNELS.savePermissionRule, (_event, rawInput: unknown) => {
    database.savePermissionRule(validatePermissionRuleInput(rawInput));
    const state = getState();
    broadcast(state);
    return state;
  });

  ipcMain.handle(IPC_CHANNELS.deletePermissionRule, (_event, rawId: unknown) => {
    if (typeof rawId !== "string" || !rawId) throw new Error("规则 ID 无效");
    database.deletePermissionRule(rawId);
    const state = getState();
    broadcast(state);
    return state;
  });

  ipcMain.handle(IPC_CHANNELS.resetPermissionRules, () => {
    database.resetPermissionRules();
    const state = getState();
    broadcast(state);
    return state;
  });

  ipcMain.handle(IPC_CHANNELS.evaluatePermission, (_event, rawTarget: unknown) =>
    interceptor.evaluate(validatePermissionTarget(rawTarget)),
  );
}

export function registerWorkflowIpc(engine: WorkflowEngine): void {
  ipcMain.handle(IPC_CHANNELS.hasActiveWorkflow, () => engine.hasActiveRuns());

  ipcMain.handle(IPC_CHANNELS.startWorkflow, (_event, rawInput: unknown) =>
    engine.start(validateRunStartInput(rawInput)),
  );

  ipcMain.handle(IPC_CHANNELS.listWorkflows, (_event, includeArchived: unknown) =>
    engine.listRuns(includeArchived === true),
  );

  ipcMain.handle(IPC_CHANNELS.getWorkflow, (_event, runId: unknown) => engine.getRun(runId));

  ipcMain.handle(IPC_CHANNELS.cancelWorkflow, (_event, runId: unknown) => engine.cancel(runId));

  ipcMain.handle(IPC_CHANNELS.pauseWorkflow, (_event, runId: unknown) => engine.pause(runId));

  ipcMain.handle(IPC_CHANNELS.resumeWorkflow, (_event, runId: unknown) => engine.resume(runId));

  ipcMain.handle(IPC_CHANNELS.sendWorkflowMessage, (_event, runId: unknown, text: unknown) =>
    engine.sendMessage(runId, validateWorkflowMessage(text)),
  );

  ipcMain.handle(IPC_CHANNELS.confirmReview, (_event, runId: unknown, files: unknown) => {
    if (typeof runId !== "string" || !runId) throw new Error("运行 ID 无效");
    if (!Array.isArray(files)) throw new Error("文件列表无效");
    return engine.confirmReview(runId, files);
  });

  ipcMain.handle(IPC_CHANNELS.cancelReview, (_event, runId: unknown) => {
    if (typeof runId !== "string" || !runId) throw new Error("运行 ID 无效");
    return engine.cancelReview(runId);
  });

  ipcMain.handle(IPC_CHANNELS.rejectReview, (_event, runId: unknown, feedback: unknown, mode: unknown) => {
    const reviseMode = mode === "current" || mode === "restart" ? mode : "auto";
    return engine.rejectReview(runId, validateWorkflowMessage(feedback), reviseMode);
  });

  ipcMain.handle(IPC_CHANNELS.getStepReview, () => engine.getStepReview());

  ipcMain.handle(IPC_CHANNELS.setStepReview, (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("每步确认参数无效");
    return engine.setStepReview(enabled);
  });

  ipcMain.handle(IPC_CHANNELS.archiveWorkflow, (_event, runId: unknown) =>
    engine.setArchived(runId, true),
  );

  ipcMain.handle(IPC_CHANNELS.unarchiveWorkflow, (_event, runId: unknown) =>
    engine.setArchived(runId, false),
  );

  ipcMain.handle(IPC_CHANNELS.deleteWorkflow, (_event, runId: unknown) =>
    engine.deleteRun(runId),
  );

  ipcMain.handle(IPC_CHANNELS.listWorkflowLogs, (_event, runId: unknown) => engine.listStageLogs(runId));
}

/** CC Switch：只读扫描其 SQLite，按选中的候选导入本应用 */
export function registerCcSwitchIpc(database: AppDatabase): void {
  ipcMain.handle(IPC_CHANNELS.ccswitchScan, () => scanCcSwitch(database));

  ipcMain.handle(IPC_CHANNELS.ccswitchImport, (_event, rawIds: unknown) => {
    if (!Array.isArray(rawIds) || rawIds.length > 200) throw new Error("导入参数无效");
    const ids = rawIds
      .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200)
      .slice(0, 200);
    return importCcSwitch(database, ids);
  });
}

/** 本地文件浏览：只读取用户点开的路径，不提供递归搜索或写操作 */
export function registerFileIpc(): void {
  ipcMain.handle(IPC_CHANNELS.filesHome, () => fileRoots());
  ipcMain.handle(IPC_CHANNELS.filesList, (_event, rawPath: unknown) => listLocalDirectory(rawPath));
  ipcMain.handle(IPC_CHANNELS.filesRead, (_event, rawPath: unknown) => readLocalFile(rawPath));

  ipcMain.handle(IPC_CHANNELS.filesOpen, async (_event, rawPath: unknown) => {
    const path = resolveLocalPath(rawPath);
    const error = await shell.openPath(path);
    return { ok: !error, message: error || "已交给系统默认程序打开" };
  });

  ipcMain.handle(IPC_CHANNELS.filesReveal, (_event, rawPath: unknown) => {
    const path = resolveLocalPath(rawPath);
    shell.showItemInFolder(path);
    return { ok: true, message: "已在资源管理器中定位" };
  });

  ipcMain.handle(IPC_CHANNELS.filesPickDirectory, async (_event, rawPath: unknown) => {
    let defaultPath: string | undefined;
    try {
      defaultPath = typeof rawPath === "string" && rawPath ? resolveLocalPath(rawPath) : undefined;
    } catch {
      defaultPath = undefined;
    }
    const result = await dialog.showOpenDialog({
      title: "选择文件夹",
      properties: ["openDirectory"],
      ...(defaultPath ? { defaultPath } : {}),
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
}

/** AI 工作区：设置一个可读写的目录，所有生成文件只能写到这里面 */
export function registerWorkspaceIpc(database: AppDatabase): void {
  const read = () => {
    const path = database.getWorkspacePath();
    return workspaceInfo(path);
  };

  ipcMain.handle(IPC_CHANNELS.workspaceGet, () => read());

  ipcMain.handle(IPC_CHANNELS.workspaceSet, (_event, rawPath: unknown) => {
    if (rawPath === null || rawPath === undefined || rawPath === "") {
      database.setWorkspacePath("");
      return workspaceInfo("");
    }
    if (typeof rawPath !== "string") throw new Error("工作区路径无效");
    const path = resolveLocalPath(rawPath);
    if (!workspaceWritable(path)) throw new Error("该文件夹不可写，请选择其他工作区");
    database.setWorkspacePath(path);
    return workspaceInfo(path);
  });

  ipcMain.handle(IPC_CHANNELS.workspacePick, async () => {
    const current = database.getWorkspacePath();
    const result = await dialog.showOpenDialog({
      title: "选择 AI 工作区",
      properties: ["openDirectory", "createDirectory"],
      ...(current && workspaceWritable(current) ? { defaultPath: current } : {}),
    });
    const path = result.canceled ? null : result.filePaths[0] ?? null;
    if (!path) return null;
    if (!workspaceWritable(path)) throw new Error("该文件夹不可写，请选择其他工作区");
    database.setWorkspacePath(path);
    return workspaceInfo(path);
  });

  ipcMain.handle(IPC_CHANNELS.workspaceReveal, async () => {
    const path = database.getWorkspacePath();
    if (!path || !workspaceWritable(path)) return { ok: false, message: "尚未选择可用工作区" };
    const error = await shell.openPath(path);
    return { ok: !error, message: error || "已打开工作区" };
  });
}

export function registerActionIpc(interceptor: ActionInterceptor, approvals: ApprovalHub): void {
  ipcMain.handle(IPC_CHANNELS.interceptOutput, (_event, rawOutput: unknown, rawRunId: unknown) => {
    if (typeof rawOutput !== "string") throw new Error("模型输出必须是文本");
    return interceptor.interceptOutput(rawOutput, validateRunIdOrNull(rawRunId));
  });

  ipcMain.handle(IPC_CHANNELS.executeCommand, (_event, rawToolId: unknown, rawCommand: unknown) => {
    const { toolId, command } = validateCommandInput(rawToolId, rawCommand);
    return interceptor.handle({ action: "execute_local", tool: toolId, command }, null);
  });

  ipcMain.handle(IPC_CHANNELS.listApprovals, () => approvals.list());

  ipcMain.handle(IPC_CHANNELS.decideApproval, (_event, id: unknown, approved: unknown) => {
    if (typeof id !== "string" || !id) throw new Error("审批单 ID 无效");
    if (typeof approved !== "boolean") throw new Error("审批结果无效");
    return approvals.decide(id, approved);
  });

  ipcMain.handle(IPC_CHANNELS.listToolLogs, () => interceptor.listLogs());
}

export function registerLlmIpc(
  database: AppDatabase,
  emitDelta: (delta: LlmStreamDelta) => void,
  onUsage?: (state: QuotaState) => void,
): void {
  ipcMain.handle(IPC_CHANNELS.llmStreamTest, async (_event, rawInput: unknown) => {
    const input = validateLlmStreamTestInput(rawInput);
    const endpoint = await database.resolveEndpointForLlm(input.endpointId);
    if (!endpoint.enabled) throw new Error("该端点已停用，请先在「模型接入」中启用");

    const requestId = randomUUID();
    const messages = [
      ...(input.systemPrompt ? [{ role: "system" as const, content: input.systemPrompt }] : []),
      { role: "user" as const, content: input.prompt },
    ];

    const result = await streamChat({
      endpoint: { provider: endpoint.provider, baseUrl: endpoint.baseUrl, model: endpoint.model },
      apiKey: endpoint.apiKey,
      messages,
      maxTokens: 1200,
      onDelta: (delta) => emitDelta({ requestId, text: delta.text, reasoning: delta.reasoning }),
    });

    try {
      database.recordLlmUsage({
        endpointId: input.endpointId,
        runId: null,
        stage: "",
        role: "",
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        estimated: result.usage.estimated,
      });
      onUsage?.(database.getQuotaState());
    } catch {
      // 用量落库失败不影响测试结果返回
    }

    return {
      ok: result.ok,
      text: result.text,
      reasoning: result.reasoning,
      latencyMs: result.latencyMs,
      ...(result.error ? { error: result.error } : {}),
    };
  });
}
