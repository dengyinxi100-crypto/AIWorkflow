/**
 * AI 动作权限名单：白名单 / 需确认名单 / 黑名单。
 *
 * 判定优先级（从高到低，命中即止）：
 *   1. 内置危险指令黑名单（shared/dangerous-patterns.ts）—— 任何名单都不能覆盖
 *   2. 黑名单规则（deny）—— 直接拦截，不进入审批
 *   3. 需确认名单规则（confirm）—— 必须人工同意，工具开了自动执行也不行
 *   4. 白名单规则（allow）—— 跳过审批（AI 程度为 off 时降级为需确认）
 *   5. 兜底：本地命令需确认；搜索与抓取默认放行
 *
 * 匹配方式为大小写不敏感的 glob，`*` 匹配任意字符序列。
 */

export const PERMISSION_LISTS = ["allow", "confirm", "deny"] as const;
export type PermissionList = (typeof PERMISSION_LISTS)[number];

export const PERMISSION_KINDS = ["action", "tool", "command", "domain"] as const;
export type PermissionKind = (typeof PERMISSION_KINDS)[number];

export interface PermissionRule {
  id: string;
  list: PermissionList;
  kind: PermissionKind;
  /** glob 模式；action 匹配动作类型，tool 匹配工具标识，command 匹配整条命令，domain 匹配主机名 */
  pattern: string;
  note: string;
  /** 内置规则不可删除，只能停用 */
  builtin: boolean;
  enabled: boolean;
  createdAt: number;
}

export interface PermissionRuleInput {
  id?: string;
  list: PermissionList;
  kind: PermissionKind;
  pattern: string;
  note?: string;
  enabled?: boolean;
}

export interface PermissionTarget {
  action: "execute_local" | "search" | "fetch_page" | "read_file";
  tool?: string;
  command?: string;
  /** fetch_page 的主机名 */
  domain?: string;
  /** read_file 的工作区相对路径 */
  path?: string;
}

export interface PermissionDecision {
  decision: "allow" | "confirm" | "deny";
  /** 命中的规则；兜底判定时为 null */
  rule: PermissionRule | null;
  reason: string;
  /** 判定来源，便于界面解释 */
  source: "dangerous" | "rule" | "fallback";
}

export const PERMISSION_LIST_LABELS: Readonly<Record<PermissionList, string>> = {
  allow: "白名单",
  confirm: "需确认",
  deny: "黑名单",
};

export const PERMISSION_KIND_LABELS: Readonly<Record<PermissionKind, string>> = {
  action: "动作类型",
  tool: "工具标识",
  command: "命令行",
  domain: "网址域名",
};

/** 内置规则：给出可用的默认白名单与需确认名单，用户可停用但不能删除 */
export const BUILTIN_PERMISSION_RULES: readonly Omit<PermissionRule, "createdAt">[] = [
  // —— 白名单：只读、可重复执行的动作 ——
  { id: "builtin-allow-search", list: "allow", kind: "action", pattern: "search", note: "联网搜索只读，默认放行", builtin: true, enabled: true },
  { id: "builtin-allow-fetch", list: "allow", kind: "action", pattern: "fetch_page", note: "抓取公开网页正文，默认放行", builtin: true, enabled: true },
  { id: "builtin-allow-git-read", list: "allow", kind: "command", pattern: "git status*", note: "读取仓库状态", builtin: true, enabled: true },
  { id: "builtin-allow-git-diff", list: "allow", kind: "command", pattern: "git diff*", note: "查看改动差异", builtin: true, enabled: true },
  { id: "builtin-allow-git-log", list: "allow", kind: "command", pattern: "git log*", note: "查看提交历史", builtin: true, enabled: true },
  { id: "builtin-allow-version", list: "allow", kind: "command", pattern: "* --version", note: "查询工具版本", builtin: true, enabled: true },
  { id: "builtin-allow-node-version", list: "allow", kind: "command", pattern: "node -v", note: "查询 Node 版本", builtin: true, enabled: true },
  { id: "builtin-allow-npm-test", list: "allow", kind: "command", pattern: "npm test*", note: "运行项目测试", builtin: true, enabled: true },
  { id: "builtin-allow-npm-run-test", list: "allow", kind: "command", pattern: "npm run test*", note: "运行项目测试脚本", builtin: true, enabled: true },
  { id: "builtin-allow-newman", list: "allow", kind: "command", pattern: "newman run*", note: "执行接口回归用例", builtin: true, enabled: true },

  // —— 需确认名单：会改动代码、依赖或远端状态 ——
  { id: "builtin-confirm-git-commit", list: "confirm", kind: "command", pattern: "git commit*", note: "写入本地提交历史", builtin: true, enabled: true },
  { id: "builtin-confirm-git-push", list: "confirm", kind: "command", pattern: "git push*", note: "推送到远端仓库", builtin: true, enabled: true },
  { id: "builtin-confirm-git-checkout", list: "confirm", kind: "command", pattern: "git checkout*", note: "切换分支或丢弃工作区改动", builtin: true, enabled: true },
  { id: "builtin-confirm-git-reset", list: "confirm", kind: "command", pattern: "git reset*", note: "重置提交或暂存区", builtin: true, enabled: true },
  { id: "builtin-confirm-npm-install", list: "confirm", kind: "command", pattern: "npm install*", note: "安装依赖，会改动 node_modules", builtin: true, enabled: true },
  { id: "builtin-confirm-npm-i", list: "confirm", kind: "command", pattern: "npm i *", note: "安装依赖，会改动 node_modules", builtin: true, enabled: true },
  { id: "builtin-confirm-npm-publish", list: "confirm", kind: "command", pattern: "npm publish*", note: "发布包到公共仓库", builtin: true, enabled: true },
  { id: "builtin-confirm-pip-install", list: "confirm", kind: "command", pattern: "pip install*", note: "安装 Python 依赖", builtin: true, enabled: true },
  { id: "builtin-confirm-docker", list: "confirm", kind: "command", pattern: "docker *", note: "操作容器与镜像", builtin: true, enabled: true },
  { id: "builtin-confirm-kubectl", list: "confirm", kind: "command", pattern: "kubectl *", note: "操作集群资源", builtin: true, enabled: true },
  { id: "builtin-confirm-sudo", list: "confirm", kind: "command", pattern: "*sudo *", note: "以提权身份执行", builtin: true, enabled: true },
  { id: "builtin-confirm-force", list: "confirm", kind: "command", pattern: "*--force*", note: "带强制参数，可能覆盖已有内容", builtin: true, enabled: true },

  // —— 黑名单：除内置危险指令外，额外禁止的高危目标 ——
  { id: "builtin-deny-etc", list: "deny", kind: "command", pattern: "* /etc/*", note: "禁止改动系统配置目录", builtin: true, enabled: true },
  { id: "builtin-deny-ssh", list: "deny", kind: "command", pattern: "*.ssh/*", note: "禁止触碰密钥目录", builtin: true, enabled: true },
  { id: "builtin-deny-env", list: "deny", kind: "command", pattern: "*.env*", note: "禁止读写环境变量文件", builtin: true, enabled: true },
  { id: "builtin-deny-localhost", list: "deny", kind: "domain", pattern: "localhost*", note: "禁止抓取本机服务", builtin: true, enabled: true },
] as const;

