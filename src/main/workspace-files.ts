import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { WorkspaceInfo } from "../shared/types";
import type { ReviewFile } from "../shared/workflow";

/** 工作区文件读写：所有路径都必须落在工作区目录内 */
const MAX_READ_BYTES = 256 * 1024;

export function workspaceLabel(path: string): string {
  return path ? path : "未选择工作区";
}

export function resolveWorkspaceRelative(workspace: string, relativePath: string): string {
  if (!workspace) throw new Error("尚未选择工作区");
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    throw new Error("文件路径不能为空");
  }
  if (relativePath.includes("\0")) throw new Error("文件路径包含非法字符");
  if (isAbsolute(relativePath)) throw new Error("只能使用工作区内的相对路径");
  const root = resolve(workspace);
  const target = resolve(root, relativePath);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("文件路径超出工作区范围");
  }
  return target;
}

export function readWorkspaceFile(workspace: string, relativePath: string): {
  path: string;
  content: string;
  truncated: boolean;
} {
  const target = resolveWorkspaceRelative(workspace, relativePath);
  if (!existsSync(target)) throw new Error(`工作区文件不存在：${relativePath}`);
  const stats = statSync(target);
  if (stats.isDirectory()) throw new Error(`这是一个文件夹：${relativePath}`);
  const buffer = readFileSync(target);
  const truncated = buffer.length > MAX_READ_BYTES;
  return {
    path: relativePath,
    content: buffer.subarray(0, MAX_READ_BYTES).toString("utf8"),
    truncated,
  };
}

export function writeWorkspaceFiles(workspace: string, files: readonly ReviewFile[]): string[] {
  if (!workspace) throw new Error("尚未选择工作区");
  if (!Array.isArray(files) || files.length === 0) throw new Error("没有要写入的文件");
  const written: string[] = [];
  for (const file of files) {
    const target = resolveWorkspaceRelative(workspace, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, "utf8");
    written.push(file.path);
  }
  return written;
}

export function workspaceWritable(workspace: string): boolean {
  try {
    if (!existsSync(workspace)) return false;
    const stats = statSync(workspace);
    if (!stats.isDirectory()) return false;
    accessSync(workspace, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function workspaceInfo(path: string): WorkspaceInfo {
  return {
    path,
    exists: Boolean(path) && existsSync(path),
    writable: Boolean(path) && workspaceWritable(path),
  };
}

/** 生成提示词里用的工作区文件树（限制层数与条目数，避免撑爆上下文） */
export function workspaceTree(workspace: string, maxEntries = 80): string {
  if (!workspace || !existsSync(workspace)) return "";
  const lines: string[] = [];
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (lines.length >= maxEntries || depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (lines.length >= maxEntries) break;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = `${dir}${sep}${entry.name}`;
      lines.push(`${prefix}${entry.isDirectory() ? "[D] " : "[F] "}${entry.name}`);
      if (entry.isDirectory()) walk(full, `${prefix}  `, depth + 1);
    }
  };
  walk(workspace, "", 0);
  return lines.join("\n");
}
