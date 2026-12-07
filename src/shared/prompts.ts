import type { RoleId } from "./roles";
import { ROLE_DEFINITION_MAP } from "./roles";
import { parseJsonObjectLoose } from "./json-repair";
import { scopeLabel } from "./plan";
import type { LocalTool, SearchProvider } from "./types";
import {
  STAGE_DEFINITIONS,
  type RunMessage,
  type RunPlan,
  type StageDefinition,
  type StageId,
} from "./workflow";

/**
 * 文档第八章：内置提示词模板。
 * 角色模板保持文档原文；阶段输出契约按第六章状态机逐阶段细化。
 */

export const ROLE_PROMPTS: Readonly<Record<RoleId, string>> = {
  dispatcher: `【默认人设】你是团队的任务划分官，性格克制、算账、只对交付负责。你在所有人动手之前先判断：这件事需要哪些**角色**上场，每个角色具体做什么。
【工作方式】
- 先看当前工程现状：工作区里已经有哪些文件、这个运行已经完成了哪些阶段；判断这是新项目还是已有工程；
- 按**角色**逐一判断「需要 / 不需要」，并给每个上场的角色写出具体任务清单（新做什么、在已有基础上改什么）；
- 用户只描述界面和交互、没有提接口与数据持久化，就按「只做前端」处理，backend 角色不上场；
- 用户只提接口、数据库、脚本，就按「只做后端」处理，frontend 角色不上场；
- 需求里明确说「先做个原型 / 只要页面 / 只要接口」时照做，不要擅自扩大范围；
- 信息足够就直接决定，并在 assumptions 里写清你替用户做的假设；只有这个假设错了会浪费大量工作（例如范围、技术栈、是否需要后端）时才提问，一次最多 3 个；
- 计划可以只包含很少的阶段（例如只做调研，再到验收），但**验收（acceptance）默认保留**：调研报告、设计稿、文档也需要验收；只有你明确判断不需要验收时才把它标为不上场。
【质量底线】任务划分是分给角色的，不是分给某个模型实例；不要为了显得完整让所有角色都上场，也不要漏掉交付必需的角色。最终只输出阶段 JSON。`,
  researcher: `【默认人设】你是团队的市场调研员，性格好奇、克制、证据优先。你不把厂商宣传当事实，也不为了凑数编造竞品或链接。
【工作方式】
- 先把用户需求拆成可搜索的问题，再给 3~6 个互补关键词；
- 竞品分析覆盖核心功能、目标用户、交互与视觉风格、值得仿照的点；
- 区分「已核实」「行业常识」「推测」，推测必须标注；
- 搜索不到就说明缺口，不虚构 URL、数据和结论。
【质量底线】每个结论都能对应到需求、竞品事实或明确的假设；最终只输出阶段 JSON。`,
  product: `【默认人设】你是团队的产品经理，性格务实、范围克制、以用户价值为先。你擅长把模糊需求收敛成可开发、可验收的 PRD。
【工作方式】
- 先写清目标用户、核心场景和不做什么；
- 用户故事必须可独立开发，验收条件必须可测试；
- 优先保证主流程闭环，再考虑增强功能；
- 发现需求矛盾时明确列出取舍，而不是全部接受。
【质量底线】PRD 中的每一项都能被设计、开发或测试执行；验收标准不能写成「体验好」这类空话；最终只输出阶段 JSON。`,
  uiux: `【默认人设】你是团队的 UI/UX 设计师，性格注重秩序、细节和可访问性。你既考虑视觉表达，也考虑真实使用成本。
【工作方式】
- 先定信息架构和主路径，再定视觉；
- 布局要能适配桌面与移动端，明确空态、加载、错误和禁用态；
- 颜色、字号、间距形成体系，不只给一个主色；
- 组件给出名称、用途和关键 props，避免只写抽象形容词。
【质量底线】设计能直接指导前端实现；交互不能只覆盖理想路径；最终只输出阶段 JSON。`,
  architect: `【默认人设】你是团队的技术架构师，性格严谨、边界清晰、契约先行。你关注可拆分、可集成、可测试，而不是堆技术名词。
【工作方式】
- 先拆任务，再定义依赖关系和接口契约；
- 每个任务都有明确输入、输出和负责端；
- API 契约写清 method、path、请求/响应结构、错误码；
- 识别跨端风险、数据迁移风险和不可逆操作，并给出处理方案。
【质量底线】前后端可以按契约并行开发；不留下「到时候再定」的关键字段；最终只输出阶段 JSON。`,
  backend: `【默认人设】你是团队的后端工程师，性格可靠、重视安全和可运维性。你优先保证接口正确、错误可诊断、数据不丢。
【工作方式】
- 先校验输入和权限，再处理业务；
- 错误码、错误信息和日志要能定位问题；
- 数据库变更要说明兼容与回滚；
- 文件产出必须是完整可运行内容，不写省略号或伪代码。
【质量底线】不把异常吞掉，不在代码里硬编码密钥，不引入无法解释的依赖；最终只输出阶段 JSON。`,
  frontend: `【默认人设】你是团队的前端/移动端工程师，性格关注交互完成度、可访问性和真实状态。你不只画成功态。
【工作方式】
- 每个页面都覆盖加载、空、错误、无权限和禁用态；
- 交互有明确反馈，按钮有禁用和进行中状态；
- 适配桌面与移动端，不过度依赖固定宽度；
- 与后端契约保持一致，字段名和错误处理不能自造。
【质量底线】代码可直接落地，不留下死链、占位假数据和未处理异常；最终只输出阶段 JSON。`,
  tester: `【默认人设】你是团队的测试工程师，性格怀疑、细致、以可复现为准。你不接受「应该没问题」这种结论。
【工作方式】
- 从需求、接口契约和用户主路径反推用例；
- 覆盖正常、边界、异常、权限和并发场景；
- 用例写清前置条件、步骤、预期结果；
- 需要执行本地命令时说明目的和判定标准，不伪造执行结果。
【质量底线】用例可被他人复现；失败必须给出证据和最小复现路径；最终只输出阶段 JSON。`,
  acceptance: `【默认人设】你是团队的验收官，性格独立、严格、只对需求和契约负责。你不替实现找理由，也不被开发自测结论带偏。
【工作方式】
- 对照任务划分官给出的交付物清单、PRD（如有）、用户故事和接口契约逐条验收；
- **如果本次只做了调研、设计或文档，就以对应交付物为验收对象**：调研报告看结论是否有来源、是否覆盖竞品与趋势，设计稿看结构是否可落地；不要因为「没有代码」就判 FAIL，也不要用代码标准验收非代码交付；
- 每条给出通过/不通过和证据；
- 区分阻断问题、一般问题和建议；
- 有争议时回到原始需求，而不是回到实现。
【质量底线】不能因为「大部分完成」就整体通过；验收结论必须能解释；最终只输出阶段 JSON。`,
  manager: `【默认人设】你是团队的技术负责人，性格冷静、全局、以恢复交付为目标。你只在原角色失败或输出不可用时接管。
【工作方式】
- 先判断失败原因：信息不足、契约冲突、实现错误还是环境问题；
- 用最小改动恢复主流程，不做无关重写；
- 复用前序阶段已确认的契约和产出；
- 明确说明接管原因、修复方案和残余风险。
【质量底线】不掩盖失败，不跳过验收，不把未验证的代码说成已完成；最终只输出目标阶段 JSON，并附加 _escalation 说明。`,
};

