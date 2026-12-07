/**
 * 前端/后端阶段的自然输出解析。
 *
 * 这两个阶段的成果是代码文件，没有必要先把代码塞进一个 JSON 字符串里再转义：
 * 真实模型输出 HTML/JS 时，JSON 里的裸换行、引号和长度都很容易把输出撑爆或截断，
 * 结果就是「本来能输出却被判失败」再重试，甚至卡死。
 *
 * 这里直接识别模型最常见的文件写法：
 *   ### index.html
 *   ```html
 *   <!doctype html>...
 *   ```
 * 也兼容没有文件名的代码块（按语言给默认文件名）和整段纯 HTML。
 */

export interface NaturalDevFile {
  path: string;
  content: string;
}

export interface NaturalDevOutput {
  files: NaturalDevFile[];
  blockers: string[];
}

const EXT_PATTERN = /\.(?:html?|css|js|mjs|cjs|ts|tsx|jsx|json|py|sh|sql|vue|svelte|md|txt|ya?ml)$/i;

const DEFAULT_NAME_BY_LANGUAGE: Readonly<Record<string, string>> = {
  html: "index.html",
  htm: "index.html",
  css: "style.css",
  scss: "style.scss",
  js: "app.js",
  javascript: "app.js",
  mjs: "app.js",
  cjs: "app.js",
  ts: "app.ts",
  typescript: "app.ts",
  tsx: "App.tsx",
  jsx: "App.jsx",
  vue: "App.vue",
  svelte: "App.svelte",
  py: "main.py",
  python: "main.py",
  sh: "script.sh",
  bash: "script.sh",
  sql: "schema.sql",
};

function pathFromLine(line: string): string | null {
  const cleaned = line
    .replace(/^#{1,6}\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/^[-*]\s+/, "")
    .replace(/^(?:文件|文件名|路径|file|filename|path)[：:]\s*/i, "")
    .replace(/`/g, "")
    .trim();
  if (!cleaned || cleaned.length > 160 || /\s/.test(cleaned)) return null;
  if (!EXT_PATTERN.test(cleaned)) return null;
  if (/^[a-zA-Z]:[\\/]/.test(cleaned) || cleaned.startsWith("\\\\")) return null;
  const normalized = cleaned.replace(/^\.\//, "").replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) return null;
  return normalized;
}

function defaultName(language: string): string | null {
  return DEFAULT_NAME_BY_LANGUAGE[language.toLowerCase()] ?? null;
}

/** 只有「整行就是一个路径」才算显式路径；「下面是 index.html 的内容」这类说明不能当路径 */
function looksLikeBarePathLine(line: string): boolean {
  const cleaned = line
    .replace(/^#{1,6}\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/^[-*]\s+/, "")
    .replace(/^(?:文件|文件名|路径|file|filename|path)[：:]\s*/i, "")
    .replace(/`/g, "")
    .trim();
  if (!cleaned || /\s/.test(cleaned)) return false;
  return EXT_PATTERN.test(cleaned);
}

function extractBlockers(text: string): string[] {
  const blockers: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (/^(?:阻塞|blocker|blocked)/i.test(trimmed) && trimmed.length > 4) {
      blockers.push(trimmed.slice(0, 300));
      if (blockers.length >= 6) break;
    }
  }
  return blockers;
}

