export const ROLE_IDS = [
  "dispatcher",
  "researcher",
  "product",
  "uiux",
  "architect",
  "backend",
  "frontend",
  "tester",
  "acceptance",
  "manager",
] as const;

export type RoleId = (typeof ROLE_IDS)[number];

export interface RoleDefinition {
  id: RoleId;
  name: string;
  duty: string;
  capabilities: string[];
  /** manager 为硬性必配角色，缺失时禁止运行 */
  required: boolean;
}

export const ROLE_DEFINITIONS: readonly RoleDefinition[] = [
  {
    id: "dispatcher",
    name: "任务划分官",
    duty: "判断需求范围，决定哪些阶段需要执行、哪些跳过，必要时向用户提问",
    capabilities: [],
    required: false,
  },
  {
    id: "researcher",
    name: "市场调研员",
    duty: "联网搜索、竞品功能分析、提炼“仿照”方案",
    capabilities: ["搜索 API", "Playwright 抓取"],
    required: false,
  },
  {
    id: "product",
    name: "产品经理",
    duty: "结合调研报告输出 PRD、用户故事",
    capabilities: [],
    required: false,
  },
  {
    id: "uiux",
    name: "设计师",
    duty: "设计稿分析、生成 UI 结构",
    capabilities: ["Axure RP11", "Figma", "Canva"],
    required: false,
  },
  {
    id: "architect",
    name: "架构 / 任务划分",
    duty: "拆分前后端任务、接口契约",
    capabilities: [],
    required: false,
  },
  {
    id: "backend",
    name: "后端工程师",
    duty: "实现 API / 数据层 / 业务逻辑",
    capabilities: ["PyCharm", "IDEA", "VS Code", "Postman"],
    required: false,
  },
  {
    id: "frontend",
    name: "前端 / 移动端",
    duty: "实现 UI / 交互 / 安卓打包",
    capabilities: ["HBuilderX", "Android SDK", "npm CLI"],
    required: false,
  },
  {
    id: "tester",
    name: "测试工程师",
    duty: "生成用例、执行自动化测试",
    capabilities: ["Postman", "Wireshark", "MQTTX", "Python"],
    required: false,
  },
  {
    id: "acceptance",
    name: "验收官",
    duty: "对照 PRD 逐条验收、打分",
    capabilities: [],
    required: false,
  },
  {
    id: "manager",
    name: "管理模型",
    duty: "兜底、前端开发备份、最终裁决",
    capabilities: ["全部工具", "联网搜索"],
    required: true,
  },
] as const;

export const ROLE_DEFINITION_MAP: Readonly<Record<RoleId, RoleDefinition>> = Object.fromEntries(
  ROLE_DEFINITIONS.map((definition) => [definition.id, definition]),
) as Record<RoleId, RoleDefinition>;

export function isRoleId(value: unknown): value is RoleId {
  return typeof value === "string" && (ROLE_IDS as readonly string[]).includes(value);
}

export interface RoleBinding {
  role: RoleId;
  endpointId: string | null;
  /** 绑定端点的可读描述，未绑定时为 null */
  endpointLabel: string | null;
  updatedAt: number | null;
}

export interface RoleBindingIssue {
  role: RoleId;
  /** blocking 会阻止运行；warning 仅提示 */
  level: "blocking" | "warning";
  message: string;
}

export interface RoleBindingState {
  bindings: RoleBinding[];
  issues: RoleBindingIssue[];
  managerBound: boolean;
  /** 是否存在阻止运行的问题 */
  runnable: boolean;
}

/** 单个角色的提示词与风格个性化；空字符串表示使用默认 */
export interface RoleCustomization {
  role: RoleId;
  style: string;
  customPrompt: string;
  updatedAt: number;
}