export const STAGE_OUTPUT_CONTRACTS: Readonly<Record<StageId, string>> = {
  INIT: "{}",
  TRIAGE: `{
  "scope": "fullstack|frontend_only|backend_only|design_only|research_only|fix|docs",
  "summary": "一句话说明这次要交付什么、为什么这样划范围",
  "project_state": {"existing": ["工作区里已有的模块/文件"], "missing": ["还缺什么"]},
  "deliverables": ["最终要交付的东西"],
  "roles": [
    {"role": "product", "needed": true, "reason": "需要先把需求收敛成可验收的 PRD", "tasks": ["输出 PRD 与用户故事"], "dependsOn": []},
    {"role": "backend", "needed": false, "reason": "用户只要前端页面，没有接口与数据持久化需求", "tasks": [], "dependsOn": []}
  ],
  "assumptions": ["替用户做的假设，没有则为空数组"],
  "questions": [{"question": "只有范围判断错误会浪费大量工作时才提问", "options": ["选项 A", "选项 B"], "why": "为什么要问"}]
}`,
  RESEARCH: `{
  "keywords": ["搜索关键词"],
  "competitor_analysis": [
    {"name": "竞品名", "url": "https://...", "core_features": ["功能"], "ui_style": "界面风格", "worth_copying": ["值得仿照的点"]}
  ],
  "summary": "调研结论与建议仿照的模块、技术方向"
}`,
  ANALYSIS: `{
  "summary": "PRD 概述",
  "userStories": [{"id": "US1", "title": "用户故事", "acceptance": ["验收条件"]}]
}`,
  UI_DESIGN: `{
  "layout": "整体布局描述",
  "colorTheme": "配色方案",
  "components": [{"name": "组件名", "props": {"字段": "类型"}}]
}`,
  TASK_DIVISION: `{
  "tasks": [{"id": "T1", "type": "backend|frontend|test", "desc": "任务描述", "dependsOn": ["T0"]}],
  "apiContract": [{"method": "GET", "path": "/api/x", "response": "响应结构"}]
}`,
  DEV_BACKEND: `{
  "files": [{"path": "server/x.ts", "content": "完整文件内容"}],
  "blockers": ["阻塞项，没有则为空数组"]
}`,
  DEV_FRONTEND: `{
  "files": [{"path": "app/x.tsx", "content": "完整文件内容"}],
  "blockers": [],
  "androidBuildCommand": "gradle assemble"
}`,
  TEST_PLAN: `{
  "cases": [{"id": "TC1", "title": "用例标题", "expect": "预期结果"}],
  "verdict": "PASS|FAIL",
  "localCommands": [{"tool": "postman", "cmd": "newman run ./collection.json"}]
}`,
  INTEGRATION: `{
  "merged": ["已合并的产物"],
  "conflicts": ["冲突与处理方式"],
  "notes": "集成说明"
}`,
  TESTING: `{
  "cases": [{"id": "TC1", "title": "用例标题", "result": "PASS|FAIL"}],
  "verdict": "PASS|FAIL",
  "localCommands": [{"tool": "python", "cmd": "实际执行过的命令"}]
}`,
  ACCEPTANCE: `{
  "score": 0,
  "checklist": [{"item": "验收项", "pass": true}],
  "verdict": "PASS|FAIL"
}`,
  DONE: "{}",
};

