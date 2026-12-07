import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AI_LEVEL_DEFINITIONS,
  AI_LEVEL_DEFINITION_MAP,
  type AiLevel,
} from "../../shared/ai-level";
import {
  PERMISSION_KIND_LABELS,
  PERMISSION_KINDS,
  PERMISSION_LIST_LABELS,
  PERMISSION_LISTS,
  type PermissionDecision,
  type PermissionKind,
  type PermissionList,
  type PermissionRule,
} from "../../shared/permissions";
import type { PermissionState } from "../../shared/types";

function readableError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  }
  return "操作失败，请重试";
}

const DECISION_LABELS: Record<PermissionDecision["decision"], string> = {
  allow: "自动执行",
  confirm: "需要你确认",
  deny: "直接拦截",
};

const SAMPLE_COMMANDS = [
  "git status",
  "git push origin main",
  "npm install express",
  "rm -rf C:\\data",
  "newman run ./tests/collection.json",
];

interface PermissionPanelProps {
  state: PermissionState | null;
  onStateChange(state: PermissionState): void;
}

export function PermissionPanel({ state, onStateChange }: PermissionPanelProps) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [list, setList] = useState<PermissionList>("allow");
  const [kind, setKind] = useState<PermissionKind>("command");
  const [pattern, setPattern] = useState("");
  const [note, setNote] = useState("");

  const [probeAction, setProbeAction] = useState<"execute_local" | "search" | "fetch_page">("execute_local");
  const [probeTool, setProbeTool] = useState("python");
  const [probeValue, setProbeValue] = useState("git push origin main");
  const [probeResult, setProbeResult] = useState<PermissionDecision | null>(null);

  const refresh = useCallback(async () => {
    try {
      onStateChange(await window.aiWorkflow.permissions.getState());
    } catch (caught) {
      setError(readableError(caught));
    }
  }, [onStateChange]);

  useEffect(() => {
    if (!state) void refresh();
  }, [state, refresh]);

  const rules = state?.rules ?? [];
  const grouped = useMemo(() => {
    const map = new Map<PermissionList, PermissionRule[]>();
    for (const item of PERMISSION_LISTS) map.set(item, []);
    for (const rule of rules) map.get(rule.list)?.push(rule);
    return map;
  }, [rules]);

  const run = async (action: () => Promise<PermissionState>) => {
    setBusy(true);
    setError("");
    try {
      onStateChange(await action());
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusy(false);
    }
  };

  const addRule = async () => {
    if (!pattern.trim()) {
      setError("请填写匹配模式");
      return;
    }
    await run(() =>
      window.aiWorkflow.permissions.saveRule({ list, kind, pattern: pattern.trim(), note: note.trim() }),
    );
    setPattern("");
    setNote("");
  };

  const probe = async () => {
    setError("");
    try {
      const target =
        probeAction === "execute_local"
          ? { action: probeAction, tool: probeTool, command: probeValue }
          : probeAction === "search"
            ? { action: probeAction, command: probeValue }
            : { action: probeAction, domain: probeValue };
      setProbeResult(await window.aiWorkflow.permissions.evaluate(target));
    } catch (caught) {
      setError(readableError(caught));
    }
  };

  const level = state?.aiLevel ?? "off";
  const definition = AI_LEVEL_DEFINITION_MAP[level];

  return (
    <div className="panel-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>AI 权限</h1>
        </div>
        <button className="button button-secondary header-action" onClick={() => void run(() => window.aiWorkflow.permissions.resetRules())} disabled={busy}>
          恢复内置名单
        </button>
      </header>

      {error && <div className="inline-message is-error" role="alert">{error}</div>}

      {/* AI 程度 */}
      <section className="reveal-item" aria-labelledby="level-title">
        <div className="section-heading-row">
          <div>
            <span className="section-kicker">AI LEVEL</span>
            <h2 id="level-title">AI 程度</h2>
          </div>
          <span>当前：{definition.label}</span>
        </div>
        <div className="level-grid">
          {AI_LEVEL_DEFINITIONS.map((item) => (
            <button
              key={item.id}
              className={`level-card ${item.id === level ? "is-active" : ""}`}
              onClick={() => void run(() => window.aiWorkflow.permissions.setAiLevel(item.id as AiLevel))}
              disabled={busy}
              aria-pressed={item.id === level}
            >
              <strong>{item.label}</strong>
              <span>{item.summary}</span>
              <small>
                {item.useModel ? `真实模型 · 最多 ${item.maxRounds} 轮` : "内置数据（不调用模型）"}
                {" · "}
                {item.selfReview === "off"
                  ? "不自审"
                  : item.selfReview === "record"
                    ? "自审查只记录"
                    : `自审查不通过重做 ${item.selfReviewMaxRetries} 次`}
              </small>
            </button>
          ))}
        </div>
      </section>

      {/* 判定试算 */}
      <section className="reveal-item" aria-labelledby="probe-title">
        <div className="section-heading-row">
          <div>
            <span className="section-kicker">DECISION PROBE</span>
            <h2 id="probe-title">判定试算</h2>
          </div>
          <span>只判定，不执行</span>
        </div>
        <div className="probe-grid">
          <label className="field">
            <span>动作类型</span>
            <select
              value={probeAction}
              onChange={(event) => {
                const next = event.target.value as typeof probeAction;
                setProbeAction(next);
                setProbeResult(null);
                setProbeValue(next === "fetch_page" ? "example.com" : next === "search" ? "看板 SaaS 竞品" : "git push origin main");
              }}
            >
              <option value="execute_local">本地命令</option>
              <option value="search">联网搜索</option>
              <option value="fetch_page">抓取网页</option>
            </select>
          </label>
          {probeAction === "execute_local" && (
            <label className="field">
              <span>工具标识</span>
              <input value={probeTool} onChange={(event) => setProbeTool(event.target.value)} maxLength={100} />
            </label>
          )}
          <label className="field">
            <span>{probeAction === "execute_local" ? "命令行" : probeAction === "search" ? "搜索关键词" : "域名"}</span>
            <input value={probeValue} onChange={(event) => setProbeValue(event.target.value)} maxLength={500} />
          </label>
          <div className="form-actions">
            <button className="button button-primary" onClick={() => void probe()}>判定</button>
          </div>
        </div>
        <div className="probe-samples">
          {SAMPLE_COMMANDS.map((sample) => (
            <button
              key={sample}
              className="wb-chip is-clickable"
              onClick={() => {
                setProbeAction("execute_local");
                setProbeValue(sample);
                setProbeResult(null);
              }}
            >
              {sample}
            </button>
          ))}
        </div>
        {probeResult && (
          <div className={`probe-result is-${probeResult.decision}`}>
            <strong>{DECISION_LABELS[probeResult.decision]}</strong>
            <span>{probeResult.reason}</span>
            {probeResult.rule && (
              <code>
                {PERMISSION_LIST_LABELS[probeResult.rule.list]} · {PERMISSION_KIND_LABELS[probeResult.rule.kind]} · {probeResult.rule.pattern}
              </code>
            )}
          </div>
        )}
      </section>

      {/* 新增规则 */}
      <section className="reveal-item" aria-labelledby="add-title">
        <div className="section-heading-row">
          <div>
            <span className="section-kicker">ADD RULE</span>
            <h2 id="add-title">新增规则</h2>
          </div>
          <span>支持 * 通配</span>
        </div>
        <div className="probe-grid">
          <label className="field">
            <span>名单</span>
            <select value={list} onChange={(event) => setList(event.target.value as PermissionList)}>
              {PERMISSION_LISTS.map((item) => (
                <option key={item} value={item}>{PERMISSION_LIST_LABELS[item]}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>匹配维度</span>
            <select value={kind} onChange={(event) => setKind(event.target.value as PermissionKind)}>
              {PERMISSION_KINDS.map((item) => (
                <option key={item} value={item}>{PERMISSION_KIND_LABELS[item]}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>匹配模式</span>
            <input
              value={pattern}
              onChange={(event) => setPattern(event.target.value)}
              placeholder={kind === "command" ? "npm run build*" : kind === "domain" ? "*.example.com" : kind === "tool" ? "python" : "search"}
              maxLength={200}
            />
          </label>
          <label className="field">
            <span>备注</span>
            <input value={note} onChange={(event) => setNote(event.target.value)} maxLength={200} placeholder="可选" />
          </label>
          <div className="form-actions">
            <button className="button button-primary" onClick={() => void addRule()} disabled={busy}>添加</button>
          </div>
        </div>
      </section>

      {/* 三份名单 */}
      {PERMISSION_LISTS.map((item) => (
        <section key={item} className="reveal-item" aria-labelledby={`list-${item}`}>
          <div className="section-heading-row">
            <div>
              <span className="section-kicker">{item.toUpperCase()}</span>
              <h2 id={`list-${item}`}>{PERMISSION_LIST_LABELS[item]}</h2>
            </div>
            <span>{grouped.get(item)?.length ?? 0} 条</span>
          </div>
          <div className="rule-table">
            {(grouped.get(item) ?? []).map((rule) => (
              <div key={rule.id} className={`rule-row ${rule.enabled ? "" : "is-disabled"}`}>
                <span className="rule-kind">{PERMISSION_KIND_LABELS[rule.kind]}</span>
                <div className="rule-main">
                  <code>{rule.pattern}</code>
                  {rule.note && <small>{rule.note}</small>}
                </div>
                {rule.builtin && <span className="rule-builtin">内置</span>}
                <label className="toggle-control">
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    disabled={busy}
                    onChange={() =>
                      void run(() =>
                        window.aiWorkflow.permissions.saveRule({
                          id: rule.id,
                          list: rule.list,
                          kind: rule.kind,
                          pattern: rule.pattern,
                          note: rule.note,
                          enabled: !rule.enabled,
                        }),
                      )
                    }
                  />
                  <span className="toggle-track" aria-hidden="true" />
                  <span><strong>{rule.enabled ? "生效" : "已停用"}</strong></span>
                </label>
                {!rule.builtin && (
                  <button
                    className="button button-quiet"
                    onClick={() => void run(() => window.aiWorkflow.permissions.deleteRule(rule.id))}
                    disabled={busy}
                  >
                    删除
                  </button>
                )}
              </div>
            ))}
            {(grouped.get(item) ?? []).length === 0 && (
              <div className="inline-message" role="status">该名单暂无规则。</div>
            )}
          </div>
        </section>
      ))}

      {/* 内置危险指令：永远禁止，不可用名单覆盖 */}
      <section className="reveal-item" aria-labelledby="danger-title">
        <div className="section-heading-row">
          <div>
            <span className="section-kicker">HARD DENY</span>
            <h2 id="danger-title">内置危险指令</h2>
          </div>
          <span>{state?.dangerous.length ?? 0} 条 · 不可覆盖</span>
        </div>
        <div className="rule-table">
          {(state?.dangerous ?? []).map((item) => (
            <div key={item.reason} className="rule-row is-danger">
              <span className="rule-kind">指令</span>
              <div className="rule-main">
                <strong>{item.reason}</strong>
                <code>{item.source}</code>
              </div>
              <span className="rule-builtin">永久禁止</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
