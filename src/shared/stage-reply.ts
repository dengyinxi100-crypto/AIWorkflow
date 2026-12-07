/**
 * 首页对话视图：把每个阶段的产出转成「一条 AI 回复」。
 *
 * 与 stage-view 的区别：stage-view 面向报告栏的结构化表格，
 * 这里面向对话气泡，只需要一段可读正文 + 几条要点 + 几个指标。
 * 同样做全容错解析，任何异常形状都退化为空内容而不是抛错。
 */

import {
  toAcceptanceView,
  toCodeView,
  toEngineStageView,
  toIntegrationView,
  toPrdView,
  toResearchView,
  toTaskDivisionView,
  toTestView,
  toTriageView,
  toUiDesignView,
} from "./stage-view";
import type { StageId } from "./workflow";

export interface StageReply {
  /** 一句话结论，作为气泡正文 */
  headline: string;
  /** 要点列表 */
  points: string[];
  /** 指标标签，如「竞品 3 家」 */
  metrics: string[];
  /** 是否有可展示内容 */
  hasContent: boolean;
}

const EMPTY: StageReply = { headline: "", points: [], metrics: [], hasContent: false };

function reply(headline: string, points: string[], metrics: string[]): StageReply {
  const cleanPoints = points.filter((item) => item.trim().length > 0);
  const cleanMetrics = metrics.filter((item) => item.trim().length > 0);
  return {
    headline: headline.trim(),
    points: cleanPoints,
    metrics: cleanMetrics,
    hasContent: headline.trim().length > 0 || cleanPoints.length > 0 || cleanMetrics.length > 0,
  };
}