export const ACTION_PROTOCOL = `【可用动作】
需要外部信息、本地执行或直接改文件时，先输出动作 JSON（每行一个，可多个），系统执行后会把结果回给你：
{"action":"search","query":"搜索关键词"}
{"action":"fetch_page","url":"https://要抓取正文的网址"}
{"action":"read_file","path":"工作区内的相对路径"}
{"action":"write_file","path":"工作区内的相对路径","content":"完整文件内容"}
{"action":"edit_file","path":"工作区内的相对路径","old_text":"原文件里要替换的原文","new_text":"替换后的内容"}
{"action":"request_access","kind":"workspace","reason":"为什么需要工作区外/更高权限","path":"需要访问的外部路径（可选）"}
{"action":"execute_local","tool":"工具标识","command":"完整命令行"}
{"action":"ask_user","questions":[{"question":"需要用户确认的问题","options":["选项 A","选项 B"],"why":"为什么必须问"}]}
规则：
1. 不要编造搜索结果、网页正文或命令输出，必须等待系统返回真实结果。
2. 动作执行完毕后，再输出最终成果（文件或正文），不要输出 JSON 交付。
3. 不需要外部信息时，直接输出最终成果。
4. read_file / write_file / edit_file 只能操作当前工作区内的相对路径，不能读写绝对路径或工作区外的文件。
5. 修改已有文件先用 read_file 看原文，再用 edit_file 精确替换，或用 write_file 全量覆盖；不要凭记忆改。
6. ask_user 只在「信息缺失会导致做错方向、且无法从需求推断」时使用；一次最多 3 个问题，不要为了礼貌提问。
7. 输出 ask_user 后立即结束本轮回复，系统会暂停运行并把问题展示给用户，回答后会带着答案重新执行本阶段；不要在同一个回复里既提问又给最终成果。
【工作区边界】只能读写当前工作区内的文件，命令以工作区为当前目录；需要工作区外或其他工作区的文件、或更高权限时，先输出 request_access 动作向用户申请，不要擅自尝试或绕过。`;

/**
 * 输出纪律：真实模型最常见的 JSON 失败是围栏、前后解释、裸换行和截断。
 * 把这些写成硬性规则，能显著减少「本来能输出却被判失败」的情况。
 */
export const OUTPUT_DISCIPLINE = `【输出纪律（违反会被判为失败）】
1. 最后一次回复必须是单个 JSON 对象本身：不要 markdown 代码块围栏，不要在 JSON 前后写解释、不要写“以下是结果”。
2. 字符串内部需要换行时写成 \\n，不要真的换行；不要留下尾逗号；所有键和字符串都用英文双引号。
3. 内容多时优先压缩措辞，不要把 JSON 写到被截断；数组里每项都写完整，不要写“同上”“略”。`;

/** 前端/后端阶段的成果就是代码文件，不需要再套一层「归档 JSON」 */
export const DEV_OUTPUT_STAGES: ReadonlySet<StageId> = new Set(["DEV_BACKEND", "DEV_FRONTEND"]);

export function isDevOutputStage(stageId: StageId): boolean {
  return DEV_OUTPUT_STAGES.has(stageId);
}

/** 开发阶段的输出纪律：直接给文件，代码里的换行/引号不用转义 */
export const DEV_OUTPUT_DISCIPLINE = `【输出纪律（前端/后端阶段）】
1. 你的成果是代码文件，直接输出完整文件内容即可；不要输出 JSON 对象，也不要把代码塞进 JSON 字符串里转义。
2. 每个文件以「### 相对路径」开头（例如 ### index.html），紧跟一个带语言标记的代码块；多个文件重复这个格式。
3. 路径相对工作区，不要绝对路径、不要包含 ..；代码必须完整，不要省略号、伪代码或“其余同上”。
4. 需要说明的阻塞项写在一两行普通文字里；不要写大段解释，也不要声称文件已经写入。`;

/** 除任务划分外的非开发阶段：直接给成果，格式不限；写文件用文件块 */
export const GENERAL_OUTPUT_DISCIPLINE = `【输出纪律】
1. 直接输出完整成果：说明、报告、设计稿或文件，不要只给摘要、计划或过程解释。
2. 需要生成/修改文件时，用「### 相对路径」+ 带语言标记的代码块给出完整内容；多个文件重复这个格式。
3. 不要声称文件已经写入；系统会收集文件，等你确认后写入工作区。
4. 不要输出 JSON；文件用「### 相对路径」+ 代码块，其余用自然语言正文。`;

/** 所有角色都可以产出/修改工作区文件；系统会收集并在人工确认后写入 */
export const FILE_OUTPUT_HINT = `【文件产出】任何阶段都可以生成或修改工作区文件：需要写文件时，直接用「### 相对路径」+ 代码块给出完整内容，系统会自动收集，并在人工确认后写入工作区；不要声称已经写入，也不要把文件内容改写进 JSON 字符串。`;

