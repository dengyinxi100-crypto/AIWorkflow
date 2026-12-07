/**
 * AI 程度：控制「AI 参与工作的深度」。
 *
 * 四档含义（从保守到激进）：
 * - off  不调用任何模型，阶段产出使用内置数据；所有动作都要人工确认
 * - low  真实模型；白名单动作可自动执行；不做自审查
 * - high 真实模型；自审查只记录问题，不重做
 * - max  真实模型；自审查不通过自动重做，重做仍不通过则阶段失败
 *
 * 权限名单永远优先于 AI 程度：黑名单任何档位都拦截，需确认名单任何档位都要人工同意。
 */

export const AI_LEVEL_IDS = ["off", "low", "high", "max"] as const;

export type AiLevel = (typeof AI_LEVEL_IDS)[number];

/** 自审查强度：不审查 / 只记录 / 不通过即重做 */
export type SelfReviewMode = "off" | "record" | "enforce";

export interface AiLevelDefinition {
  id: AiLevel;
  label: string;
  /** 一句话说明这一档做了什么 */
  summary: string;
  /** 是否调用真实模型；off 使用内置数据 */
  useModel: boolean;
  /** 阶段内「模型 → 动作 → 模型」最大往返轮数 */
  maxRounds: number;
  /** 自审查强度 */
  selfReview: SelfReviewMode;
  /** 自审查不通过时最多重做几次（仅 enforce 生效） */
  selfReviewMaxRetries: number;
  /** 白名单动作是否允许跳过人工确认 */
  autoApproveAllowlist: boolean;
}

export const AI_LEVEL_DEFINITIONS: readonly AiLevelDefinition[] = [
  {
    id: "off",
    label: "OFF",
    summary: "不调用任何模型，阶段产出使用内置数据；所有动作都要你确认",
    useModel: false,
    maxRounds: 0,
    selfReview: "off",
    selfReviewMaxRetries: 0,
    autoApproveAllowlist: false,
  },
  {
    id: "low",
    label: "LOW",
    summary: "真实模型；白名单动作自动执行，其余需确认；不做自审查",
    useModel: true,
    maxRounds: 3,
    selfReview: "off",
    selfReviewMaxRetries: 0,
    autoApproveAllowlist: true,
  },
  {
    id: "high",
    label: "HIGH",
    summary: "真实模型；自审查只记录问题，不重做",
    useModel: true,
    maxRounds: 6,
    selfReview: "record",
    selfReviewMaxRetries: 0,
    autoApproveAllowlist: true,
  },
  {
    id: "max",
    label: "MAX",
    summary: "真实模型；自审查不通过自动重做，重做仍不通过则该阶段失败",
    useModel: true,
    maxRounds: 8,
    selfReview: "enforce",
    selfReviewMaxRetries: 2,
    autoApproveAllowlist: true,
  },
] as const;

export const AI_LEVEL_DEFINITION_MAP: Readonly<Record<AiLevel, AiLevelDefinition>> = Object.fromEntries(
  AI_LEVEL_DEFINITIONS.map((definition) => [definition.id, definition]),
) as Record<AiLevel, AiLevelDefinition>;

/** 默认档位：off，不调用模型，等价于原先的模拟模式，避免首次使用就意外消耗额度 */
export const DEFAULT_AI_LEVEL: AiLevel = "off";

export function isAiLevel(value: unknown): value is AiLevel {
  return typeof value === "string" && (AI_LEVEL_IDS as readonly string[]).includes(value);
}

/** off 档不调用模型，等价于原先的模拟模式 */
export function modeForAiLevel(level: AiLevel): "mock" | "real" {
  return AI_LEVEL_DEFINITION_MAP[level].useModel ? "real" : "mock";
}
