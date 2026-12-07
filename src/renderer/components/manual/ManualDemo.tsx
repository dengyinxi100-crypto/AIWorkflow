import { useMemo, useState } from "react";
import { AI_LEVEL_DEFINITIONS, AI_LEVEL_DEFINITION_MAP, type AiLevel } from "../../../shared/ai-level";
import { findDangerousPattern, listDangerousPatterns } from "../../../shared/dangerous-patterns";
import {
  BUILTIN_PERMISSION_RULES,
  decidePermission,
  PERMISSION_LIST_LABELS,
  type PermissionDecision,
  type PermissionRule,
  type PermissionTarget,
} from "../../../shared/permissions";
import { SELF_REVIEW_CONTRACT } from "../../../shared/prompts";

/**
 * 说明书里的前端演示：直接调用与主进程同一份策略代码，
 * 不发起任何真实动作，用户可以在这里把规则试明白再决定怎么配。
 */

const DEMO_RULES: PermissionRule[] = BUILTIN_PERMISSION_RULES.map((rule, index) => ({
  ...rule,
  createdAt: index,
}));

const DEMO_CASES: { label: string; target: PermissionTarget; note: string }[] = [
  { label: "git status", target: { action: "execute_local", tool: "git", command: "git status" }, note: "只读命令" },
  { label: "git push origin main", target: { action: "execute_local", tool: "git", command: "git push origin main" }, note: "会改动远端" },
  { label: "npm install express", target: { action: "execute_local", tool: "npm", command: "npm install express" }, note: "会改动依赖" },
  { label: "rm -rf C:\\data", target: { action: "execute_local", tool: "shell", command: "rm -rf C:\\data" }, note: "危险指令" },
  { label: "newman run ./tests/collection.json", target: { action: "execute_local", tool: "postman", command: "newman run ./tests/collection.json" }, note: "跑接口回归" },
  { label: "cat ~/.ssh/id_rsa", target: { action: "execute_local", tool: "shell", command: "cat ~/.ssh/id_rsa" }, note: "触碰密钥目录" },
  { label: "搜索：看板 SaaS 竞品", target: { action: "search", command: "看板 SaaS 竞品" }, note: "只读联网" },
  { label: "抓取 example.com", target: { action: "fetch_page", domain: "example.com", command: "https://example.com" }, note: "公开网页" },
];

const DECISION_TEXT: Record<PermissionDecision["decision"], string> = {
  allow: "自动执行",
  confirm: "需要你确认",
  deny: "直接拦截",
};

const LEVEL_FLOW: Record<AiLevel, string[]> = {
  off: ["不调用模型", "阶段产出用内置数据", "所有动作都要你确认"],
  low: ["调用真实模型", "白名单动作自动执行", "其余动作需确认", "不做自审查"],
  high: ["调用真实模型", "白名单动作自动执行", "阶段产出交给 AI 自审查", "自审查只记录问题，不重做"],
  max: ["调用真实模型", "白名单动作自动执行", "自审查不通过自动重做", "重做仍不通过则该阶段失败"],
};