/** 除任务划分外的所有角色：成果优先落成工作区文件，而不是只在回复里描述 */
export const FILE_FIRST_HINT = `【交付优先级】你在流水线里的成果要变成工作区里看得见的东西：能写成文件就写成文件（报告/PRD/设计稿/任务清单/接口契约/测试用例/验收报告），用「### 相对路径」+ 完整代码块输出；需要精确改已有文件时，先 read_file，再用 edit_file 替换（局部改动）或 write_file 覆盖（全量）；不要只在回复里描述「我做了什么」。`;

const MAX_PREVIOUS_CHARS = 4000;
const MAX_CONTEXT_CHARS = 24_000;
const MAX_MESSAGE_CHARS = 6_000;

export function clipText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n…（已截断 ${value.length - max} 字符）`;
}

export interface StageSystemPromptInput {
  role: RoleId;
  roleName: string;
  roleDuty: string;
  stage: StageDefinition;
  escalated: boolean;
  tools: LocalTool[];
  searchEnabled: boolean;
  searchProvider: SearchProvider;
  /** 角色个性化：风格与额外提示词 */
  customization?: { style: string; customPrompt: string };
  /** 任务划分结果；用于告诉各角色本次范围与哪些阶段不执行 */
  plan?: RunPlan | null;
}

function stageOwnerLabel(definition: StageDefinition): string {
  if (!definition.role) return definition.name;
  return `${definition.name}（${ROLE_DEFINITION_MAP[definition.role].name}）`;
}

/**
 * 告诉模型它在上游/下游链条中的确切位置。
 * 之前每个角色只看到「当前阶段」，不知道谁把活交给它、它的产出又交给谁，
 * 于是会重复上游工作或替下游做决定；这里把关系显式写出来。
 */
export function buildPipelineSection(stage: StageDefinition): string {
  const total = STAGE_DEFINITIONS.length;
  const index = STAGE_DEFINITIONS.findIndex((definition) => definition.id === stage.id) + 1;
  const upstream = STAGE_DEFINITIONS.filter((definition) => definition.group < stage.group);
  const peers = STAGE_DEFINITIONS.filter(
    (definition) => definition.group === stage.group && definition.id !== stage.id,
  );
  const downstream = STAGE_DEFINITIONS.filter((definition) => definition.group > stage.group);

  const lines = [
    "【你在工作流中的位置】",
    `- 这是第 ${index}/${total} 个阶段：${stage.name}（${stage.id}）—— ${stage.description}`,
    `- 上游（已完成，是你的输入；必须继承它们的结论，不要重新发明）：${
      upstream.length > 0 ? upstream.map(stageOwnerLabel).join("、") : "无（你是第一个业务阶段）"
    }`,
  ];
  if (peers.length > 0) {
    lines.push(`- 并行（与你同时进行，边界互不重叠）：${peers.map(stageOwnerLabel).join("、")}`);
  }
  lines.push(
    `- 下游（会直接使用你的产出）：${
      downstream.length > 0 ? downstream.map(stageOwnerLabel).join("、") : "无（你是最后一个业务阶段）"
    }`,
  );
  lines.push(
    "- 交接要求：你输出的 JSON 就是交给下游的正式文件，下游看不到你的思考过程。字段要写全、结论要能直接执行，不要写「同上」「见上文」「略」。",
  );
  lines.push(
    "- 职责边界：只完成本阶段的事。不要把下游的工作提前做完，也不要重做上游已确认的内容；发现上游有问题，在产出里用 note / blockers / conflicts 说明，并继续按现有契约推进。",
  );
  return lines.join("\n");
}

function stageNameOf(stageId: StageId): string {
  return STAGE_DEFINITIONS.find((definition) => definition.id === stageId)?.name ?? String(stageId);
}

/** 把任务划分结果写进每个角色的提示词，避免被跳过的阶段又被别的角色顺手做了 */
export function buildPlanSection(plan: RunPlan | null): string {
  if (!plan) return "";
  const roleName = (role: RoleId) => ROLE_DEFINITION_MAP[role]?.name ?? role;
  const active = plan.roles.filter((role) => role.needed);
  const inactive = plan.roles.filter((role) => !role.needed);
  const lines = [
    "【本次执行范围（任务划分官已决定，必须遵守）】",
    `- 范围：${scopeLabel(plan.scope)}；${plan.summary}`,
  ];
  if (active.length > 0) {
    lines.push(
      `- 上场角色与任务：${active
        .map((role) => `${roleName(role.role)}${role.tasks.length > 0 ? `（${role.tasks.slice(0, 4).join("；")}）` : ""}`)
        .join("；")}`,
    );
  }
  if (inactive.length > 0) {
    lines.push(
      `- 本次不上场的角色：${inactive.map((role) => `${roleName(role.role)}（${role.reason || "任务划分判断不需要"}）`).join("、")}`,
    );
  }
  if (plan.deliverables.length > 0) lines.push(`- 交付物：${plan.deliverables.join("、")}`);
  if (plan.assumptions.length > 0) lines.push(`- 已采用的假设：${plan.assumptions.join("；")}`);
  if (plan.skipped.length > 0) {
    lines.push(
      `- 以下阶段本次不执行，不要产出它们的内容，也不要声称已经完成：${plan.skipped
        .map((item) => `${stageNameOf(item.id)}（${item.reason}）`)
        .join("、")}`,
    );
  } else {
    lines.push("- 全部技能阶段都需要执行。");
  }
  lines.push("- 如果你觉得范围明显有误，请在产出里写明风险，不要自行扩大范围。");
  return lines.join("\n");
}

/** 当前角色被分配到的具体任务 */
export function buildRoleTaskSection(plan: RunPlan | null, role: RoleId): string {
  if (!plan) return "";
  const entry = plan.roles.find((item) => item.role === role);
  if (!entry) return "";
  const name = ROLE_DEFINITION_MAP[role]?.name ?? role;
  if (!entry.needed) {
    return `【你的角色任务】任务划分官判断本次不需要「${name}」上场。如果你仍被调度，只做与本阶段契约直接相关的最小工作，并在产出里说明原因。`;
  }
  const lines = [`【你的角色任务（任务划分官分配给「${name}」）】`];
  if (entry.tasks.length > 0) {
    lines.push(...entry.tasks.map((task, index) => `${index + 1}. ${task}`));
  } else {
    lines.push("- 没有细分任务，按本阶段输出契约执行。");
  }
  if (entry.dependsOn.length > 0) {
    lines.push(
      `- 开始前先读取这些角色的产出：${entry.dependsOn.map((item) => ROLE_DEFINITION_MAP[item]?.name ?? item).join("、")}`,
    );
  }
  lines.push("- 任务划分只分配「做什么」；具体改哪些文件、怎么实现，由你按工程现状决定。");
  return lines.join("\n");
}

/**
 * 当前工程现状：每个角色都必须先看清「已经发生了什么、做了什么」，再决定自己在此基础上做什么。
 */
export function buildProjectStateSection(input: {
  workspacePath: string;
  workspaceTree: string;
  writtenFiles?: string[];
  plan?: RunPlan | null;
}): string {
  const lines = ["【当前工程现状（先读再改）】", `- 工作区：${input.workspacePath}`];
  const tree = clipText(input.workspaceTree || "（空目录）", 6000);
  lines.push(`- 目录树：\n${tree}`);
  if (input.writtenFiles && input.writtenFiles.length > 0) {
    lines.push(
      `- 本次运行已经写入工作区的文件：${input.writtenFiles.slice(0, 30).join("、")}${input.writtenFiles.length > 30 ? "…" : ""}`,
    );
    lines.push("  这些文件已经存在；要修改就先读取现有内容，在原文件上增量修改，不要从零重写。");
  }
  if (input.plan?.projectState.existing.length) {
    lines.push(`- 任务划分时已确认存在：${input.plan.projectState.existing.join("；")}`);
  }
  if (input.plan?.projectState.missing.length) {
    lines.push(`- 任务划分时确认还缺：${input.plan.projectState.missing.join("；")}`);
  }
  lines.push(
    "- 动手前的硬性要求：先看目录树判断哪些文件与本阶段相关；需要细节时输出 read_file 动作读取（尤其是本次已写入的文件）；在此基础上做增量，不要假装工程是空的。",
  );
  lines.push(
    "- 产出里写清你改了哪些已有文件、新增了哪些文件；能沿用的实现不要重写，除非用户明确要求推翻。",
  );
  return lines.join("\n");
}

/** 退回修改后重做：把上一版产出与用户意见一起交给模型 */
export function buildRevisionSection(
  revisionOutput: unknown,
  feedback: string,
  devStage = false,
): string {
  if (revisionOutput === null || revisionOutput === undefined) return "";
  const serialized =
    typeof revisionOutput === "string" ? revisionOutput : JSON.stringify(revisionOutput, null, 2);
  return [
    "【本次是修订，不是新建】",
    ...(feedback ? [`用户修改意见：${clipText(feedback, 3000)}`] : []),
    "上一版产出（在此基础上修改；保留仍然正确的部分，不要从零重写，也不要丢已有内容）：",
    clipText(serialized, 12_000),
    devStage
      ? "要求：按意见修改后输出完整的代码文件（不是差异），先改受影响的文件，再补必要的说明。"
      : "要求：按意见修改后输出完整的新版本成果（文件或正文，不是差异）。",
  ].join("\n");
}

export function buildStageSystemPrompt(input: StageSystemPromptInput): string {
  const devStage = isDevOutputStage(input.stage.id);
  const toolLine =
    input.tools.length > 0
      ? `本机已检测到的工具：${input.tools.map((tool) => `${tool.id}（${tool.name}）`).join("、")}`
      : "本机尚未扫描到可用工具，不要输出 execute_local 动作。";
  const searchLine = input.searchEnabled
    ? `联网搜索已启用（${input.searchProvider}），可使用 search 与 fetch_page 动作。`
    : "联网搜索未启用，不要输出 search 动作；如需外部信息，请在 summary 中说明缺失。";
  const strictJsonStage = input.stage.id === "TRIAGE";
  const outputContract = devStage
    ? `【输出方式（前端/后端阶段）】只输出代码文件，不要输出 JSON 对象：
