import {
  describeAction,
  parseAgentActions,
  type AgentAction,
} from "../shared/actions";
import { AI_LEVEL_DEFINITION_MAP } from "../shared/ai-level";
import { findDangerousPattern } from "../shared/dangerous-patterns";
import {
  decidePermission,
  domainOf,
  type PermissionDecision,
  type PermissionTarget,
} from "../shared/permissions";
import type {
  ApprovalRequest,
  InterceptResult,
  LocalTool,
  SearchResult,
  ToolExecutionLog,
} from "../shared/types";
import { validatePublicHttpUrl, validateSearchQuery } from "../shared/validation";
import type { ApprovalHub } from "./approval-hub";
import {
  resolveCommand,
  runCommand,
  tokenizeCommand,
  type CommandRunOptions,
} from "./command-runner";
import type { AppDatabase } from "./database";
import { fetchPageText, runSearch, type SearchDeps } from "./search-service";
import { readWorkspaceFile, writeWorkspaceFiles } from "./workspace-files";

/** 单次运行内的联网配额，避免模型无限搜索 */
const MAX_SEARCH_PER_RUN = 8;
const MAX_FETCH_PER_RUN = 8;

export interface ActionInterceptorDeps {
  searchDeps?: SearchDeps;
  commandOptions?: CommandRunOptions;
}

