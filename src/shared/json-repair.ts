/**
 * 文档第十二章第 4 条：JSON 修复。
 *
 * 真实模型经常输出「几乎合法」的 JSON：包在 markdown 里、前后夹解释、
 * 尾逗号、中文引号、单引号、未加引号的键、字符串里裸换行、甚至被
 * max_tokens 截断。过去这些情况会直接让阶段失败，触发整阶段的二次调用
 * 和 manager 兜底，白白多花一整轮上下文与输出。
 *
 * 这里改成「先本地修复」：能修好的绝不再问模型，只有全部修复策略都失败时
 * 才由上层决定是否做一次很小的定向修复调用。
 */

export interface JsonRepairResult {
  value: unknown;
  /** 应用过的修复步骤（用于日志，解释这次没有走兜底） */
  repairs: string[];
}

export type RepairStepId =
  | "fence"
  | "comments"
  | "smart-quotes"
  | "single-quotes"
  | "unquoted-keys"
  | "trailing-commas"
  | "control-chars"
  | "literals"
  | "full-width"
  | "close-unclosed";

const REPAIR_STEP_LABELS: Record<RepairStepId, string> = {
  fence: "去掉代码块围栏",
  comments: "去掉注释",
  "smart-quotes": "中文引号转英文",
  "single-quotes": "单引号转双引号",
  "unquoted-keys": "补齐键的引号",
  "trailing-commas": "去掉尾逗号",
  "control-chars": "转义字符串内换行",
  literals: "Python 字面量转 JSON",
  "full-width": "全角标点转半角",
  "close-unclosed": "补全截断的括号",
};

export function describeRepairs(repairs: readonly string[]): string {
  return repairs
    .map((step) => REPAIR_STEP_LABELS[step as RepairStepId] ?? step)
    .join("、");
}

/** 从文本中提取所有括号配对的 JSON 片段（忽略字符串内的括号） */
export function extractJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const opener = text.charAt(index);
    if (opener !== "{" && opener !== "[") continue;

    let depth = 0;
    let quote = "";
    let escaped = false;
    for (let cursor = index; cursor < text.length; cursor += 1) {
      const char = text.charAt(cursor);
      if (quote) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = "";
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === "{" || char === "[") depth += 1;
      else if (char === "}" || char === "]") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(index, cursor + 1));
          index = cursor;
          break;
        }
      }
    }
  }
  return candidates;
}

