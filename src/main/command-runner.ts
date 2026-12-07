import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { basename, delimiter, extname, join } from "node:path";
import { findDangerousPattern } from "../shared/dangerous-patterns";

/** 文档第十二章第 3 条：编译命令默认超时 300 秒 */
export const COMMAND_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_CHARS = 200_000;

// 危险指令黑名单统一放在 shared/dangerous-patterns.ts，界面说明书演示也要展示同一份清单
export { findDangerousPattern };

export interface CommandTokens {
  executable: string;
  args: string[];
}

/** 解析命令行：支持单双引号，不经过 shell，避免元字符被二次解释 */
export function tokenizeCommand(command: string): CommandTokens | null {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command.charAt(index);
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken || current.length > 0) tokens.push(current);
      current = "";
      hasToken = false;
      continue;
    }
    current += char;
    hasToken = true;
  }

  if (quote) return null;
  if (hasToken || current.length > 0) tokens.push(current);
  const [executable, ...args] = tokens;
  if (!executable) return null;
  return { executable, args };
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return existsSync(candidate);
  }
}

function pathCandidates(token: string): string[] {
  if (process.platform !== "win32") return [token];
  const extension = extname(token);
  if (extension) return [token];
  return [token, `${token}.exe`, `${token}.cmd`, `${token}.bat`, `${token}.com`];
}

/** 在 PATH 中查找可执行文件 */
export function resolveFromPath(token: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const rawPath = env.PATH ?? env.Path ?? env.path ?? "";
  const isAbsolute = /^[a-zA-Z]:[\\/]/.test(token) || token.startsWith("/") || token.startsWith("\\\\");
  if (isAbsolute) {
    for (const candidate of pathCandidates(token)) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  for (const directory of rawPath.split(delimiter)) {
    const trimmed = directory.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    for (const candidate of pathCandidates(token)) {
      const full = join(trimmed, candidate);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

export interface ResolvedCommand {
  executable: string;
  args: string[];
  /** 可执行文件来源：工具绑定路径或 PATH */
  source: "tool" | "path";
  /** Windows 下 .cmd/.bat 需要经由 cmd.exe 启动 */
  viaCmd: boolean;
}

/**
 * 解析可执行文件：优先使用已绑定工具的安装路径，其次在 PATH 中查找。
 * 找不到时返回 null，由上层拒绝执行——不允许退化为任意 shell 调用。
 */
export function resolveCommand(
  tokens: CommandTokens,
  toolPath: string | null,
  toolId: string,
): ResolvedCommand | null {
  const requested = tokens.executable;
  const requestedBase = basename(requested).toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, "");
  const toolBase = toolPath ? basename(toolPath).toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, "") : "";

  if (toolPath && (requestedBase === toolBase || requestedBase === toolId.toLowerCase())) {
    return {
      executable: toolPath,
      args: tokens.args,
      source: "tool",
      viaCmd: process.platform === "win32" && /\.(cmd|bat)$/i.test(toolPath),
    };
  }

  const fromPath = resolveFromPath(requested);
  if (!fromPath) return null;
  return {
    executable: fromPath,
    args: tokens.args,
    source: "path",
    viaCmd: process.platform === "win32" && /\.(cmd|bat)$/i.test(fromPath),
  };
}

export interface CommandRunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: string;
}

export interface CommandRunOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const CMD_METACHARACTERS = /[&|<>^%!]/;

/** 执行已通过审批的命令；输出截断到 20 万字符，超时强制结束进程树 */
export function runCommand(resolved: ResolvedCommand, options: CommandRunOptions = {}): Promise<CommandRunResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;

  return new Promise<CommandRunResult>((resolve) => {
    if (resolved.viaCmd && resolved.args.some((arg) => CMD_METACHARACTERS.test(arg))) {
      resolve({
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: 0,
        error: "命令参数包含 cmd 元字符，已拒绝执行",
      });
      return;
    }

    let child;
    try {
      child = resolved.viaCmd
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", resolved.executable, ...resolved.args], {
            cwd: options.cwd,
            env: options.env ?? process.env,
            windowsHide: true,
          })
        : spawn(resolved.executable, resolved.args, {
            cwd: options.cwd,
            env: options.env ?? process.env,
            shell: false,
            windowsHide: true,
          });
    } catch (error) {
      resolve({
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : "无法启动进程",
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const append = (target: "out" | "err", chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (target === "out") {
        if (stdout.length < MAX_OUTPUT_CHARS) stdout += text.slice(0, MAX_OUTPUT_CHARS - stdout.length);
      } else if (stderr.length < MAX_OUTPUT_CHARS) {
        stderr += text.slice(0, MAX_OUTPUT_CHARS - stderr.length);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));

    const killTree = () => {
      child.kill();
      if (process.platform === "win32" && child.pid) {
        try {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        } catch {
          // 结束进程树失败时保留主进程 kill 结果
        }
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree();
      resolve({
        ok: false,
        exitCode: null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        error: `命令执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已强制结束`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        error: `无法启动 ${basename(resolved.executable)}：${error.message}`,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        exitCode: code,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}
