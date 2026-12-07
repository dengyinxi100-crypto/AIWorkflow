import { existsSync, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { TOOL_TEMPLATES, type ToolTemplate } from "../shared/tool-templates";
import type { LocalTool } from "../shared/types";

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  list?: (directory: string) => string[];
}

const TOKEN_KEYS: Record<string, string> = {
  "%PROGRAMFILES%": "ProgramFiles",
  "%PROGRAMFILES(X86)%": "ProgramFiles(x86)",
  "%LOCALAPPDATA%": "LOCALAPPDATA",
  "%APPDATA%": "APPDATA",
  "%USERPROFILE%": "USERPROFILE",
  "%ANDROID_HOME%": "ANDROID_HOME",
  "%ANDROID_SDK_ROOT%": "ANDROID_SDK_ROOT",
  "%IDF_PATH%": "IDF_PATH",
};

function lookupEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct) return direct;
  const lowerKey = key.toLowerCase();
  const matched = Object.keys(env).find((name) => name.toLowerCase() === lowerKey);
  return matched ? env[matched] : undefined;
}

function expandTokens(candidate: string, env: NodeJS.ProcessEnv): string {
  return candidate.replace(/%[A-Z0-9_()%]+%/g, (token) => {
    const key = TOKEN_KEYS[token];
    const value = key ? lookupEnv(env, key) : undefined;
    return value ?? "";
  });
}

function resolveWildcard(pattern: string, list: (directory: string) => string[]): string | null {
  if (!pattern.includes("*")) return pattern;
  const segments = pattern.split("\\");
  const wildcardIndex = segments.findIndex((segment) => segment.includes("*"));
  if (wildcardIndex < 0) return null;
  const directory = segments.slice(0, wildcardIndex).join("\\");
  if (!directory || wildcardIndex === segments.length - 1) return null;
  const prefix = segments[wildcardIndex]!.split("*")[0] ?? "";
  const matches = list(directory)
    .filter((entry) => entry.startsWith(prefix))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const match of matches) {
    const candidate = [...segments.slice(0, wildcardIndex), match, ...segments.slice(wildcardIndex + 1)].join("\\");
    if (resolveWildcard(candidate, list) === candidate) return candidate;
  }
  return null;
}

function locate(template: ToolTemplate, env: NodeJS.ProcessEnv, exists: (path: string) => boolean, list: (directory: string) => string[]): string | null {
  for (const raw of template.candidates) {
    const candidate = expandTokens(raw, env);
    if (!candidate) continue;
    if (candidate.includes("*")) {
      const resolved = resolveWildcard(candidate, list);
      if (resolved && exists(resolved)) return resolved;
    } else if (exists(candidate)) {
      return candidate;
    }
  }
  for (const directory of (lookupEnv(env, "PATH") ?? "").split(delimiter)) {
    const root = directory.replace(/^"|"$/g, "").trim();
    if (!root || !isAbsolute(root)) continue;
    for (const exe of template.exeNames) {
      const candidate = join(root, exe);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export async function scanLocalTools(options: ScanOptions = {}): Promise<LocalTool[]> {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const list = options.list ?? ((directory: string) => {
    try {
      return readdirSync(directory);
    } catch {
      return [];
    }
  });
  const found: LocalTool[] = [];
  for (const template of TOOL_TEMPLATES) {
    const path = locate(template, env, exists, list);
    if (path) {
      found.push({
        id: template.id,
        name: template.name,
        path,
        type: template.type,
        autoApprove: false,
        category: template.category,
        detected: true,
        manual: false,
        exists: true,
      });
    }
  }
  return found;
}

export function describeToolLocation(path: string): string {
  return dirname(path);
}

/**
 * 校验用户在文件选择框里选中的工具路径。
 * 只接受存在的普通文件，避免把目录或网络共享路径写成「可执行文件」。
 */
export function normalizeToolPath(
  raw: unknown,
  isFile: (path: string) => boolean = (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("请选择可执行文件");
  const trimmed = raw.trim();
  if (!isAbsolute(trimmed)) throw new Error("请选择绝对路径");
  const candidate = resolve(trimmed);
  if (candidate.length > 500) throw new Error("路径过长");
  if (!isFile(candidate)) throw new Error("所选路径不存在或不是文件，请重新选择");
  return candidate;
}