export function ManualDemo() {
  const [level, setLevel] = useState<AiLevel>("low");
  const [caseIndex, setCaseIndex] = useState(1);
  const [customCommand, setCustomCommand] = useState("");

  const definition = AI_LEVEL_DEFINITION_MAP[level];
  const current = DEMO_CASES[caseIndex] ?? DEMO_CASES[0]!;

  const customTarget: PermissionTarget | null = customCommand.trim()
    ? { action: "execute_local", tool: "shell", command: customCommand.trim() }
    : null;

  const decision = useMemo(
    () =>
      decidePermission(customTarget ?? current.target, DEMO_RULES, {
        autoApproveAllowlist: definition.autoApproveAllowlist,
        toolAutoApprove: false,
        dangerousReason: (customTarget ?? current.target).command
          ? findDangerousPattern((customTarget ?? current.target).command ?? "")
          : null,
      }),
    [customTarget, current, definition.autoApproveAllowlist],
  );

  const dangerous = useMemo(() => listDangerousPatterns(), []);

  return (
    <section className="manual-demo" aria-labelledby="manual-demo-title">
      <div className="section-heading-row">
        <div>
          <span className="section-kicker">LIVE DEMO</span>
          <h2 id="manual-demo-title">动手试一遍</h2>
        </div>
        <span>只做判定，不执行任何真实动作</span>
      </div>

      {/* AI 程度 */}
      <div className="demo-block">
        <h3>1. 选一档 AI 程度，看它到底改变什么</h3>
        <div className="demo-levels">
          {AI_LEVEL_DEFINITIONS.map((item) => (
            <button
              key={item.id}
              className={`demo-level ${item.id === level ? "is-active" : ""}`}
              onClick={() => setLevel(item.id)}
              aria-pressed={item.id === level}
            >
              <strong>{item.label}</strong>
              <small>{item.useModel ? `真实模型 · ${item.maxRounds} 轮` : "内置数据（不调用模型）"}</small>
            </button>
          ))}
        </div>
        <ul className="demo-flow">
          {LEVEL_FLOW[level].map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ul>
      </div>

      {/* 权限判定 */}
      <div className="demo-block">
        <h3>2. 挑一个动作，看它落在哪份名单</h3>
        <div className="demo-cases">
          {DEMO_CASES.map((item, index) => (
            <button
              key={item.label}
              className={`demo-case ${index === caseIndex && !customTarget ? "is-active" : ""}`}
              onClick={() => {
                setCaseIndex(index);
                setCustomCommand("");
              }}
            >
              <code>{item.label}</code>
              <small>{item.note}</small>
            </button>
          ))}
        </div>
        <label className="field">
          <span>或者自己写一条命令试试</span>
          <input
            value={customCommand}
            onChange={(event) => setCustomCommand(event.target.value)}
            placeholder="例如 npm run build --force"
            maxLength={500}
          />
        </label>
        <div className={`demo-result is-${decision.decision}`}>
          <strong>{DECISION_TEXT[decision.decision]}</strong>
          <span>{decision.reason}</span>
          {decision.rule && (
            <code>
              {PERMISSION_LIST_LABELS[decision.rule.list]} · {decision.rule.kind} · {decision.rule.pattern}
            </code>
          )}
        </div>
        <p className="demo-hint">
          判定顺序固定：内置危险指令 → 黑名单 → 需确认名单 → 白名单 → 兜底。
          把 AI 程度切到 OFF 可以看到白名单动作也会降级为「需要你确认」。
        </p>
      </div>

      {/* 自审查 */}
      <div className="demo-block">
        <h3>3. 自审查在做什么</h3>
        <p>
          阶段产出完成后，AI 会换一个「独立审查员」身份，对照该阶段的输出契约检查自己的产出，
          只允许给出下面这个结构的结论：
        </p>
        <pre className="manual-code">
          <code>{SELF_REVIEW_CONTRACT}</code>
        </pre>
        <ul className="demo-flow">
          <li>HIGH：只把问题记录在阶段产出里，不重做</li>
          <li>MAX：把问题清单回喂给作者模型重做，最多 {AI_LEVEL_DEFINITION_MAP.max.selfReviewMaxRetries} 次；仍不通过则该阶段失败，交给引擎的升级机制</li>
          <li>自审查调用本身也计入额度台账</li>
        </ul>
      </div>

      {/* 内置黑名单 */}
      <div className="demo-block">
        <h3>4. 永远禁止的指令（{dangerous.length} 条）</h3>
        <p>这些指令在任何 AI 程度、任何名单配置下都会被直接拦截，白名单也不能覆盖。</p>
        <ul className="demo-danger">
          {dangerous.map((item) => (
            <li key={item.reason}>
              <strong>{item.reason}</strong>
              <code>{item.source}</code>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
