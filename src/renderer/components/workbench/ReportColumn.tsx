import { useState } from "react";
import { ROLE_DEFINITION_MAP } from "../../../shared/roles";
import {
  REPORT_TABS,
  hasStageOutput,
  tabById,
  toAcceptanceView,
  toCodeView,
  toEngineStageView,
  toEscalationView,
  toIntegrationView,
  toPrdView,
  toResearchView,
  toTaskDivisionView,
  toTestView,
  toTriageView,
  toUiDesignView,
  type CompetitorView,
  type ReportTabId,
} from "../../../shared/stage-view";
import { STAGE_DEFINITION_MAP, type StageId, type StageRecord } from "../../../shared/workflow";
import { StageFiles, FilePreviewModal, joinWorkspacePath } from "../StageFiles";
import { formatDuration } from "./types";

interface ReportColumnProps {
  detail: { stages: StageRecord[] } | null;
  selectedStage: StageId | null;
  activeTab: ReportTabId;
  onTabChange(tab: ReportTabId): void;
  /** 工作区路径；用于把阶段文件交给系统默认程序打开 */
  workspacePath?: string;
}

function StageHeader({ record }: { record: StageRecord }) {
  const definition = STAGE_DEFINITION_MAP[record.stage];
  const roleName = record.role ? ROLE_DEFINITION_MAP[record.role].name : "引擎";
  return (
    <div className="wb-stage-head">
      <div>
        <span className="wb-kicker">
          {record.stage} · {roleName}
          {record.escalated ? " · 已升级" : ""}
        </span>
        <h2>{definition.name}</h2>
      </div>
      <span className="wb-mono">
        尝试 {record.attempts} 次{record.durationMs > 0 ? ` · ${formatDuration(record.durationMs)}` : ""}
      </span>
    </div>
  );
}

function EscalationNote({ record }: { record: StageRecord }) {
  const escalation = toEscalationView(record.output);
  if (!escalation) return null;
  return (
    <div className="wb-escalation">
      <strong>管理模型接管</strong>
      <span>原角色：{escalation.from || "未知"}</span>
      <span>失败原因：{escalation.reason || "未记录"}</span>
      <span>修复方案：{escalation.fix || "未记录"}</span>
    </div>
  );
}

function RawJson({ output }: { output: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="wb-raw">
      <button className="wb-raw-toggle" onClick={() => setOpen((value) => !value)}>
        {open ? "▾" : "▸"} 原始 JSON 产出
      </button>
      {open && <pre className="wb-raw-view">{JSON.stringify(output, null, 2)}</pre>}
    </div>
  );
}

function EmptyStage({ record }: { record: StageRecord }) {
  return (
    <div className="wb-empty-stage">
      <p>
        {record.status === "running"
          ? "该阶段正在执行，产出完成后会显示在这里。"
          : record.status === "failed"
            ? "该阶段执行失败，没有产出。"
            : "该阶段尚未执行。"}
      </p>
      {record.error && <p className="wb-run-error">{record.error}</p>}
    </div>
  );
}