/** 找出命令里引用到工作区外的 Windows 绝对路径（工作区内的路径放行） */
function findOutsideAbsolutePaths(command: string, workspace: string): string[] {
  const root = workspace.replace(/[\\/]+$/, "").toLowerCase();
  const matches = command.match(/[A-Za-z]:\\[^\s"'<>|]+/g) ?? [];
  return matches.filter((path) => {
    const lower = path.replace(/[\\/]+$/, "").toLowerCase();
    return lower !== root && !lower.startsWith(`${root}\\`) && !lower.startsWith(`${root}/`);
  });
}

function baseResult(kind: InterceptResult["kind"], patch: Partial<InterceptResult>): InterceptResult {
  return {
    ok: false,
    kind,
    status: "blocked",
    message: "",
    output: "",
    results: [],
    durationMs: 0,
    approvalId: null,
    ...patch,
  };
}

export class ActionInterceptor {
  private readonly searchCount = new Map<string, number>();
  private readonly fetchCount = new Map<string, number>();

  constructor(
    private readonly database: AppDatabase,
    private readonly approvals: ApprovalHub,
    private readonly deps: ActionInterceptorDeps = {},
  ) {}

  /** 解析模型输出并依次拦截执行其中的全部动作 */
  async interceptOutput(rawOutput: string, runId: string | null): Promise<InterceptResult[]> {
    const actions = parseAgentActions(rawOutput);
    const results: InterceptResult[] = [];
    for (const action of actions) {
      results.push(await this.handle(action, runId));
    }
    return results;
  }

  async handle(action: AgentAction, runId: string | null): Promise<InterceptResult> {
    const effectiveRunId = runId ?? this.database.ensureManualRun();
    switch (action.action) {
      case "execute_local":
        return this.handleCommand(action.tool, action.command, effectiveRunId, runId);
      case "search":
        return this.handleSearch(action.query, effectiveRunId);
      case "fetch_page":
        return this.handleFetch(action.url, effectiveRunId);
      case "read_file":
        return this.handleReadFile(action.path, effectiveRunId);
      case "write_file":
        return this.handleWriteFile(action.path, action.content, effectiveRunId);
      case "edit_file":
        return this.handleEditFile(action.path, action.oldText, action.newText, action.replaceAll, effectiveRunId);
      case "request_access":
        return baseResult("request_access", {
          status: "executed",
          message: `已向用户申请：${action.reason}`,
        });
    }
  }

  private findTool(toolKey: string): LocalTool | null {
    const key = toolKey.trim().toLowerCase();
    const tools = this.database.listTools();
    return (
      tools.find((tool) => tool.id.toLowerCase() === key) ??
      tools.find((tool) => tool.name.toLowerCase() === key) ??
      null
    );
  }

  /**
   * 按权限名单判定动作归属。
   * 危险指令 > 黑名单 > 需确认名单 > 白名单 > 兜底；白名单是否自动执行取决于 AI 程度。
   */
  decide(target: PermissionTarget, toolAutoApprove = false): PermissionDecision {
    const level = this.database.getAiLevel();
    return decidePermission(target, this.database.listPermissionRules(), {
      autoApproveAllowlist: AI_LEVEL_DEFINITION_MAP[level].autoApproveAllowlist,
      toolAutoApprove,
      dangerousReason: target.command ? findDangerousPattern(target.command) : null,
    });
  }

  /** 供界面试算：返回判定结果与命中的规则 */
  evaluate(target: PermissionTarget): PermissionDecision {
    return this.decide(target, false);
  }

  private async handleCommand(
    toolKey: string,
    command: string,
    runId: string,
    originRunId: string | null,
  ): Promise<InterceptResult> {
    const startedAt = Date.now();
    const log = (result: InterceptResult, toolId: string | null) => {
      this.database.logToolExecution({
        runId,
        toolId,
        command: `${toolKey}: ${command}`,
        output: [result.message, result.output].filter(Boolean).join("\n"),
        success: result.ok,
      });
      return { ...result, durationMs: Date.now() - startedAt };
    };

    if (command.length > 4000) {
      return log(baseResult("execute_local", { status: "blocked", message: "命令过长，已拒绝执行" }), null);
    }

    const danger = findDangerousPattern(command);
    if (danger) {
      return log(
        baseResult("execute_local", {
          status: "blocked",
          message: `已拦截危险命令：${danger}`,
        }),
        null,
      );
    }

    const tokens = tokenizeCommand(command);
    if (!tokens) {
      return log(
        baseResult("execute_local", { status: "blocked", message: "命令格式无效（引号未闭合或为空）" }),
        null,
      );
    }

    const tool = this.findTool(toolKey);
    if (!tool) {
      return log(
        baseResult("execute_local", {
          status: "blocked",
          message: `工具「${toolKey}」未在本地工具链中检测到，请先扫描或手动绑定`,
        }),
        null,
      );
    }

    // 权限名单判定先于可执行文件解析：黑名单动作即使命令本身无法解析也必须按名单拦截
    const decision = this.decide({ action: "execute_local", tool: tool.id, command }, tool.autoApprove);
    if (decision.decision === "deny") {
      return log(
        baseResult("execute_local", { status: "blocked", message: decision.reason }),
        tool.id,
      );
    }

    const resolved = resolveCommand(tokens, tool.path, tool.id);
    if (!resolved) {
      return log(
        baseResult("execute_local", {
          status: "blocked",
          message: `无法解析可执行文件「${tokens.executable}」，既不是工具安装路径也不在 PATH 中`,
        }),
        tool.id,
      );
    }

    // 工作区边界：命令只能在工作区内执行；引用外部绝对路径或 .. 时先问用户
    const workspace = this.database.getWorkspacePath();
    if (workspace) {
      const outside = findOutsideAbsolutePaths(command, workspace);
      const escapes = /(^|[\\/])\.\.([\\/]|$)/.test(command);
      if (outside.length > 0 || escapes) {
        return log(
          baseResult("execute_local", {
            status: "blocked",
            message: `命令引用了工作区外的路径（${outside[0] ?? ".."}）。只能在工作区内工作；需要其他工作区或更高权限时，请先输出 request_access 动作向用户申请。`,
          }),
          tool.id,
        );
      }
    }

    const approvalId = await this.approve(
      {
        kind: "execute_local",
        title: `调用本地工具：${tool.name}`,
        detail: command,
        toolId: tool.id,
        toolName: tool.name,
        runId: originRunId,
        risk: [
          resolved.source === "tool" ? `将执行 ${resolved.executable}` : `将执行 PATH 中的 ${resolved.executable}`,
          decision.reason,
        ].join("；"),
      },
      decision.decision === "allow",
    );

    if (approvalId === false) {
      return log(
        baseResult("execute_local", {
          status: "denied",
          message: decision.decision === "allow" ? "审批超时，已按拒绝处理" : "你已拒绝执行该命令",
          approvalId: null,
        }),
        tool.id,
      );
    }

    const commandOptions = { ...this.deps.commandOptions };
    if (workspace && !commandOptions.cwd) commandOptions.cwd = workspace;
    const result = await runCommand(resolved, commandOptions);
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    if (!result.ok) {
      return log(
        baseResult("execute_local", {
          status: "failed",
          message: result.error ?? `命令退出码 ${result.exitCode ?? "未知"}`,
          output,
          approvalId: approvalId || null,
        }),
        tool.id,
      );
    }

    return log(
      baseResult("execute_local", {
        ok: true,
        status: "executed",
        message: `执行完成（退出码 ${result.exitCode ?? 0}）`,
        output,
        approvalId: approvalId || null,
      }),
      tool.id,
    );
  }

  private async handleSearch(query: string, runId: string): Promise<InterceptResult> {
    const startedAt = Date.now();
    const finish = (result: InterceptResult) => {
      this.database.logToolExecution({
        runId,
        toolId: "search",
        command: `search: ${query}`,
        output: [result.message, result.output].filter(Boolean).join("\n"),
        success: result.ok,
      });
      return { ...result, durationMs: Date.now() - startedAt };
    };

    let safeQuery: string;
    try {
      safeQuery = validateSearchQuery(query);
    } catch (error) {
      return finish(
        baseResult("search", {
          status: "blocked",
          message: error instanceof Error ? error.message : "搜索关键词无效",
        }),
      );
    }

    const used = this.searchCount.get(runId) ?? 0;
    if (used >= MAX_SEARCH_PER_RUN) {
      return finish(
        baseResult("search", {
          status: "blocked",
          message: `本次运行搜索次数已达上限（${MAX_SEARCH_PER_RUN} 次）`,
        }),
      );
    }
    this.searchCount.set(runId, used + 1);

    // 权限名单：搜索默认放行，但黑名单与需确认名单仍然生效
    const decision = this.decide({ action: "search", command: safeQuery });
    if (decision.decision === "deny") {
      return finish(baseResult("search", { status: "blocked", message: decision.reason }));
    }
    if (decision.decision === "confirm") {
      const approvalId = await this.approve(
        {
          kind: "search",
          title: "联网搜索",
          detail: safeQuery,
          toolId: "search",
          toolName: "联网搜索",
          runId: null,
          risk: decision.reason,
        },
        false,
      );
      if (approvalId === false) {
        return finish(baseResult("search", { status: "denied", message: "你已拒绝该次搜索" }));
      }
    }

    const credentials = await this.database.getSearchCredentials();
    if (!credentials) {
      return finish(baseResult("search", { status: "blocked", message: "请先在「联网搜索」中保存配置" }));
    }

    const result = await runSearch(safeQuery, credentials, this.deps.searchDeps);
    if (!result.ok) {
      return finish(
        baseResult("search", {
          status: "failed",
          message: result.error ?? "搜索失败",
        }),
      );
    }

    return finish(
      baseResult("search", {
        ok: true,
        status: "executed",
        message: `搜索成功，返回 ${result.results.length} 条结果（${result.mode === "crawler" ? "爬虫" : "API"}）`,
        output: result.results.map((item) => `- ${item.title}\n  ${item.url}\n  ${item.snippet}`).join("\n"),
        results: result.results as SearchResult[],
      }),
    );
  }

  private async handleFetch(url: string, runId: string): Promise<InterceptResult> {
    const startedAt = Date.now();
    const finish = (result: InterceptResult) => {
      this.database.logToolExecution({
        runId,
        toolId: "fetch",
        command: `fetch: ${url}`,
        output: [result.message, result.output].filter(Boolean).join("\n"),
        success: result.ok,
      });
      return { ...result, durationMs: Date.now() - startedAt };
    };

    let safeUrl: string;
    try {
      safeUrl = validatePublicHttpUrl(url);
    } catch (error) {
      return finish(
        baseResult("fetch_page", {
          status: "blocked",
          message: error instanceof Error ? error.message : "地址无效",
        }),
      );
    }

    const used = this.fetchCount.get(runId) ?? 0;
    if (used >= MAX_FETCH_PER_RUN) {
      return finish(
        baseResult("fetch_page", {
          status: "blocked",
          message: `本次运行抓取次数已达上限（${MAX_FETCH_PER_RUN} 次）`,
        }),
      );
    }
    this.fetchCount.set(runId, used + 1);

    // 权限名单：按域名判定，黑名单域名直接拦截
    const domain = domainOf(safeUrl);
    const decision = this.decide({
      action: "fetch_page",
      ...(domain ? { domain } : {}),
      command: safeUrl,
    });
    if (decision.decision === "deny") {
      return finish(baseResult("fetch_page", { status: "blocked", message: decision.reason }));
    }
    if (decision.decision === "confirm") {
      const approvalId = await this.approve(
        {
          kind: "fetch_page",
          title: "抓取网页正文",
          detail: safeUrl,
          toolId: "fetch",
          toolName: "网页抓取",
          runId: null,
          risk: decision.reason,
        },
        false,
      );
      if (approvalId === false) {
        return finish(baseResult("fetch_page", { status: "denied", message: "你已拒绝抓取该网页" }));
      }
    }

    const result = await fetchPageText(safeUrl);
    if (!result.ok) {
      return finish(
        baseResult("fetch_page", {
          status: "failed",
          message: result.error ?? "网页抓取失败",
        }),
      );
    }

    return finish(
      baseResult("fetch_page", {
        ok: true,
        status: "executed",
        message: `抓取成功：${result.title}（${result.text.length} 字符${result.truncated ? "，已截断" : ""}）`,
        output: result.text,
      }),
    );
  }

  /**
   * AI 读取工作区文件。读取范围严格限制在当前工作区内，不经过本地命令。
   */
  private async handleReadFile(relativePath: string, runId: string): Promise<InterceptResult> {
    const startedAt = Date.now();
    const workspace = this.database.getWorkspacePath();
    const result = (() => {
      if (!workspace) {
        return baseResult("read_file", {
          status: "blocked",
          message: "尚未选择工作区，AI 无法读取文件",
        });
      }
      try {
        // 不让模型直接读走工作区里的密钥类文件
        if (/(^|[\\/])(\.env(\..*)?|\.ssh|id_rsa|id_ed25519|credentials|secrets?)([\\/]|$)/i.test(relativePath)) {
          return baseResult("read_file", {
            status: "blocked",
            message: "该路径属于敏感密钥/凭据文件，AI 不允许读取",
          });
        }
        const file = readWorkspaceFile(workspace, relativePath);
        return baseResult("read_file", {
          ok: true,
          status: "executed",
          message: `读取成功：${file.path}${file.truncated ? "（已截断）" : ""}`,
          output: file.content,
        });
      } catch (error) {
        return baseResult("read_file", {
          status: "blocked",
          message: `只能在工作区内工作（当前工作区：${workspace}）；需要工作区外或其他工作区的文件时，请先输出 request_access 动作向用户申请。${
            error instanceof Error ? error.message : "读取工作区文件失败"
          }`,
        });
      }
    })();
    this.database.logToolExecution({
      runId,
      toolId: null,
      command: `read_file: ${relativePath}`,
      output: [result.message, result.output].filter(Boolean).join("\n").slice(0, 20_000),
      success: result.ok,
    });
    return { ...result, durationMs: Date.now() - startedAt };
  }

  /** 直接写文件：模型用 write_file 动作把完整内容写进工作区，不再走 JSON 交付 */
  private async handleWriteFile(
    relativePath: string,
    content: string,
    runId: string,
  ): Promise<InterceptResult> {
    const startedAt = Date.now();
    const workspace = this.database.getWorkspacePath();
    const result = (() => {
      if (!workspace) {
        return baseResult("write_file", { status: "blocked", message: "尚未选择工作区，AI 无法写入文件" });
      }
      if (/(^|[\\/])(\.env(\..*)?|\.ssh|id_rsa|id_ed25519|credentials|secrets?)([\\/]|$)/i.test(relativePath)) {
        return baseResult("write_file", { status: "blocked", message: "该路径属于敏感密钥/凭据文件，AI 不允许写入" });
      }
      if (content.length > 300_000) {
        return baseResult("write_file", { status: "blocked", message: "文件内容过大（超过 300000 字符）" });
      }
      try {
        const written = writeWorkspaceFiles(workspace, [{ path: relativePath, content }]);
        const path = written[0] ?? relativePath;
        this.database.appendWrittenFiles(runId, written);
        return baseResult("write_file", {
          ok: true,
          status: "executed",
          message: `已写入工作区：${path}`,
          output: `已直接写入工作区：${path}（${content.length} 字符）`,
          file: { path, content },
        });
      } catch (error) {
        return baseResult("write_file", {
          status: "failed",
          message: `只能在工作区内工作（当前工作区：${workspace}）；需要其他工作区时，请先输出 request_access 动作向用户申请。${
            error instanceof Error ? error.message : "写入工作区文件失败"
          }`,
        });
      }
    })();
    this.database.logToolExecution({
      runId,
      toolId: null,
      command: `write_file: ${relativePath}`,
      output: [result.message, result.output].filter(Boolean).join("\n").slice(0, 20_000),
      success: result.ok,
    });
    return { ...result, durationMs: Date.now() - startedAt };
  }

  /** 精确修改文件：按 old_text → new_text 替换后写回，适合在已有文件上做局部改动 */
  private async handleEditFile(
    relativePath: string,
    oldText: string,
    newText: string,
    replaceAll: boolean,
    runId: string,
  ): Promise<InterceptResult> {
    const startedAt = Date.now();
    const workspace = this.database.getWorkspacePath();
    const result = (() => {
      if (!workspace) {
        return baseResult("edit_file", { status: "blocked", message: "尚未选择工作区，AI 无法修改文件" });
      }
      if (/(^|[\\/])(\.env(\..*)?|\.ssh|id_rsa|id_ed25519|credentials|secrets?)([\\/]|$)/i.test(relativePath)) {
        return baseResult("edit_file", { status: "blocked", message: "该路径属于敏感密钥/凭据文件，AI 不允许修改" });
      }
      try {
        const file = readWorkspaceFile(workspace, relativePath);
        if (!file.content.includes(oldText)) {
          return baseResult("edit_file", {
            status: "failed",
            message: `原文件里找不到要替换的内容（${oldText.slice(0, 60)}…）；请先 read_file 确认原文`,
          });
        }
        const nextContent = replaceAll
          ? file.content.split(oldText).join(newText)
          : file.content.replace(oldText, newText);
        const written = writeWorkspaceFiles(workspace, [{ path: relativePath, content: nextContent }]);
        const path = written[0] ?? relativePath;
        this.database.appendWrittenFiles(runId, written);
        return baseResult("edit_file", {
          ok: true,
          status: "executed",
          message: `已修改工作区文件：${path}`,
          output: `已直接修改工作区文件：${path}（替换 ${replaceAll ? "全部" : "1 处"}）`,
          file: { path, content: nextContent },
        });
      } catch (error) {
        return baseResult("edit_file", {
          status: "failed",
          message: `只能在工作区内工作（当前工作区：${workspace}）；需要其他工作区时，请先输出 request_access 动作向用户申请。${
            error instanceof Error ? error.message : "修改工作区文件失败"
          }`,
        });
      }
    })();
    this.database.logToolExecution({
      runId,
      toolId: null,
      command: `edit_file: ${relativePath}`,
      output: [result.message, result.output].filter(Boolean).join("\n").slice(0, 20_000),
      success: result.ok,
    });
    return { ...result, durationMs: Date.now() - startedAt };
  }

  /**
   * 返回审批单 ID（需要确认时）、空字符串（工具已开启自动执行）或 false（被拒绝）。
   */
  private async approve(
    request: Omit<ApprovalRequest, "id" | "createdAt">,
    autoApprove: boolean,
  ): Promise<string | false> {
    if (autoApprove) return "";
    const { id, wait } = this.approvals.create(request);
    return (await wait) ? id : false;
  }

  /** 供界面展示动作说明 */
  static describe(action: AgentAction): string {
    return describeAction(action);
  }

  listLogs(): ToolExecutionLog[] {
    return this.database.listToolExecutionLogs();
  }
}