/** glob 转正则：只把 `*` 当通配，其余字符全部转义 */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (char) => (char === "*" ? "\u0000" : `\\${char}`));
  return new RegExp(`^${escaped.split("\u0000").join(".*")}$`, "i");
}

export function matchesPattern(pattern: string, value: string): boolean {
  if (typeof pattern !== "string" || pattern.trim().length === 0) return false;
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    return globToRegExp(pattern.trim()).test(value.trim());
  } catch {
    return false;
  }
}

/** 规则与目标是否相关：按 kind 取对应字段比对 */
export function ruleMatches(rule: PermissionRule, target: PermissionTarget): boolean {
  if (!rule.enabled) return false;
  switch (rule.kind) {
    case "action":
      return matchesPattern(rule.pattern, target.action);
    case "tool":
      return target.tool === undefined ? false : matchesPattern(rule.pattern, target.tool);
    case "command":
      return target.command === undefined ? false : matchesPattern(rule.pattern, target.command);
    case "domain":
      return target.domain === undefined ? false : matchesPattern(rule.pattern, target.domain);
  }
}

export interface DecidePermissionOptions {
  /** 白名单是否允许跳过人工确认（AI 程度为 off 时为 false） */
  autoApproveAllowlist: boolean;
  /** 工具自身开启了自动执行；仅在没有任何规则命中时作为兜底 */
  toolAutoApprove?: boolean;
  /** 内置危险指令命中原因；由调用方传入，保持本模块无外部依赖 */
  dangerousReason?: string | null;
}

/**
 * 判定一个动作的权限归属。
 * 危险指令 > 黑名单 > 需确认 > 白名单 > 兜底。
 */
export function decidePermission(
  target: PermissionTarget,
  rules: readonly PermissionRule[],
  options: DecidePermissionOptions,
): PermissionDecision {
  if (options.dangerousReason) {
    return {
      decision: "deny",
      rule: null,
      reason: `已拦截危险命令：${options.dangerousReason}`,
      source: "dangerous",
    };
  }

  const matched = rules.filter((rule) => ruleMatches(rule, target));

  const denied = matched.find((rule) => rule.list === "deny");
  if (denied) {
    return {
      decision: "deny",
      rule: denied,
      reason: `命中黑名单${denied.note ? `（${denied.note}）` : ""}：${denied.kind} ${denied.pattern}`,
      source: "rule",
    };
  }

  const confirm = matched.find((rule) => rule.list === "confirm");
  if (confirm) {
    return {
      decision: "confirm",
      rule: confirm,
      reason: `命中需确认名单${confirm.note ? `（${confirm.note}）` : ""}：${confirm.kind} ${confirm.pattern}`,
      source: "rule",
    };
  }

  const allowed = matched.find((rule) => rule.list === "allow");
  if (allowed) {
    if (!options.autoApproveAllowlist) {
      return {
        decision: "confirm",
        rule: allowed,
        reason: "命中白名单，但当前 AI 程度为 OFF，所有动作仍需确认",
        source: "rule",
      };
    }
    return {
      decision: "allow",
      rule: allowed,
      reason: `命中白名单${allowed.note ? `（${allowed.note}）` : ""}：${allowed.kind} ${allowed.pattern}`,
      source: "rule",
    };
  }

  // 兜底：本地命令需确认；搜索与抓取只读，默认放行
  if (target.action === "execute_local") {
    if (options.toolAutoApprove) {
      return {
        decision: "allow",
        rule: null,
        reason: "未命中任何名单，工具已开启自动执行",
        source: "fallback",
      };
    }
    return {
      decision: "confirm",
      rule: null,
      reason: "未命中任何名单，本地命令默认需要确认",
      source: "fallback",
    };
  }

  return {
    decision: "allow",
    rule: null,
    reason: "未命中任何名单，搜索与抓取默认放行",
    source: "fallback",
  };
}

/** 从 URL 中取出主机名，供 domain 规则匹配；解析失败返回 null */
export function domainOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}