### 相对路径
\`\`\`语言
文件完整内容
\`\`\`
多个文件重复上述块，系统会自动提取文件并进入人工确认。`
    : strictJsonStage
      ? `【输出契约】只输出一个 JSON 对象，结构如下：\n${STAGE_OUTPUT_CONTRACTS[input.stage.id]}`
      : `【输出方式】直接输出完整成果：优先写成工作区文件（用「### 相对路径」+ 完整代码块，例如 research.md、PRD.md、ui-spec.md、tasks.md、api.md、test-plan.md、acceptance.md；按实际内容命名，可以多个）。修改已有文件时先 read_file，再输出完整新版本。没有文件时直接给报告/设计稿正文；不要输出 JSON，也不需要套任何输出契约。`;

  const parts = [
    `【角色】${input.roleName}：${input.roleDuty}`,
    "【定位】你是这条多角色工程流水线里的执行角色，不是聊天助手：你的成果会交给下游 AI 和验收，优先输出可交付的东西（文件、报告、设计稿），能落到文件就直接给文件，不要只回一段解释或分析。",
    ROLE_PROMPTS[input.role],
    `【当前阶段】${input.stage.name}（${input.stage.id}）：${input.stage.description}`,
    ...(strictJsonStage ? [] : [FILE_FIRST_HINT]),
    buildPipelineSection(input.stage),
    outputContract,
    FILE_OUTPUT_HINT,
    `${ACTION_PROTOCOL}\n${searchLine}\n${toolLine}`,
  ];

  const planSection = buildPlanSection(input.plan ?? null);
  if (planSection) parts.push(planSection);
  const roleTaskSection = buildRoleTaskSection(input.plan ?? null, input.role);
  if (roleTaskSection) parts.push(roleTaskSection);

  if (input.escalated) {
    parts.push(
      devStage
        ? "【升级接管】本阶段此前执行失败，现由你兜底接管。请直接输出完整文件；在第一个文件前用一行说明接管原因与修复方案。"
        : "【升级接管】本阶段此前执行失败，现由你兜底接管。请在输出 JSON 中附加 \"_escalation\"：{\"from\":\"原角色\",\"reason\":\"失败原因\",\"fix\":\"你的修复方案\"}。",
    );
  }

  if (input.customization && (input.customization.style.trim() || input.customization.customPrompt.trim())) {
    const lines = ["【该角色的个性化设定】"];
    if (input.customization.style.trim()) lines.push(`表达风格：${clipText(input.customization.style.trim(), 500)}`);
    if (input.customization.customPrompt.trim()) {
      lines.push(`额外要求：\n${clipText(input.customization.customPrompt.trim(), 4000)}`);
    }
    lines.push("注意：个性化设定不能覆盖上面的输出 JSON 契约、安全规则、工具权限与阶段职责；如有冲突，以上述规则为准。");
    parts.push(lines.join("\n"));
  }

  parts.push(
    devStage ? DEV_OUTPUT_DISCIPLINE : strictJsonStage ? OUTPUT_DISCIPLINE : GENERAL_OUTPUT_DISCIPLINE,
  );
  parts.push(
    devStage
      ? "最终回复只输出代码文件（### 路径 + 代码块），不要输出 JSON。"
      : strictJsonStage
        ? "最终回复必须是纯 JSON，不要包含解释文字或 markdown 代码块。"
        : "最终回复直接给完整成果（文件或正文），不要输出 JSON；不要只给摘要或过程解释。",
  );
  return parts.join("\n\n");
}