function CompetitorRow({ competitor, excerpt }: { competitor: CompetitorView; excerpt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <tr className={open ? "is-open" : undefined}>
        <td>
          <div className="wb-comp-name">
            <button
              className="wb-expand"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              aria-label={`${open ? "收起" : "展开"} ${competitor.name}`}
            >
              {open ? "−" : "+"}
            </button>
            <span>{competitor.name}</span>
          </div>
          {competitor.url && (
            <a className="wb-comp-url" href={competitor.url} target="_blank" rel="noreferrer">
              {competitor.url.replace(/^https?:\/\//, "")}
            </a>
          )}
        </td>
        <td>
          <div className="wb-tags">
            {competitor.coreFeatures.length > 0 ? (
              competitor.coreFeatures.map((feature) => (
                <span key={feature} className="wb-tag">{feature}</span>
              ))
            ) : (
              <span className="wb-hint">未提供</span>
            )}
          </div>
        </td>
        <td className="wb-comp-style">{competitor.uiStyle || "未提供"}</td>
        <td>
          <div className="wb-tags">
            {competitor.worthCopying.length > 0 ? (
              competitor.worthCopying.map((item) => (
                <span key={item} className="wb-tag is-copy">{item}</span>
              ))
            ) : (
              <span className="wb-hint">未提供</span>
            )}
          </div>
        </td>
      </tr>
      {open && (
        <tr className="wb-detail-row">
          <td colSpan={4}>
            <div className="wb-detail-grid">
              <div>
                <span className="wb-kicker">仿照开发建议</span>
                {competitor.worthCopying.length > 0 ? (
                  <ol className="wb-ordered">
                    {competitor.worthCopying.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ol>
                ) : (
                  <p className="wb-hint">模型未给出可仿照要点</p>
                )}
              </div>
              <div>
                <span className="wb-kicker">抓取正文摘录</span>
                {excerpt ? (
                  <div className="wb-excerpt">{excerpt}</div>
                ) : (
                  <p className="wb-hint">本次运行没有抓取到该竞品的网页正文</p>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function ResearchReport({ record }: { record: StageRecord }) {
  const view = toResearchView(record.output);
  const excerptByName = new Map(view.excerpts.map((item) => [item.name, item.text]));
  const copyingCount = view.competitors.reduce((sum, item) => sum + item.worthCopying.length, 0);
  const featureCount = view.competitors.reduce((sum, item) => sum + item.coreFeatures.length, 0);

  return (
    <>
      <div className="wb-kpi-row">
        <div className="wb-kpi"><strong>{view.competitors.length}</strong><span>竞品</span></div>
        <div className="wb-kpi"><strong>{view.keywords.length}</strong><span>搜索关键词</span></div>
        <div className="wb-kpi"><strong>{featureCount}</strong><span>核心功能</span></div>
        <div className="wb-kpi"><strong>{copyingCount}</strong><span>可仿照要点</span></div>
        <div className="wb-kpi"><strong>{view.excerpts.length}</strong><span>抓取正文</span></div>
      </div>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>调研结论</h3>
          <span className="wb-kicker">summary</span>
        </header>
        <div className="wb-card-body">
          {view.summary ? <p className="wb-summary">{view.summary}</p> : <p className="wb-hint">模型未给出调研结论</p>}
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>搜索关键词</h3>
          <span className="wb-kicker">keywords · {view.keywords.length}</span>
        </header>
        <div className="wb-card-body">
          {view.keywords.length > 0 ? (
            <div className="wb-keywords">
              {view.keywords.map((keyword) => (
                <span key={keyword} className="wb-keyword">{keyword}</span>
              ))}
            </div>
          ) : (
            <p className="wb-hint">模型未给出搜索关键词</p>
          )}
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>竞品对比</h3>
          <span className="wb-kicker">competitor_analysis · 点击展开</span>
        </header>
        {view.competitors.length > 0 ? (
          <div className="wb-table-wrap">
            <table className="wb-table">
              <thead>
                <tr>
                  <th style={{ width: "22%" }}>竞品</th>
                  <th style={{ width: "30%" }}>核心功能</th>
                  <th style={{ width: "20%" }}>界面风格</th>
                  <th>值得仿照</th>
                </tr>
              </thead>
              <tbody>
                {view.competitors.map((competitor) => (
                  <CompetitorRow
                    key={`${competitor.name}-${competitor.url}`}
                    competitor={competitor}
                    excerpt={excerptByName.get(competitor.name) ?? ""}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wb-card-body">
            <p className="wb-hint">模型未给出竞品分析</p>
          </div>
        )}
      </section>
    </>
  );
}

function PrdReport({ record }: { record: StageRecord }) {
  const view = toPrdView(record.output);
  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>PRD 概述</h3>
          <span className="wb-kicker">summary</span>
        </header>
        <div className="wb-card-body">
          {view.summary ? <p className="wb-summary">{view.summary}</p> : <p className="wb-hint">模型未给出概述</p>}
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>用户故事</h3>
          <span className="wb-kicker">userStories · {view.userStories.length}</span>
        </header>
        <div className="wb-card-body">
          {view.userStories.length > 0 ? (
            <div className="wb-story-list">
              {view.userStories.map((story) => (
                <article key={story.id} className="wb-story">
                  <strong>
                    <span className="wb-mono">{story.id}</span> {story.title}
                  </strong>
                  {story.acceptance.length > 0 ? (
                    <ul>
                      {story.acceptance.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="wb-hint">未给出验收条件</p>
                  )}
                </article>
              ))}
            </div>
          ) : (
            <p className="wb-hint">模型未给出用户故事</p>
          )}
        </div>
      </section>
    </>
  );
}

function UiReport({ record }: { record: StageRecord }) {
  const view = toUiDesignView(record.output);
  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>整体布局</h3>
          <span className="wb-kicker">layout</span>
        </header>
        <div className="wb-card-body">
          <p className={view.layout ? "wb-summary" : "wb-hint"}>{view.layout || "模型未给出布局"}</p>
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>配色方案</h3>
          <span className="wb-kicker">colorTheme</span>
        </header>
        <div className="wb-card-body">
          <p className={view.colorTheme ? "wb-summary" : "wb-hint"}>{view.colorTheme || "模型未给出配色"}</p>
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>组件清单</h3>
          <span className="wb-kicker">components · {view.components.length}</span>
        </header>
        {view.components.length > 0 ? (
          <div className="wb-table-wrap">
            <table className="wb-table is-compact">
              <thead>
                <tr>
                  <th style={{ width: "30%" }}>组件</th>
                  <th>props</th>
                </tr>
              </thead>
              <tbody>
                {view.components.map((component) => (
                  <tr key={component.name}>
                    <td><strong>{component.name}</strong></td>
                    <td>
                      {component.props.length > 0 ? (
                        <div className="wb-tags">
                          {component.props.map((prop) => (
                            <span key={prop.name} className="wb-tag">
                              {prop.name}: <em>{prop.type}</em>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="wb-hint">无 props</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wb-card-body">
            <p className="wb-hint">模型未给出组件</p>
          </div>
        )}
      </section>
    </>
  );
}

function TriageReport({ record }: { record: StageRecord }) {
  const view = toTriageView(record.output);
  const needed = view.stages.filter((stage) => stage.needed);
  const skipped = view.stages.filter((stage) => !stage.needed);
  const activeRoles = view.roles.filter((role) => role.needed);
  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>执行范围</h3>
          <span className="wb-kicker">scope · {view.scopeText}</span>
        </header>
        <div className="wb-card-body">
          {view.summary ? <p className="wb-summary">{view.summary}</p> : <p className="wb-hint">模型未给出结论</p>}
          {view.deliverables.length > 0 && (
            <div className="wb-tags">
              {view.deliverables.map((item) => (
                <span key={item} className="wb-tag is-copy">{item}</span>
              ))}
            </div>
          )}
          {view.assumptions.length > 0 && (
            <p className="wb-hint">已采用的假设：{view.assumptions.join("；")}</p>
          )}
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>角色分工</h3>
          <span className="wb-kicker">上场 {activeRoles.length} · 不上场 {view.roles.length - activeRoles.length}</span>
        </header>
        <div className="wb-table-wrap">
          <table className="wb-table is-compact" data-table="roles">
            <thead>
              <tr>
                <th style={{ width: "16%" }}>角色</th>
                <th style={{ width: "12%" }}>是否上场</th>
                <th>任务 / 理由</th>
              </tr>
            </thead>
            <tbody>
              {view.roles.map((role) => (
                <tr key={role.role}>
                  <td>{role.name}</td>
                  <td>
                    <span className={`wb-type ${role.needed ? "is-frontend" : "is-test"}`}>
                      {role.needed ? "上场" : "不上场"}
                    </span>
                  </td>
                  <td>
                    {role.tasks.length > 0 ? (
                      <div className="wb-tags">
                        {role.tasks.map((task) => (
                          <span key={task} className="wb-tag is-copy">{task}</span>
                        ))}
                      </div>
                    ) : (
                      <span className="wb-hint">{role.reason}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>阶段取舍</h3>
          <span className="wb-kicker">执行 {needed.length} · 跳过 {skipped.length}</span>
        </header>
        <div className="wb-table-wrap">
          <table className="wb-table is-compact" data-table="stages">
            <thead>
              <tr>
                <th style={{ width: "22%" }}>阶段</th>
                <th style={{ width: "14%" }}>是否执行</th>
                <th>理由</th>
              </tr>
            </thead>
            <tbody>
              {view.stages.map((stage) => (
                <tr key={stage.id}>
                  <td>{stage.name}</td>
                  <td>
                    <span className={`wb-type ${stage.needed ? "is-frontend" : "is-test"}`}>
                      {stage.needed ? "执行" : "跳过"}
                    </span>
                  </td>
                  <td>{stage.reason || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function TaskReport({ record }: { record: StageRecord }) {
  const view = toTaskDivisionView(record.output);
  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>任务拆解</h3>
          <span className="wb-kicker">tasks · {view.tasks.length}</span>
        </header>
        {view.tasks.length > 0 ? (
          <div className="wb-table-wrap">
            <table className="wb-table is-compact">
              <thead>
                <tr>
                  <th style={{ width: "12%" }}>编号</th>
                  <th style={{ width: "16%" }}>类型</th>
                  <th>描述</th>
                  <th style={{ width: "18%" }}>依赖</th>
                </tr>
              </thead>
              <tbody>
                {view.tasks.map((task) => (
                  <tr key={task.id}>
                    <td className="wb-mono">{task.id}</td>
                    <td><span className={`wb-type is-${task.type}`}>{task.type}</span></td>
                    <td>{task.desc || "—"}</td>
                    <td>
                      {task.dependsOn.length > 0 ? (
                        <div className="wb-tags">
                          {task.dependsOn.map((dep) => (
                            <span key={dep} className="wb-tag">{dep}</span>
                          ))}
                        </div>
                      ) : (
                        <span className="wb-hint">无</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wb-card-body">
            <p className="wb-hint">模型未给出任务</p>
          </div>
        )}
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>接口契约</h3>
          <span className="wb-kicker">apiContract · {view.apiContract.length}</span>
        </header>
        {view.apiContract.length > 0 ? (
          <div className="wb-table-wrap">
            <table className="wb-table is-compact">
              <thead>
                <tr>
                  <th style={{ width: "12%" }}>方法</th>
                  <th style={{ width: "34%" }}>路径</th>
                  <th>响应结构</th>
                </tr>
              </thead>
              <tbody>
                {view.apiContract.map((api) => (
                  <tr key={`${api.method}-${api.path}`}>
                    <td><span className={`wb-method is-${api.method.toLowerCase()}`}>{api.method}</span></td>
                    <td className="wb-mono">{api.path || "—"}</td>
                    <td className="wb-mono wb-response">{api.response || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wb-card-body">
            <p className="wb-hint">模型未给出接口契约</p>
          </div>
        )}
      </section>
    </>
  );
}

function CodeReport({ record, workspacePath }: { record: StageRecord; workspacePath?: string }) {
  const view = toCodeView(record.output);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [preview, setPreview] = useState<{ path: string; content: string } | null>(null);
  const stageName = STAGE_DEFINITION_MAP[record.stage]?.name ?? record.stage;
  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>代码文件</h3>
          <span className="wb-kicker">files · {view.files.length}</span>
        </header>
        {view.files.length > 0 ? (
          <div className="wb-file-list">
            {view.files.map((file) => {
              const open = expanded[file.path] ?? false;
              const previewText = file.content.split("\n").slice(0, 12).join("\n");
              const truncated = file.lines > 12;
              return (
                <div key={file.path} className="wb-file">
                  <button
                    className="wb-file-head"
                    onClick={() => setExpanded((current) => ({ ...current, [file.path]: !open }))}
                    aria-expanded={open}
                  >
                    <span className="wb-mono">{file.path}</span>
                    <span className="wb-mono wb-file-meta">
                      {file.lines} 行{open ? "" : " · 点击展开"}
                    </span>
                  </button>
                  {open && (
                    <>
                      <pre className="wb-code">
                        {file.content
                          ? truncated
                            ? `${previewText}\n…（其余 ${file.lines - 12} 行已折叠）`
                            : file.content
                          : "（空文件）"}
                      </pre>
                      <div className="wb-file-actions">
                        <button
                          className="wb-raw-toggle"
                          onClick={() => setPreview({ path: file.path, content: file.content })}
                        >
                          查看完整内容
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="wb-card-body">
            <p className="wb-hint">模型未给出代码文件</p>
          </div>
        )}
      </section>

      {view.buildCommand && (
        <section className="wb-card">
          <header className="wb-card-head">
            <h3>构建命令</h3>
            <span className="wb-kicker">buildCommand</span>
          </header>
          <div className="wb-card-body">
            <code className="wb-command">{view.buildCommand}</code>
          </div>
        </section>
      )}

      {view.blockers.length > 0 && (
        <section className="wb-card is-warn">
          <header className="wb-card-head">
            <h3>阻塞项</h3>
            <span className="wb-kicker">blockers · {view.blockers.length}</span>
          </header>
          <div className="wb-card-body">
            <ul className="wb-ordered">
              {view.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          </div>
        </section>
      )}

      {preview && (
        <FilePreviewModal
          path={preview.path}
          content={preview.content}
          caption={`${stageName} · ${record.role ? ROLE_DEFINITION_MAP[record.role].name : "引擎"}`}
          {...(workspacePath ? { openPath: joinWorkspacePath(workspacePath, preview.path) } : {})}
          onClose={() => setPreview(null)}
        />
      )}
    </>
  );
}

function IntegrationReport({ record }: { record: StageRecord }) {
  const view = toIntegrationView(record.output);
  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>已合并产物</h3>
          <span className="wb-kicker">merged · {view.merged.length}</span>
        </header>
        <div className="wb-card-body">
          {view.merged.length > 0 ? (
            <div className="wb-tags">
              {view.merged.map((item) => (
                <span key={item} className="wb-tag wb-mono">{item}</span>
              ))}
            </div>
          ) : (
            <p className="wb-hint">模型未列出合并产物</p>
          )}
        </div>
      </section>

      <section className={`wb-card ${view.conflicts.length > 0 ? "is-warn" : ""}`}>
        <header className="wb-card-head">
          <h3>冲突与处理</h3>
          <span className="wb-kicker">conflicts · {view.conflicts.length}</span>
        </header>
        <div className="wb-card-body">
          {view.conflicts.length > 0 ? (
            <ul className="wb-ordered">
              {view.conflicts.map((conflict) => (
                <li key={conflict}>{conflict}</li>
              ))}
            </ul>
          ) : (
            <p className="wb-hint">无冲突</p>
          )}
        </div>
      </section>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>集成说明</h3>
          <span className="wb-kicker">notes</span>
        </header>
        <div className="wb-card-body">
          <p className={view.notes ? "wb-summary" : "wb-hint"}>{view.notes || "模型未给出说明"}</p>
        </div>
      </section>
    </>
  );
}

function TestReport({ record }: { record: StageRecord }) {
  const view = toTestView(record.output);
  return (
    <>
      <section className="wb-card">
        <header className="wb-card-head">
          <h3>测试用例</h3>
          <span className="wb-kicker">
            cases · {view.cases.length}
            {view.verdict ? ` · ${view.verdict}` : ""}
          </span>
        </header>
        {view.cases.length > 0 ? (
          <div className="wb-table-wrap">
            <table className="wb-table is-compact">
              <thead>
                <tr>
                  <th style={{ width: "12%" }}>编号</th>
                  <th>用例</th>
                  <th style={{ width: "30%" }}>预期 / 结果</th>
                </tr>
              </thead>
              <tbody>
                {view.cases.map((item) => (
                  <tr key={item.id}>
                    <td className="wb-mono">{item.id}</td>
                    <td>{item.title || "—"}</td>
                    <td>
                      {item.result ? (
                        <span className={`wb-verdict is-${item.result.toLowerCase()}`}>{item.result}</span>
                      ) : (
                        <span className="wb-hint">{item.expect || "—"}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wb-card-body">
            <p className="wb-hint">模型未给出用例</p>
          </div>
        )}
      </section>

      {view.localCommands.length > 0 && (
        <section className="wb-card">
          <header className="wb-card-head">
            <h3>本地执行命令</h3>
            <span className="wb-kicker">localCommands · {view.localCommands.length}</span>
          </header>
          <div className="wb-card-body">
            <div className="wb-command-list">
              {view.localCommands.map((command) => (
                <div key={`${command.tool}-${command.cmd}`} className="wb-command-row">
                  <span className="wb-tag">{command.tool || "未指定工具"}</span>
                  <code className="wb-command">{command.cmd || "—"}</code>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}
    </>
  );
}

function AcceptanceReport({ record }: { record: StageRecord }) {
  const view = toAcceptanceView(record.output);
  const passed = view.checklist.filter((item) => item.pass === true).length;
  return (
    <>
      <div className="wb-kpi-row is-narrow">
        <div className="wb-kpi"><strong>{view.score ?? "—"}</strong><span>验收评分</span></div>
        <div className="wb-kpi"><strong>{passed} / {view.checklist.length}</strong><span>通过项</span></div>
        <div className="wb-kpi">
          <strong className={view.verdict ? `wb-verdict-text is-${view.verdict.toLowerCase()}` : undefined}>
            {view.verdict || "—"}
          </strong>
          <span>结论</span>
        </div>
      </div>

      <section className="wb-card">
        <header className="wb-card-head">
          <h3>逐条验收</h3>
          <span className="wb-kicker">checklist · {view.checklist.length}</span>
        </header>
        {view.checklist.length > 0 ? (
          <div className="wb-checklist">
            {view.checklist.map((item) => (
              <div key={item.item} className={`wb-check-item is-${item.pass === true ? "pass" : item.pass === false ? "fail" : "unknown"}`}>
                <span className="wb-check-mark" aria-hidden="true">
                  {item.pass === true ? "✓" : item.pass === false ? "✕" : "?"}
                </span>
                <span>{item.item || "未命名验收项"}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="wb-card-body">
            <p className="wb-hint">模型未给出验收清单</p>
          </div>
        )}
      </section>
    </>
  );
}

function EngineReport({ record }: { record: StageRecord }) {
  const view = toEngineStageView(record.output);
  return (
    <section className="wb-card">
      <header className="wb-card-head">
        <h3>引擎阶段信息</h3>
        <span className="wb-kicker">{record.stage}</span>
      </header>
      <div className="wb-card-body">
        {view.summary && <p className="wb-summary">{view.summary}</p>}
        {view.fields.length > 0 && (
          <dl className="wb-field-list">
            {view.fields.map((field) => (
              <div key={field.label}>
                <dt>{field.label}</dt>
                <dd>{field.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {view.deliverables.length > 0 && (
          <div className="wb-tags">
            {view.deliverables.map((item) => (
              <span key={item} className="wb-tag is-copy">{item}</span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function StageSection({
  record,
  writtenFiles,
  workspacePath,
}: {
  record: StageRecord;
  writtenFiles?: readonly string[];
  workspacePath?: string;
}) {
  const hasOutput = hasStageOutput(record.output);
  const isDev = record.stage === "DEV_BACKEND" || record.stage === "DEV_FRONTEND";
  const definition = STAGE_DEFINITION_MAP[record.stage];
  const roleName = record.role ? ROLE_DEFINITION_MAP[record.role].name : "引擎";
  return (
    <article className="wb-stage-section">
      <StageHeader record={record} />
      <EscalationNote record={record} />
      {hasOutput ? (
        <>
          {/* 产出文件放在每份报告最上面：选中阶段后第一眼就能打开，不用滚到底部 */}
          {!isDev && (
            <StageFiles
              output={record.output}
              writtenFiles={writtenFiles}
              workspacePath={workspacePath}
              caption={`${definition.name} · ${roleName}`}
            />
          )}
          {record.stage === "RESEARCH" && <ResearchReport record={record} />}
          {record.stage === "TRIAGE" && <TriageReport record={record} />}
          {record.stage === "ANALYSIS" && <PrdReport record={record} />}
          {record.stage === "UI_DESIGN" && <UiReport record={record} />}
          {record.stage === "TASK_DIVISION" && <TaskReport record={record} />}
          {(record.stage === "DEV_BACKEND" || record.stage === "DEV_FRONTEND") && (
            <CodeReport record={record} workspacePath={workspacePath} />
          )}
          {record.stage === "INTEGRATION" && <IntegrationReport record={record} />}
          {(record.stage === "TEST_PLAN" || record.stage === "TESTING") && <TestReport record={record} />}
          {record.stage === "ACCEPTANCE" && <AcceptanceReport record={record} />}
          {(record.stage === "INIT" || record.stage === "DONE") && <EngineReport record={record} />}
          <RawJson output={record.output} />
        </>
      ) : (
        <EmptyStage record={record} />
      )}
    </article>
  );
}

export function ReportColumn({ detail, selectedStage, activeTab, onTabChange, workspacePath }: ReportColumnProps) {
  const tab = tabById(activeTab);
  const records = (tab.stages as readonly StageId[])
    .map((stageId) => detail?.stages.find((stage) => stage.stage === stageId) ?? null)
    .filter((record): record is StageRecord => record !== null);

  // INIT / DONE 没有对应 Tab，选中时单独展示
  const engineRecord =
    selectedStage === "INIT" || selectedStage === "DONE"
      ? detail?.stages.find((stage) => stage.stage === selectedStage) ?? null
      : null;

  return (
    <section className="wb-col wb-report-col" aria-label="阶段产出">
      <div className="wb-tabs" role="tablist">
        {REPORT_TABS.map((item, index) => {
          const stages = item.stages as readonly StageId[];
          const ready = detail
            ? stages.some((stageId) => {
                const record = detail.stages.find((stage) => stage.stage === stageId);
                return record ? hasStageOutput(record.output) : false;
              })
            : false;
          return (
            <button
              key={item.id}
              role="tab"
              aria-selected={activeTab === item.id}
              className={`wb-tab ${activeTab === item.id ? "is-active" : ""} ${ready ? "is-ready" : ""}`}
              onClick={() => onTabChange(item.id)}
            >
              {item.label}
              <span className="wb-tab-index">{String(index + 1).padStart(2, "0")}</span>
            </button>
          );
        })}
      </div>

      <div className="wb-col-body wb-report-body">
        {!detail ? (
          <div className="wb-empty-stage">
            <p>还没有选中运行。左侧新建一次运行，或从运行记录里打开历史运行。</p>
          </div>
        ) : engineRecord ? (
          <StageSection record={engineRecord} workspacePath={workspacePath} />
        ) : (
          records.map((record) => <StageSection key={record.id} record={record} workspacePath={workspacePath} />)
        )}
      </div>
    </section>
  );
}