export function toStageReply(stage: StageId, output: unknown): StageReply {
  const specific = toStageSpecificReply(stage, output);
  // 有实质标题/要点就用阶段视图；只剩「组件 0 个」这类占位指标时退回摘要
  if (specific.headline.trim() || specific.points.length > 0) return specific;
  const record = output && typeof output === "object" ? (output as Record<string, unknown>) : null;
  const summary = typeof record?.summary === "string" ? record.summary.trim() : "";
  if (!summary) return specific;
  const lines = summary
    .split(/\n+/)
    .map((line) => line.replace(/^#{1,6}\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter(Boolean);
  return reply(lines[0] ?? "", lines.slice(1, 5), []);
}

function toStageSpecificReply(stage: StageId, output: unknown): StageReply {
  if (output === null || output === undefined) return EMPTY;

  switch (stage) {
    case "TRIAGE": {
      const view = toTriageView(output);
      const needed = view.stages.filter((item) => item.needed);
      const skipped = view.stages.filter((item) => !item.needed);
      return reply(
        view.summary || `范围：${view.scopeText}`,
        [
          ...needed.slice(0, 4).map((item) => `执行：${item.name}`),
          ...skipped.slice(0, 4).map((item) => `跳过：${item.name}（${item.reason || "任务划分判断不需要"}）`),
          ...(view.assumptions.length > 0 ? [`假设：${view.assumptions[0]}`] : []),
        ],
        [`范围 ${view.scopeText}`, `执行 ${needed.length} 个阶段`, `跳过 ${skipped.length} 个阶段`],
      );
    }
    case "RESEARCH": {
      const view = toResearchView(output);
      return reply(
        view.summary,
        [
          ...view.competitors.slice(0, 3).map((item) => `${item.name}：${item.uiStyle || "未描述界面风格"}`),
          ...view.keywords.slice(0, 3).map((keyword) => `关键词：${keyword}`),
        ],
        [`竞品 ${view.competitors.length} 家`, `关键词 ${view.keywords.length} 个`, `抓取正文 ${view.excerpts.length} 篇`],
      );
    }
    case "ANALYSIS": {
      const view = toPrdView(output);
      return reply(
        view.summary,
        view.userStories.slice(0, 4).map((story) => `${story.id} ${story.title}`),
        [`用户故事 ${view.userStories.length} 条`],
      );
    }
    case "UI_DESIGN": {
      const view = toUiDesignView(output);
      return reply(
        view.layout,
        [
          ...(view.colorTheme ? [`配色：${view.colorTheme}`] : []),
          ...view.components.slice(0, 4).map((component) => `组件：${component.name}`),
        ],
        [`组件 ${view.components.length} 个`],
      );
    }
    case "TASK_DIVISION": {
      const view = toTaskDivisionView(output);
      return reply(
        `已拆分 ${view.tasks.length} 个任务，并定义 ${view.apiContract.length} 个接口契约`,
        [
          ...view.tasks.slice(0, 4).map((task) => `${task.id} [${task.type}] ${task.desc}`),
          ...view.apiContract.slice(0, 2).map((api) => `${api.method} ${api.path}`),
        ],
        [`任务 ${view.tasks.length} 个`, `接口 ${view.apiContract.length} 个`],
      );
    }
    case "DEV_BACKEND":
    case "DEV_FRONTEND": {
      const view = toCodeView(output);
      const lines = view.files.reduce((sum, file) => sum + file.lines, 0);
      return reply(
        `已产出 ${view.files.length} 个文件，共 ${lines} 行`,
        [
          ...view.files.slice(0, 4).map((file) => `${file.path}（${file.lines} 行）`),
          ...view.blockers.slice(0, 2).map((blocker) => `阻塞：${blocker}`),
          ...(view.buildCommand ? [`构建命令：${view.buildCommand}`] : []),
        ],
        [`文件 ${view.files.length} 个`, `代码 ${lines} 行`],
      );
    }
    case "TEST_PLAN": {
      const view = toTestView(output);
      return reply(
        `已生成 ${view.cases.length} 条测试用例`,
        view.cases.slice(0, 4).map((item) => `${item.id} ${item.title}`),
        [`用例 ${view.cases.length} 条`, view.verdict ? `结论 ${view.verdict}` : ""],
      );
    }
    case "INTEGRATION": {
      const view = toIntegrationView(output);
      return reply(
        view.notes,
        [
          ...view.merged.slice(0, 3).map((item) => `已合并：${item}`),
          ...view.conflicts.slice(0, 2).map((item) => `冲突：${item}`),
        ],
        [`合并产物 ${view.merged.length} 个`, `冲突 ${view.conflicts.length} 处`],
      );
    }
    case "TESTING": {
      const view = toTestView(output);
      const passed = view.cases.filter((item) => item.result === "PASS").length;
      const failed = view.cases.filter((item) => item.result === "FAIL").length;
      return reply(
        view.verdict === "PASS"
          ? `测试全部通过（${passed} / ${view.cases.length}）`
          : `测试未全部通过：通过 ${passed} 条，失败 ${failed} 条`,
        [
          ...view.cases.filter((item) => item.result === "FAIL").slice(0, 3).map((item) => `失败：${item.id} ${item.title}`),
          ...view.localCommands.slice(0, 2).map((command) => `本地执行：${command.tool} ${command.cmd}`),
        ],
        [`用例 ${view.cases.length} 条`, `通过 ${passed}`, `失败 ${failed}`],
      );
    }
    case "ACCEPTANCE": {
      const view = toAcceptanceView(output);
      const passed = view.checklist.filter((item) => item.pass === true).length;
      const failed = view.checklist.filter((item) => item.pass === false).length;
      return reply(
        view.score !== null ? `验收评分 ${view.score} 分，${view.verdict || "已出结论"}` : view.verdict,
        view.checklist.slice(0, 5).map((item) => `${item.pass === true ? "通过" : item.pass === false ? "未通过" : "待确认"}：${item.item}`),
        [`清单 ${view.checklist.length} 项`, `通过 ${passed}`, `未通过 ${failed}`],
      );
    }
    default: {
      const view = toEngineStageView(output);
      return reply(
        view.summary,
        view.deliverables.slice(0, 6),
        view.fields.slice(0, 3).map((field) => `${field.label}：${field.value}`),
      );
    }
  }
}