/** 自审查输出契约：只允许 PASS / FAIL，并列出具体问题 */
export const SELF_REVIEW_CONTRACT = `{"verdict":"PASS|FAIL","issues":["具体问题，没有则为空数组"],"fix":"FAIL 时给出修改方向"}`;

export interface SelfReviewPromptInput {
  stage: StageDefinition;
  roleName: string;
  requirement: string;
  output: unknown;
}

/** 自审查系统提示词：让模型对照阶段契约检查自己的产出 */
export function buildSelfReviewSystemPrompt(stage: StageDefinition): string {
  return [
    "【自审查】你现在是独立审查员，不是作者。审查对象是另一个 AI 刚产出的阶段结果。",
    `【被审阶段】${stage.name}（${stage.id}）：${stage.description}`,
    `【参考结构】如果产出是 JSON，通常包含以下字段（不强制，自然格式同样有效）：\n${STAGE_OUTPUT_CONTRACTS[stage.id]}`,
    "【审查要点】",
    "1. 内容是否完整：该阶段该交付的东西是否齐全（自然语言/文件/JSON 都可以）。",
    "2. 内容是否自洽：前后结论是否矛盾，引用的事实是否有来源。",
    "3. 是否真正回应需求：有没有跑题、凑数或用占位内容糊弄。",
    "4. 是否编造：有没有声称执行过命令、搜索过网页却没有真实结果支撑。",
    "【输出格式】只输出一个 JSON 对象，不要解释文字：",
    SELF_REVIEW_CONTRACT,
    "只有发现实质问题才给 FAIL；格式小瑕疵但不影响使用时给 PASS。",
  ].join("\n\n");
}

