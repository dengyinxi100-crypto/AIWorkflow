/**
 * 内置危险指令黑名单。
 *
 * 放在 shared 是因为主进程拦截器与渲染层说明书演示都要用：
 * 主进程用它做硬拦截（不可被白名单覆盖），界面用它展示「永远禁止」清单。
 * 这里只做纯字符串匹配，不依赖任何 Node 模块。
 */

export interface DangerousPattern {
  pattern: RegExp;
  reason: string;
}

/** 明确禁止执行的破坏性命令模式（文档第十五章：严禁 rm -rf / format 等危险操作） */
export const DANGEROUS_PATTERNS: readonly DangerousPattern[] = [
  { pattern: /\brm\s+(-[a-z]*\s+)*-?[a-z]*[rf][a-z]*\s+/i, reason: "包含 rm 删除指令" },
  { pattern: /\bdel\s+(\/[a-z]\s*)*\/[sfq]/i, reason: "包含 del 强制删除指令" },
  { pattern: /\brd(?:ir)?\s+(\/[a-z]\s*)*\/s/i, reason: "包含 rmdir 递归删除指令" },
  { pattern: /\bformat\s+[a-z]:/i, reason: "包含磁盘格式化指令" },
  { pattern: /\bdiskpart\b/i, reason: "包含磁盘分区指令" },
  { pattern: /\bmkfs\b/i, reason: "包含文件系统格式化指令" },
  { pattern: /\bshutdown\b|\breboot\b/i, reason: "包含关机或重启指令" },
  { pattern: /\breg\s+delete\b/i, reason: "包含注册表删除指令" },
  { pattern: /\bvssadmin\s+delete\s+shadows\b/i, reason: "包含卷影副本删除指令" },
  { pattern: /\bRemove-Item\b[\s\S]*-Recurse[\s\S]*-Force/i, reason: "包含 PowerShell 强制递归删除" },
  { pattern: />\s*(?:\\\\\.\\PhysicalDrive|\/dev\/(?:sd|hd|nvme))/i, reason: "包含直接写入磁盘设备" },
] as const;

/** 命中任意危险模式时返回原因，否则返回 null */
export function findDangerousPattern(command: string): string | null {
  if (typeof command !== "string" || command.length === 0) return null;
  for (const item of DANGEROUS_PATTERNS) {
    if (item.pattern.test(command)) return item.reason;
  }
  return null;
}

/** 供界面展示内置黑名单：返回可读的原因与模式源码 */
export function listDangerousPatterns(): { reason: string; source: string }[] {
  return DANGEROUS_PATTERNS.map((item) => ({ reason: item.reason, source: item.pattern.source }));
}
