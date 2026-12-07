/**
 * 说明书 Markdown 解析。
 *
 * 只支持说明书实际用到的语法（标题、段落、列表、表格、代码块、引用、分割线），
 * 不引入第三方 markdown 依赖；行内格式（**加粗**、`代码`）由渲染层处理。
 */

export type ManualBlock =
  | { kind: "heading"; level: 1 | 2 | 3; text: string; id: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "code"; language: string; text: string }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "quote"; lines: string[] }
  | { kind: "divider" };

export interface ManualOutlineItem {
  id: string;
  text: string;
  level: 1 | 2 | 3;
}

export interface ManualDocument {
  title: string;
  blocks: ManualBlock[];
  outline: ManualOutlineItem[];
}

/** 标题锚点：保留中文与字母数字，其余折叠为连字符；重名时追加序号 */
export function slugify(text: string, taken: Set<string>): string {
  const base =
    text
      .replace(/[`*_~]/g, "")
      .trim()
      .toLowerCase()
      .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "section";

  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  let index = 2;
  while (taken.has(`${base}-${index}`)) index += 1;
  const unique = `${base}-${index}`;
  taken.add(unique);
  return unique;
}

/** 拆分表格行，忽略首尾竖线 */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableDivider(line: string): boolean {
  return /^\|?[\s:|-]+\|[\s:|-]*$/.test(line.trim()) && line.includes("-");
}

function isListLine(line: string): boolean {
  return /^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line);
}

/** 段落遇到这些行必须断开，否则会把后续结构吞进同一段 */
function startsNewBlock(line: string, next: string): boolean {
  if (line.length === 0) return true;
  if (line.startsWith("```") || line.startsWith(">") || line.startsWith("#")) return true;
  if (isListLine(line)) return true;
  if (/^(-{3,}|\*{3,})$/.test(line)) return true;
  return line.includes("|") && isTableDivider(next);
}

function listMarker(line: string): { ordered: boolean; text: string } {
  const ordered = /^\d+\.\s+/.test(line);
  return { ordered, text: line.replace(/^([-*]|\d+\.)\s+/, "").trim() };
}

/**
 * 解析说明书正文。
 * 未知语法退化为段落，保证任何内容都能显示而不是被丢弃。
 */
export function parseManualMarkdown(markdown: string): ManualDocument {
  const lines = typeof markdown === "string" ? markdown.replace(/\r\n?/g, "\n").split("\n") : [];
  const blocks: ManualBlock[] = [];
  const taken = new Set<string>();
  let title = "";
  let index = 0;

  while (index < lines.length) {
    const raw = lines[index] ?? "";
    const line = raw.trim();

    if (line.length === 0) {
      index += 1;
      continue;
    }

    // 代码围栏
    if (line.startsWith("```")) {
      const language = line.slice(3).trim();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").trim().startsWith("```")) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1; // 跳过结束围栏
      blocks.push({ kind: "code", language, text: body.join("\n") });
      continue;
    }

    // 分割线
    if (/^(-{3,}|\*{3,})$/.test(line)) {
      blocks.push({ kind: "divider" });
      index += 1;
      continue;
    }

    // 标题
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading?.[1] && heading[2] !== undefined) {
      const level = heading[1].length as 1 | 2 | 3;
      const text = heading[2].trim();
      const id = slugify(text, taken);
      if (level === 1 && !title) title = text;
      blocks.push({ kind: "heading", level, text, id });
      index += 1;
      continue;
    }

    // 表格：当前行含竖线且下一行是分隔行
    const next = (lines[index + 1] ?? "").trim();
    if (line.includes("|") && isTableDivider(next)) {
      const header = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length) {
        const rowLine = (lines[index] ?? "").trim();
        if (!rowLine.includes("|") || rowLine.length === 0) break;
        rows.push(splitTableRow(rowLine));
        index += 1;
      }
      blocks.push({ kind: "table", header, rows });
      continue;
    }

    // 引用
    if (line.startsWith(">")) {
      const quoted: string[] = [];
      while (index < lines.length) {
        const quoteLine = (lines[index] ?? "").trim();
        if (!quoteLine.startsWith(">")) break;
        const content = quoteLine.replace(/^>\s?/, "").trim();
        if (content.length > 0) quoted.push(content);
        index += 1;
      }
      blocks.push({ kind: "quote", lines: quoted });
      continue;
    }

    // 列表
    if (isListLine(line)) {
      const first = listMarker(line);
      const items: string[] = [first.text];
      index += 1;
      while (index < lines.length) {
        const itemLine = (lines[index] ?? "").trim();
        if (!isListLine(itemLine)) break;
        const marker = listMarker(itemLine);
        if (marker.ordered !== first.ordered) break;
        items.push(marker.text);
        index += 1;
      }
      blocks.push({ kind: "list", ordered: first.ordered, items });
      continue;
    }

    // 段落：连续非空普通行合并
    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length) {
      const candidate = (lines[index] ?? "").trim();
      if (startsNewBlock(candidate, (lines[index + 1] ?? "").trim())) break;
      paragraph.push(candidate);
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
  }

  const outline = blocks
    .filter((block): block is Extract<ManualBlock, { kind: "heading" }> => block.kind === "heading")
    .map(({ id, text, level }) => ({ id, text, level }));

  return { title: title || "使用说明书", blocks, outline };
}
