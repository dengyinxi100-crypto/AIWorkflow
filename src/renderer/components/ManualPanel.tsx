import { useEffect, useMemo, useState, type ReactNode } from "react";
import { parseManualMarkdown, type ManualBlock } from "../../shared/manual";
import type { ManualSource, ShellInfo } from "../../shared/types";
import { ManualDemo } from "./manual/ManualDemo";

function readableError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  }
  return "读取说明书失败";
}

/** 行内格式：**加粗** 与 `代码`，其余按纯文本输出 */
function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let cursor = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > cursor) nodes.push(text.slice(cursor, start));
    const token = match[0];
    if (token.startsWith("**")) {
      nodes.push(
        <strong key={`b${key}`}>{token.slice(2, -2)}</strong>,
      );
    } else {
      nodes.push(
        <code key={`c${key}`} className="manual-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    }
    key += 1;
    cursor = start + token.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

function Block({ block }: { block: ManualBlock }) {
  switch (block.kind) {
    case "heading": {
      const Tag = block.level === 1 ? "h1" : block.level === 2 ? "h2" : "h3";
      return (
        <Tag id={block.id} className={`manual-heading manual-h${block.level}`}>
          {renderInline(block.text)}
        </Tag>
      );
    }
    case "paragraph":
      return <p className="manual-paragraph">{renderInline(block.text)}</p>;
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag className={`manual-list ${block.ordered ? "is-ordered" : ""}`}>
          {block.items.map((item, index) => (
            <li key={index}>{renderInline(item)}</li>
          ))}
        </Tag>
      );
    }
    case "code":
      return (
        <pre className="manual-code">
          <code>{block.text}</code>
        </pre>
      );
    case "table":
      return (
        <div className="manual-table-wrap">
          <table className="manual-table">
            <thead>
              <tr>
                {block.header.map((cell, index) => (
                  <th key={index}>{renderInline(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex}>{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "quote":
      return (
        <blockquote className="manual-quote">
          {block.lines.map((line, index) => (
            <p key={index}>{renderInline(line)}</p>
          ))}
        </blockquote>
      );
    case "divider":
      return <hr className="manual-divider" />;
  }
}

export function ManualPanel() {
  const [source, setSource] = useState<ManualSource | null>(null);
  const [shell, setShell] = useState<ShellInfo | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    void window.aiWorkflow.manual
      .get()
      .then((value) => {
        if (alive) setSource(value);
      })
      .catch((caught: unknown) => {
        if (alive) setError(readableError(caught));
      });
    void window.aiWorkflow.shell
      .getInfo()
      .then((info) => {
        if (alive) setShell(info);
      })
      .catch(() => {
        if (alive) setShell(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  const document = useMemo(
    () => parseManualMarkdown(source?.markdown ?? ""),
    [source?.markdown],
  );

  const chapters = document.outline.filter((item) => item.level === 2);

  return (
    <div className="panel-layout manual-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>使用说明书</h1>
        </div>
        <div className="header-action">
          <dl className="manual-runtime">
            <div>
              <dt>驱动版本</dt>
              <dd>{shell ? shell.shellVersion : "—"}</dd>
            </div>
            <div>
              <dt>应用版本</dt>
              <dd>{shell?.appVersion ?? "—"}</dd>
            </div>
            <div>
              <dt>Electron</dt>
              <dd>{shell?.electronVersion || "—"}</dd>
            </div>
          </dl>
        </div>
      </header>

      {error ? <p className="inline-message is-error">{error}</p> : null}

      {!source && !error ? (
        <div className="loading-state" role="status">
          <span className="loading-line" />
          <span>正在读取说明书</span>
        </div>
      ) : null}

      {source && !source.found ? (
        <section className="empty-state">
          <span className="empty-code">MANUAL MISSING</span>
          <h3>未找到说明书文件</h3>
          <p>{source.message}</p>
        </section>
      ) : null}

      {source?.found ? (
        <div className="manual-body">
          <nav className="manual-toc" aria-label="说明书目录">
            <div className="sidebar-section-label">目录</div>
            <ul>
              {chapters.map((chapter) => (
                <li key={chapter.id}>
                  <a href={`#${chapter.id}`}>{chapter.text}</a>
                </li>
              ))}
            </ul>
            <div className="manual-source">
              <span className="sidebar-section-label">文件位置</span>
              <code>{source.path}</code>
            </div>
          </nav>

          <article className="manual-content">
            {document.blocks.map((block, index) => (
              <Block key={index} block={block} />
            ))}
          </article>
        </div>
      ) : null}

      {/* 前端演示：用与主进程同一份策略代码实时判定，不执行任何真实动作 */}
      <ManualDemo />
    </div>
  );
}