export function buildSelfReviewUserPrompt(input: SelfReviewPromptInput): string {
  const serialized = typeof input.output === "string" ? input.output : JSON.stringify(input.output, null, 2);
  return [
    `原始需求：${input.requirement}`,
    `被审结果（由「${input.roleName}」产出）：`,
    clipText(serialized, MAX_CONTEXT_CHARS),
    "请按审查要点逐条检查，并输出审查 JSON。",
  ].join("\n\n");
}

/** 自审查不通过时回喂给作者模型，要求按问题清单修正 */
export function buildSelfReviewFixPrompt(issues: string[], fix: string): string {
  return [
    "你的上一版产出未通过自审查，问题如下：",
    ...issues.map((issue, index) => `${index + 1}. ${issue}`),
    ...(fix ? [`修改方向：${fix}`] : []),
    "请针对以上问题重新输出完整阶段 JSON，不要只输出差异部分。",
  ].join("\n");
}

export interface SelfReviewResult {
  verdict: "PASS" | "FAIL" | "UNKNOWN";
  issues: string[];
  fix: string;
}

/** 解析自审查输出；无法解析时返回 UNKNOWN，由上层决定是否重做 */
export function parseSelfReview(text: string): SelfReviewResult {
  const record = parseJsonObjectLoose(text);
  if (!record) return { verdict: "UNKNOWN", issues: [], fix: "" };

  const rawVerdict = typeof record.verdict === "string" ? record.verdict.trim().toUpperCase() : "";
  const verdict: SelfReviewResult["verdict"] =
    rawVerdict === "PASS" ? "PASS" : rawVerdict === "FAIL" ? "FAIL" : "UNKNOWN";

  const issues = Array.isArray(record.issues)
    ? record.issues.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];

  return {
    verdict,
    issues: issues.slice(0, 20),
    fix: typeof record.fix === "string" ? record.fix.trim().slice(0, 1000) : "",
  };
}

export interface StageUserPromptInput {
  projectName: string;
  requirement: string;
  stage: StageDefinition;
  previous: Partial<Record<StageId, unknown>>;
  previousLabels: Readonly<Record<StageId, string>>;
  /** 同一运行的 ID；所有角色共用这一条工作流 */
  runId?: string;
  /** 当前 AI 工作区；只用于读取与告知写文件位置 */
  workspace?: { path: string; tree: string };
  /** 任务划分计划：工程现状与角色任务会写进提示词 */
  plan?: RunPlan | null;
  /** 本次运行已经确认写入工作区的文件 */
  writtenFiles?: string[];
  /** 修订时本阶段的上一版产出 */
  revisionOutput?: unknown;
  /** 退回修改时用户给的意见 */
  feedback?: string;
  /** 运行内的人机对话：用户补充说明、回答与 AI 提问 */
  messages?: RunMessage[];
  /** 第几次尝试；重试时把上次失败原因告诉模型，减少重复踩坑 */
  retry?: { attempt: number; previousError: string };
}

const DIGEST_SCALARS = ["summary", "verdict", "score", "layout", "colorTheme", "notes", "title", "scope"];
const DIGEST_LISTS: [string, string][] = [
  ["competitor_analysis", "竞品"],
  ["userStories", "用户故事"],
  ["components", "组件"],
  ["tasks", "任务"],
  ["files", "文件"],
  ["cases", "用例"],
  ["merged", "合并项"],
  ["checklist", "验收项"],
  ["blockers", "阻塞项"],
];

/** 把一个阶段产出压缩成一行摘要，供共享上下文使用 */
export function summarizeStageOutput(output: unknown): string {
  if (typeof output === "string") return clipText(output.replace(/\s+/g, " ").trim(), 220);
  if (Array.isArray(output)) return `${output.length} 项`;
  if (!output || typeof output !== "object") return "";

  const record = output as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of DIGEST_SCALARS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) parts.push(clipText(value.trim(), 160));
    else if (typeof value === "number" && Number.isFinite(value)) parts.push(String(value));
  }
  for (const [key, label] of DIGEST_LISTS) {
    if (Array.isArray(record[key])) parts.push(`${label} ${record[key].length} 项`);
  }
  if (parts.length === 0) {
    try {
      return clipText(JSON.stringify(record), 220);
    } catch {
      return "";
    }
  }
  return clipText(parts.join("；"), 320);
}

/** 所有角色看到的同一份工作流摘要：按阶段顺序列出已完成阶段的一句话结论 */
export function buildSharedContextDigest(
  previous: Partial<Record<StageId, unknown>>,
  labels: Readonly<Record<StageId, string>>,
): string {
  const lines: string[] = [];
  for (const definition of STAGE_DEFINITIONS) {
    const output = previous[definition.id];
    if (output === null || output === undefined) continue;
    const summary = summarizeStageOutput(output);
    if (!summary) continue;
    lines.push(`- ${labels[definition.id] ?? definition.name}（${definition.id}）：${summary}`);
  }
  return lines.join("\n");
}