/** 去掉 markdown 代码围栏与常见前缀；围栏未闭合时取到文本末尾 */
export function stripMarkdownFence(text: string): string {
  const closed = text.match(/```[ \t]*(?:json|JSON|javascript|js)?[ \t]*\r?\n?([\s\S]*?)```/);
  if (closed && closed[1]) return closed[1].trim();

  const open = text.match(/```[ \t]*(?:json|JSON|javascript|js)?[ \t]*\r?\n?([\s\S]*)$/);
  if (open && open[1] && open[1].trim()) return open[1].trim();

  return text.trim();
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 去掉 // 与 /* *\/ 注释；字符串内的斜杠不动 */
function stripComments(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && text.charAt(index + 1) === "/") {
      while (index < text.length && text.charAt(index) !== "\n") index += 1;
      out += "\n";
      continue;
    }
    if (char === "/" && text.charAt(index + 1) === "*") {
      index += 2;
      while (index < text.length && !(text.charAt(index) === "*" && text.charAt(index + 1) === "/")) index += 1;
      index += 1;
      continue;
    }
    out += char;
  }
  return out;
}

/** 中文引号只替换结构位置上的，避免破坏中文正文里的引号 */
function normalizeSmartQuotes(text: string): string {
  return text
    .replace(/([{,]\s*)“([^”]{0,120})”\s*:/g, '$1"$2":')
    .replace(/:\s*“([^”]*)”/g, ': "$1"')
    .replace(/“([^”]*?)”\s*([,}\]])/g, '"$1"$2')
    .replace(/([{,]\s*)‘([^’]{0,120})’\s*:/g, '$1"$2":');
}

/** 单引号字符串转双引号；内部双引号转义 */
function normalizeSingleQuotes(text: string): string {
  let out = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inDouble) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (escaped) {
        out += char;
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === "'") {
        out += '"';
        inSingle = false;
        continue;
      }
      if (char === '"') {
        out += '\\"';
        continue;
      }
      out += char;
      continue;
    }
    if (char === '"') {
      inDouble = true;
      out += char;
      continue;
    }
    if (char === "'") {
      inSingle = true;
      out += '"';
      continue;
    }
    out += char;
  }
  return out;
}

/** 给未加引号的键补引号（`{a: 1}` / `,]任务: "x"`），不碰字符串内部 */
function quoteUnquotedKeys(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
      continue;
    }
    if (char === "{" || char === ",") {
      out += char;
      index += 1;
      let cursor = index;
      while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor += 1;
      const match = /^[A-Za-z_$\u4e00-\u9fa5][\w$\u4e00-\u9fa5-]*/.exec(text.slice(cursor));
      if (match) {
        let after = cursor + match[0].length;
        while (after < text.length && /\s/.test(text.charAt(after))) after += 1;
        if (text.charAt(after) === ":") {
          out += text.slice(index, cursor) + `"${match[0]}"`;
          index = after;
          continue;
        }
      }
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** 去掉对象/数组末尾多余的逗号 */
function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ",") {
      let cursor = index + 1;
      while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor += 1;
      const next = text.charAt(cursor);
      if (next === "}" || next === "]") continue;
    }
    out += char;
  }
  return out;
}

/** 字符串内的裸换行、制表符、回车必须转义，否则 JSON.parse 失败 */
function escapeControlChars(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (escaped) {
        out += char;
        escaped = false;
        continue;
      }
      if (char === "\\") {
        out += char;
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = false;
        out += char;
        continue;
      }
      if (char === "\n") {
        out += "\\n";
        continue;
      }
      if (char === "\r") continue;
      if (char === "\t") {
        out += "\\t";
        continue;
      }
      if (char === "\u0000" || char === "\u000b" || char === "\u000c") {
        out += " ";
        continue;
      }
      out += char;
      continue;
    }
    if (char === '"') inString = true;
    out += char;
  }
  return out;
}

/** Python 风格字面量只有出现在值的位置时才转换，避免误伤正文 */
function normalizeLiterals(text: string): string {
  return text.replace(
    /(:\s*|\[\s*|,\s*)(True|False|None|undefined|NaN|Infinity)\b/g,
    (whole, prefix: string, literal: string) => {
      switch (literal) {
        case "True":
          return `${prefix}true`;
        case "False":
          return `${prefix}false`;
        case "None":
        case "undefined":
          return `${prefix}null`;
        case "NaN":
        case "Infinity":
          return `${prefix}0`;
        default:
          return whole;
      }
    },
  );
}

/** 全角括号与全角逗号/冒号只替换结构位置，尽量不破坏中文正文 */
function normalizeFullWidth(text: string): string {
  return text
    .replace(/｛/g, "{")
    .replace(/｝/g, "}")
    .replace(/［/g, "[")
    .replace(/］/g, "]")
    .replace(/，(\s*["}\]｝］])/g, ",$1")
    .replace(/：(\s*["{［｛])/g, ":$1");
}

/** 被 max_tokens 截断时补全未闭合的字符串与括号 */
function closeUnclosed(text: string): string {
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") stack.push("}");
    else if (char === "[") stack.push("]");
    else if (char === "}" || char === "]") stack.pop();
  }

  let out = text;
  if (escaped) out = out.replace(/\\+$/, "");
  if (inString) out += '"';
  while (stack.length > 0) out += stack.pop();
  return out;
}

const REPAIR_STEPS: { id: RepairStepId; apply: (text: string) => string }[] = [
  { id: "fence", apply: stripMarkdownFence },
  { id: "comments", apply: stripComments },
  // 全角结构先转半角，后面的引号/逗号规则才能识别「｛“key”：“值”，｝」这类输出
  { id: "full-width", apply: normalizeFullWidth },
  { id: "smart-quotes", apply: normalizeSmartQuotes },
  { id: "unquoted-keys", apply: quoteUnquotedKeys },
  { id: "single-quotes", apply: normalizeSingleQuotes },
  { id: "control-chars", apply: escapeControlChars },
  { id: "literals", apply: normalizeLiterals },
  { id: "trailing-commas", apply: stripTrailingCommas },
  { id: "close-unclosed", apply: closeUnclosed },
];

/** 候选文本：先整体、再去围栏、最后逐个括号配对片段 */
export function jsonCandidateTexts(text: string): string[] {
  const trimmed = stripBom(text).trim();
  if (!trimmed) return [];
  const stripped = stripMarkdownFence(trimmed);
  const sources = [trimmed];
  if (stripped !== trimmed) sources.push(stripped);
  for (const candidate of extractJsonCandidates(stripped)) {
    if (!sources.includes(candidate)) sources.push(candidate);
  }
  return sources.slice(0, 12);
}

/**
 * 逐一尝试候选文本与修复策略，返回第一个能解析的结果。
 * 全部失败时抛出错误，由上层决定是否做定向修复调用。
 */
export function repairJsonValues(text: string): JsonRepairResult[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const results: JsonRepairResult[] = [];
  const seen = new Set<string>();

  const push = (value: unknown, repairs: string[], key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ value, repairs });
  };

  for (const base of jsonCandidateTexts(text)) {
    try {
      push(JSON.parse(base), [], base);
      continue;
    } catch {
      // 进入修复流程
    }

    let current = base;
    const repairs: string[] = [];
    let fixed = false;
    for (const step of REPAIR_STEPS) {
      const next = step.apply(current);
      if (next !== current) {
        current = next;
        repairs.push(step.id);
      }
      try {
        push(JSON.parse(current), [...repairs], current);
        fixed = true;
        break;
      } catch {
        // 继续下一步
      }
    }
    if (fixed) continue;
  }

  return results;
}

/** 宽松解析：先直接解析，失败则逐级修复。全部失败时抛出带原因的错误 */
export function parseJsonLoose(text: string): unknown {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new Error("模型输出为空，无法解析 JSON");
  }
  const results = repairJsonValues(text);
  if (results.length === 0) throw new Error("模型输出无法解析为 JSON");
  return results[0]!.value;
}

/** 宽松解析对象；解析失败或结果不是对象时返回 null */
export function parseJsonObjectLoose(text: string): Record<string, unknown> | null {
  try {
    for (const { value } of repairJsonValues(text)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    }
    return null;
  } catch {
    return null;
  }
}