/** 从模型输出中提取代码文件；不是文件格式时返回 null，交回 JSON 解析路径 */
export function extractNaturalDevOutput(text: string): NaturalDevOutput | null {
  if (typeof text !== "string" || text.trim().length === 0) return null;

  const files: NaturalDevFile[] = [];
  const used = new Set<string>();

  const pushFile = (path: string, content: string) => {
    const clean = path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!clean || clean.startsWith("/") || /^[a-zA-Z]:\//.test(clean) || clean.split("/").includes("..")) return;
    if (!content.trim()) return;
    let finalPath = clean;
    let counter = 2;
    while (used.has(finalPath)) {
      const dot = clean.lastIndexOf(".");
      finalPath = dot > 0 ? `${clean.slice(0, dot)}-${counter}${clean.slice(dot)}` : `${clean}-${counter}`;
      counter += 1;
    }
    used.add(finalPath);
    files.push({ path: finalPath, content: content.replace(/\s+$/, "") + "\n" });
  };

  const fencePattern = /```([^\n`]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let lastEnd = 0;
  while ((match = fencePattern.exec(text))) {
    const info = (match[1] ?? "").trim();
    const body = match[2] ?? "";
    const before = text
      .slice(lastEnd, match.index)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-4);
    lastEnd = fencePattern.lastIndex;
    if (!body.trim()) continue;

    const language = (info.split(/\s+/)[0] ?? "").toLowerCase();
    const infoPath =
      info
        .split(/\s+/)
        .map((part) => part.replace(/[`'"]/g, ""))
        .find((part) => EXT_PATTERN.test(part) && !part.startsWith("{")) ?? null;
    const linePath = [...before].reverse().map(pathFromLine).find((value): value is string => Boolean(value)) ?? null;
    const beforeHasPathHint = before.some(looksLikeBarePathLine);

    // 纯 JSON 代码块交给阶段 JSON 解析，不当作 data.json
    if ((language === "json" || /^\s*[{[]/.test(body.trim())) && !infoPath && !linePath) continue;

    // 明确写了路径但路径非法（绝对路径 / ..）时跳过该文件，不要悄悄改名成 index.html
    const explicitPath = infoPath ?? linePath;
    let path: string | null = null;
    if (explicitPath) {
      path = pathFromLine(explicitPath);
      if (!path) continue;
    } else {
      // 上一行看起来想写文件名但解析不出来（例如绝对路径/..）：不要退回默认文件名
      if (beforeHasPathHint) continue;
      path =
        defaultName(language) ??
        (/<!doctype\s+html|<html[\s>]/i.test(body) ? "index.html" : null);
    }
    if (!path) continue;
    pushFile(path, body);
  }

  if (files.length > 0) return { files, blockers: extractBlockers(text) };

  // 输出被截断时围栏没有关闭（```html 之后直接结束）：仍然把剩余内容当文件收下，
  // 否则模型明明写了 HTML，我们却报「没有可解析的代码文件」。
  const tail = text.slice(lastEnd);
  const open = /```([^\n`]*)\n([\s\S]*)$/.exec(tail);
  if (open) {
    const info = (open[1] ?? "").trim();
    const body = open[2] ?? "";
    const language = (info.split(/\s+/)[0] ?? "").toLowerCase();
    const infoPath =
      info
        .split(/\s+/)
        .map((part) => part.replace(/[`'"]/g, ""))
        .find((part) => EXT_PATTERN.test(part) && !part.startsWith("{")) ?? null;
    const before = text
      .slice(Math.max(0, lastEnd + open.index - 400), lastEnd + open.index)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-4);
    const linePath = [...before].reverse().map(pathFromLine).find((value): value is string => Boolean(value)) ?? null;
    const explicitPath = infoPath ?? linePath;
    let path: string | null = null;
    if (explicitPath) {
      path = pathFromLine(explicitPath);
    } else {
      path =
        defaultName(language) ??
        (/<!doctype\s+html|<html[\s>]/i.test(body) ? "index.html" : null);
    }
    if (path && body.trim().length > 20) {
      pushFile(path, body);
      return { files, blockers: extractBlockers(text) };
    }
  }

  if (files.length > 0) return { files, blockers: extractBlockers(text) };

  // 没有任何代码块时，整段才可能是 HTML 文档；有围栏时不能把说明文字和多个块拼在一起
  if (text.includes("```")) return null;
  const htmlStart = text.search(/<!doctype\s+html|<html[\s>]/i);
  if (htmlStart >= 0) {
    const html = text.slice(htmlStart).trim();
    if (html.length > 40) {
      return {
        files: [{ path: "index.html", content: html.endsWith("\n") ? html : `${html}\n` }],
        blockers: extractBlockers(text),
      };
    }
  }

  return null;
}

/**
 * 任意阶段的自然产出：说明文字 + 可选文件块。
 * 短句/道歉不算产出（避免把「我无法完成」当作成功）；以 { [ 开头的文本视为坏的 JSON，交给解析/修复路径。
 */
export function extractNaturalStageOutput(text: string): {
  summary: string;
  files?: NaturalDevFile[];
  blockers?: string[];
  _naturalOutput: true;
} | null {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return null;
  const files = extractNaturalDevOutput(trimmed);
  const summary = trimmed.slice(0, 12_000);
  if (files && files.files.length > 0) {
    return { summary, files: files.files, blockers: files.blockers, _naturalOutput: true };
  }
  // 以 { [ 开头但 JSON 没解析成功的长文本不要直接丢：
  // 模型经常先写一段半截 JSON，再接着写设计/报告正文；正文本身是可用的产出。
  const looksJson = /^[{[]/.test(trimmed);
  const minLength = looksJson ? 120 : 80;
  if (trimmed.length < minLength || !trimmed.includes("\n")) return null;
  return { summary, _naturalOutput: true };
}