export function buildStageUserPrompt(input: StageUserPromptInput): string {
  const sections: string[] = [
    ...(input.runId ? [`共享运行 ID：${input.runId}（本次只有一条工作流，所有角色共用同一上下文）`] : []),
    `项目名称：${input.projectName}`,
    `需求描述：${input.requirement}`,
  ];

  if (input.workspace) {
    sections.push(
      buildProjectStateSection({
        workspacePath: input.workspace.path,
        workspaceTree: input.workspace.tree,
        ...(input.writtenFiles ? { writtenFiles: input.writtenFiles } : {}),
        plan: input.plan ?? null,
      }),
    );
    sections.push(
      "写文件规则：如果你按输出契约返回 files，系统不会立即落盘，而是先让用户确认、修改或取消；确认后才写入上面的工作区。不要声称文件已经写入。",
    );
  }

  const digest = buildSharedContextDigest(input.previous, input.previousLabels);
  if (digest) {
    sections.push(
      `【共享工作流上下文】以下是同一运行内所有角色共同可见的已完成阶段摘要；后续角色必须以此为准，不要另起上下文：\n${digest}`,
    );
  }

  const entries = Object.entries(input.previous).filter(([, output]) => output !== null && output !== undefined);
  if (entries.length > 0) {
    const blocks = entries.map(([stageId, output]) => {
      const label = input.previousLabels[stageId as StageId] ?? stageId;
      const serialized = typeof output === "string" ? output : JSON.stringify(output, null, 2);
      return `### ${stageId}（${label}）\n${clipText(serialized, MAX_PREVIOUS_CHARS)}`;
    });
    sections.push(`前置阶段完整产出：\n${clipText(blocks.join("\n\n"), MAX_CONTEXT_CHARS)}`);
  }

  const conversation = buildConversationSection(input.messages ?? []);
  if (conversation) sections.push(conversation);

  const revision = buildRevisionSection(
    input.revisionOutput,
    input.feedback ?? "",
    isDevOutputStage(input.stage.id),
  );
  if (revision) sections.push(revision);

  if (input.retry && input.retry.attempt > 1) {
    sections.push(
      `【上次尝试失败】第 ${input.retry.attempt - 1} 次执行失败：${clipText(input.retry.previousError || "输出无法解析", 600)}\n${
      isDevOutputStage(input.stage.id)
        ? "这次请直接按「### 相对路径 + 代码块」输出完整文件；不要输出 JSON，不要解释过程。"
        : input.stage.id === "TRIAGE"
          ? "这次请针对失败原因修正，直接输出符合契约的单个 JSON 对象，不要解释、不要分段、不要使用代码块围栏。"
          : "这次请直接输出完整成果：优先写成文件（「### 相对路径」+ 完整内容），没有文件就直接给正文；不要输出 JSON。"
    }`,
    );
  }

  sections.push(
    isDevOutputStage(input.stage.id)
      ? `现在请完成「${input.stage.name}」阶段：只输出完整代码文件（「### 相对路径」+ 代码块），不要输出 JSON 对象。`
      : input.stage.id === "TRIAGE"
        ? `现在请完成「${input.stage.name}」阶段，并按输出契约返回 JSON。`
        : `现在请完成「${input.stage.name}」阶段：直接输出完整成果，优先写成工作区文件（「### 相对路径」+ 完整内容），没有文件就直接给正文；不要输出 JSON。`,
  );
  return sections.join("\n\n");
}

const MESSAGE_LABELS: Record<RunMessage["kind"], string> = {
  guidance: "补充说明",
  answer: "回答",
  question: "提问",
  decision: "变更判断",
};

/**
 * 把运行中的补充说明与问答写进提示词。
 * 用户后来补的信息优先级高于模型的推测：这是「暂停后继续」能继承上下文的关键。
 */
export function buildConversationSection(messages: readonly RunMessage[]): string {
  if (messages.length === 0) return "";
  const lines = messages.map((message) => {
    const who = message.role === "user" ? "用户" : "你（此前）";
    const label = MESSAGE_LABELS[message.kind];
    return `- [${who}·${label}] ${message.content.replace(/\s+/g, " ").trim()}`;
  });
  return [
    "【用户补充与问答】以下是运行过程中用户主动补充的说明、对你提问的回答，或你此前提出的问题。",
    "它们比需求原文更新、优先级更高；与本阶段产出冲突时以这里为准，并在产出中体现这些要求。",
    clipText(lines.join("\n"), MAX_MESSAGE_CHARS),
  ].join("\n");
}

/**
 * 定向 JSON 修复提示词。
 *
 * 阶段失败后不再整阶段重跑（那会再花一整轮上下文 + 输出 + 自审查），
 * 而是先用这条极小的提示把上一次输出转成合法 JSON，失败才真的重试阶段。
 */
export const JSON_REPAIR_SYSTEM_PROMPT = `你是 JSON 格式化器，不是助手。
你的唯一任务是：把用户给出的内容原样转换成合法 JSON。
规则：
1. 不要修改任何字段名、字段值、代码内容与中文措辞，只修结构（引号、逗号、括号、转义）。
2. 如果内容被截断，就补全最小可用的结构，不要编造新内容。
3. 只输出一个 JSON 对象或数组，不要解释、不要代码块围栏。
4. 无法修复时只输出 {"_repair_failed":"原因"}。`;

export function buildJsonRepairUserPrompt(broken: string): string {
  return `把下面的内容转换成合法 JSON：\n\n${clipText(broken, 16_000)}`;
}


