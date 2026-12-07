import type { RoleId } from "../shared/roles";
import type { AskUserQuestion } from "../shared/actions";
import { PLANNABLE_STAGE_IDS } from "../shared/plan";
import type {
  RunMessage,
  StageDefinition,
  StageId,
  StageLogEvent,
  StageStreamEvent,
  WorkflowRun,
} from "../shared/workflow";

export interface StageContext {
  run: WorkflowRun;
  stage: StageDefinition;
  /** 实际执行角色；INIT 与 DONE 为 null */
  role: RoleId | null;
  /** 第几次尝试，从 1 开始 */
  attempt: number;
  escalated: boolean;
  /** 之前阶段的产出，供后续阶段引用 */
  previous: Partial<Record<StageId, unknown>>;
  /** 上一次尝试的错误，升级到 manager 时用于填写 _escalation.reason */
  previousError?: string | null;
  /** 运行内的人机对话：用户补充说明、回答与 AI 提问 */
  messages?: RunMessage[];
  /** 修订：本阶段上一版产出（退回修改后重做时带上） */
  revisionOutput?: unknown;
  /** 退回修改时用户给的修改意见 */
  feedback?: string;
  /** 运行被取消或暂停时触发，用于中断进行中的模型调用 */
  signal?: AbortSignal;
  /** 推送 token 流与动作日志 */
  emit?: (event: StageStreamEvent | StageLogEvent) => void;
}

export interface StageResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  /** 模型主动提问：引擎会暂停运行等待用户回答，不算失败、不触发升级 */
  needsInput?: boolean;
  questions?: AskUserQuestion[];
}

export interface StageExecutor {
  execute(context: StageContext): Promise<StageResult>;
}

/** 无角色阶段（INIT / DONE）由引擎直接产出，不调用模型 */
export function buildEngineStageOutput(run: WorkflowRun, stage: StageDefinition): unknown {
  if (stage.id === "INIT") {
    return {
      stage: stage.id,
      mode: run.mode,
      projectName: run.projectName,
      requirement: run.requirement,
      plan: "先由任务划分官判断本次范围，再按状态机执行需要执行的阶段：调研 → PRD → 接口契约 → 前后端 → 集成 → 测试 → 验收；不需要的阶段直接跳过",
    };
  }
  if (stage.id === "DONE") {
    const skipped = run.plan?.skipped ?? [];
    return {
      stage: stage.id,
      summary:
        skipped.length > 0
          ? `${run.projectName} 已完成需要的阶段，跳过 ${skipped.length} 个不需要的阶段`
          : `${run.projectName} 已完成全部阶段`,
      deliverables: (run.plan?.deliverables?.length ?? 0) > 0
        ? run.plan?.deliverables
        : ["调研报告", "PRD", "UI 结构", "任务与接口契约", "后端代码", "前端代码", "测试报告", "验收报告"],
      ...(skipped.length > 0
        ? { skipped: skipped.map((item) => item.id) }
        : {}),
    };
  }
  return { stage: stage.id };
}

export interface MockExecutorOptions {
  /** 每个阶段的模拟耗时（毫秒），用于让界面看得到推进过程 */
  delayMs?: number;
  /** 指定阶段前 N 次尝试失败，用于验证升级机制 */
  failStages?: { stage: StageId; times: number }[];
}

/**
 * Step 3 的模拟执行器：不发起任何网络请求，按文档第八章的输出格式
 * 生成各阶段 JSON，用于跑通含调研在内的完整状态机。
 */
export class MockStageExecutor implements StageExecutor {
  private readonly delayMs: number;
  private readonly failures = new Map<StageId, number>();

  constructor(options: MockExecutorOptions = {}) {
    this.delayMs = options.delayMs ?? 0;
    for (const item of options.failStages ?? []) {
      this.failures.set(item.stage, item.times);
    }
  }

  async execute(context: StageContext): Promise<StageResult> {
    const emit = context.emit ?? (() => undefined);
    emit({
      type: "stage-log",
      runId: context.run.id,
      stage: context.stage.id,
      role: context.role,
      attempt: context.attempt,
      level: "info",
      message: context.escalated
        ? `OFF 档内置数据：${context.stage.name} 由管理模型接管（不调用模型）`
        : `OFF 档内置数据：${context.stage.name}（不调用模型）`,
    });

    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }

    const remaining = this.failures.get(context.stage.id) ?? 0;
    if (remaining > 0) {
      this.failures.set(context.stage.id, remaining - 1);
      emit({
        type: "stage-log",
        runId: context.run.id,
        stage: context.stage.id,
        role: context.role,
        attempt: context.attempt,
        level: "warn",
        message: `内置数据执行失败：${context.stage.name} 第 ${context.attempt} 次尝试未返回可解析结果`,
      });
      return {
        ok: false,
        error: `内置数据执行失败：${context.stage.name} 第 ${context.attempt} 次尝试未返回可解析结果`,
      };
    }

    return { ok: true, output: this.buildOutput(context) };
  }

  private buildOutput(context: StageContext): unknown {
    const { run, stage, role, escalated } = context;
    const base = { mock: true, stage: stage.id, role, escalated };

    switch (stage.id) {
      case "INIT":
        return {
          ...base,
          projectName: run.projectName,
          requirement: run.requirement,
          plan: "先由任务划分官判断本次范围，再按状态机执行需要执行的阶段：调研 → PRD → 接口契约 → 前后端 → 集成 → 测试 → 验收；不需要的阶段直接跳过",
        };
      case "TRIAGE":
        return {
          ...base,
          scope: "fullstack",
          summary: `按完整流程交付「${run.projectName}」：先调研定方向，再出 PRD 与接口契约，前后端并行开发，最后集成、测试与验收`,
          deliverables: ["调研报告", "PRD", "UI 结构", "任务与接口契约", "后端代码", "前端代码", "测试报告", "验收报告"],
          stages: PLANNABLE_STAGE_IDS.map((id) => ({
            id,
            needed: true,
            reason: "内置数据：默认按完整流程演示",
          })),
          assumptions: ["内置数据模式不判断需求范围，固定执行完整流程"],
          questions: [],
        };
      case "RESEARCH":
        return {
          ...base,
          keywords: [
            `${run.projectName} 竞品`,
            `${run.projectName} 技术选型`,
            "SaaS 多租户 权限模型",
            "看板拖拽 前端实现方案",
            "REST API 分页与排序约定",
          ],
          competitor_analysis: [
            {
              name: "参考产品 A（看板协作）",
              url: "https://example.com/a",
              core_features: ["项目与任务分层", "看板拖拽流转", "成员角色权限", "评论与通知"],
              ui_style: "左侧项目树 + 中间看板列 + 右侧详情抽屉",
              worth_copying: ["任务卡片直接展示负责人与截止时间", "详情用抽屉不跳页", "筛选条件常驻看板顶部"],
            },
            {
              name: "参考产品 B（轻量待办）",
              url: "https://example.com/b",
              core_features: ["快速录入", "标签分类", "到期提醒", "多端同步"],
              ui_style: "单列列表 + 顶部快速添加框",
              worth_copying: ["回车即创建任务", "标签用色点而非文字", "移动端底部固定新建按钮"],
            },
            {
              name: "参考产品 C（研发管理）",
              url: "https://example.com/c",
              core_features: ["需求-任务-缺陷关联", "迭代统计", "工时记录", "开放 API"],
              ui_style: "深色控制台 + 高密度表格",
              worth_copying: ["任务编号全局唯一便于检索", "列表支持自定义字段", "开放 API 便于二次集成"],
            },
          ],
          excerpts: [
            {
              name: "参考产品 A（看板协作）",
              url: "https://example.com/a",
              text: "看板列按状态固定为「待办 / 进行中 / 待验收 / 已完成」，卡片仅展示标题、负责人头像、截止日期与标签；点击卡片从右侧滑出详情抽屉，编辑后自动保存，无需跳转页面。",
            },
            {
              name: "参考产品 B（轻量待办）",
              url: "https://example.com/b",
              text: "首屏顶部常驻快速添加输入框，回车即创建任务并落到「待办」列；标签以色点呈现，鼠标悬停显示名称；移动端把新建按钮固定在底部中央。",
            },
          ],
          summary: `围绕「${run.requirement}」，建议一期直接仿照「左侧项目树 + 看板列 + 详情抽屉」的三栏结构，技术方向为前后端分离：后端提供分页 REST API 与 RBAC 权限校验，前端用虚拟列表承载看板拖拽，通知走异步队列。`,
        };
      case "ANALYSIS":
        return {
          ...base,
          summary: `基于调研结论，${run.projectName} 首期聚焦项目/任务管理闭环：创建项目 → 拆任务 → 看板流转 → 验收归档。`,
          userStories: [
            {
              id: "US1",
              title: "创建项目并邀请成员",
              acceptance: ["可创建项目并设置名称与描述", "可按角色邀请成员（管理员/成员/只读）", "无权限用户看不到项目设置入口"],
            },
            {
              id: "US2",
              title: "在看板中管理任务",
              acceptance: ["任务可在状态列之间拖拽流转", "卡片展示负责人、截止日期与标签", "首屏 500 条任务内交互无明显卡顿"],
            },
            {
              id: "US3",
              title: "任务详情编辑与评论",
              acceptance: ["详情抽屉内可编辑全部字段并自动保存", "评论按时间倒序展示且支持 @ 成员", "编辑后列表与看板同步刷新"],
            },
            {
              id: "US4",
              title: "按条件筛选与检索",
              acceptance: ["支持按负责人、标签、状态、截止日期筛选", "筛选条件可组合且可一键清空", "任务编号可全局精确检索"],
            },
          ],
        };
      case "UI_DESIGN":
        return {
          ...base,
          layout: "左侧 240px 项目树 + 中间自适应看板区 + 右侧 420px 任务详情抽屉；顶部 56px 全局栏放项目切换、搜索与筛选",
          colorTheme: "深色石墨底 + 单一橙色强调色；状态列用低饱和色条区分，避免与强调色抢视觉",
          components: [
            { name: "ProjectTree", props: { projects: "Project[]", activeId: "string", onSelect: "function" } },
            { name: "KanbanBoard", props: { columns: "Column[]", onMove: "function", virtualized: "boolean" } },
            { name: "TaskCard", props: { id: "string", title: "string", assignee: "User", dueDate: "string", labels: "Label[]" } },
            { name: "TaskDrawer", props: { task: "Task", onSave: "function", onClose: "function" } },
            { name: "FilterBar", props: { filters: "FilterState", onChange: "function", onReset: "function" } },
            { name: "CommentThread", props: { taskId: "string", mentions: "User[]" } },
          ],
        };
      case "TASK_DIVISION":
        return {
          ...base,
          tasks: [
            { id: "T1", type: "backend", desc: "用户、项目、任务、评论四张表与迁移脚本", dependsOn: [] },
            { id: "T2", type: "backend", desc: "项目与任务 CRUD 接口、分页筛选、RBAC 权限中间件", dependsOn: ["T1"] },
            { id: "T3", type: "backend", desc: "评论与通知接口，通知写入异步队列", dependsOn: ["T2"] },
            { id: "T4", type: "frontend", desc: "项目树与看板拖拽，任务卡片与虚拟列表", dependsOn: ["T2"] },
            { id: "T5", type: "frontend", desc: "任务详情抽屉、筛选栏与评论线程", dependsOn: ["T3", "T4"] },
            { id: "T6", type: "test", desc: "接口回归用例与看板流转端到端用例", dependsOn: ["T2", "T5"] },
          ],
          apiContract: [
            { method: "GET", path: "/api/projects/:id/tasks", response: "{ items: Task[], nextCursor: string | null, total: number }" },
            { method: "POST", path: "/api/projects/:id/tasks", response: "{ id: string, createdAt: string }" },
            { method: "PATCH", path: "/api/tasks/:id", response: "{ id: string, updatedAt: string }" },
            { method: "POST", path: "/api/tasks/:id/comments", response: "{ id: string, author: User, createdAt: string }" },
          ],
        };
      case "DEV_BACKEND":
        return {
          ...base,
          files: [
            {
              path: "server/db/schema.sql",
              content: [
                "CREATE TABLE project (",
                "  id TEXT PRIMARY KEY,",
                "  name TEXT NOT NULL,",
                "  owner_id TEXT NOT NULL,",
                "  created_at INTEGER NOT NULL",
                ");",
                "",
                "CREATE TABLE task (",
                "  id TEXT PRIMARY KEY,",
                "  project_id TEXT NOT NULL REFERENCES project(id),",
                "  title TEXT NOT NULL,",
                "  status TEXT NOT NULL DEFAULT 'todo',",
                "  assignee_id TEXT,",
                "  due_date TEXT,",
                "  updated_at INTEGER NOT NULL",
                ");",
                "",
                "CREATE INDEX idx_task_project_status ON task(project_id, status);",
              ].join("\n"),
            },
            {
              path: "server/routes/tasks.ts",
              content: [
                "export async function listTasks(request: Request): Promise<Response> {",
                "  const url = new URL(request.url);",
                "  const projectId = url.searchParams.get('projectId');",
                "  const status = url.searchParams.get('status');",
                "  const cursor = url.searchParams.get('cursor') ?? '';",
                "  if (!projectId) return json({ error: 'projectId 必填' }, 400);",
                "",
                "  const items = await db.tasks.query({ projectId, status, cursor, limit: 50 });",
                "  return json({ items, nextCursor: items.at(-1)?.id ?? null, total: items.length });",
                "}",
              ].join("\n"),
            },
            {
              path: "server/middleware/rbac.ts",
              content: [
                "export function requireRole(allowed: Role[]) {",
                "  return async (context: Context, next: () => Promise<void>) => {",
                "    const member = await db.members.find(context.projectId, context.user.id);",
                "    if (!member || !allowed.includes(member.role)) {",
                "      throw new HttpError(403, '无权限访问该项目');",
                "    }",
                "    await next();",
                "  };",
                "}",
              ].join("\n"),
            },
          ],
          blockers: [],
        };
      case "DEV_FRONTEND":
        return {
          ...base,
          files: [
            {
              path: "app/features/board/KanbanBoard.tsx",
              content: [
                "export function KanbanBoard({ columns, onMove }: KanbanBoardProps) {",
                "  const [dragging, setDragging] = useState<string | null>(null);",
                "",
                "  return (",
                "    <div className=\"board\">",
                "      {columns.map((column) => (",
                "        <BoardColumn",
                "          key={column.id}",
                "          column={column}",
                "          activeId={dragging}",
                "          onDragStart={setDragging}",
                "          onDrop={(taskId) => onMove(taskId, column.id)}",
                "        />",
                "      ))}",
                "    </div>",
                "  );",
                "}",
              ].join("\n"),
            },
            {
              path: "app/features/task/TaskDrawer.tsx",
              content: [
                "export function TaskDrawer({ task, onSave, onClose }: TaskDrawerProps) {",
                "  const [draft, setDraft] = useState(task);",
                "",
                "  useEffect(() => {",
                "    const timer = setTimeout(() => onSave(draft), 600);",
                "    return () => clearTimeout(timer);",
                "  }, [draft, onSave]);",
                "",
                "  return <Drawer open onClose={onClose}>{/* 字段编辑区 */}</Drawer>;",
                "}",
              ].join("\n"),
            },
            {
              path: "app/features/board/useTaskFilters.ts",
              content: [
                "export function useTaskFilters(tasks: Task[], filters: FilterState) {",
                "  return useMemo(",
                "    () => tasks.filter((task) => matchesFilters(task, filters)),",
                "    [tasks, filters],",
                "  );",
                "}",
              ].join("\n"),
            },
          ],
          blockers: [],
          androidBuildCommand: "gradle assembleRelease",
        };
      case "TEST_PLAN":
        return {
          ...base,
          cases: [
            { id: "TC1", title: "任务列表分页返回 200", expect: "items 为数组且 nextCursor 正确" },
            { id: "TC2", title: "无权限成员读取任务被拒绝", expect: "返回 403 与明确错误信息" },
            { id: "TC3", title: "创建任务后出现在对应状态列", expect: "看板列数量加一且卡片内容一致" },
            { id: "TC4", title: "拖拽任务跨列流转", expect: "PATCH 成功后状态更新且刷新后保持" },
            { id: "TC5", title: "评论 @ 成员触发通知", expect: "通知队列新增一条记录" },
          ],
          verdict: "PASS",
          localCommands: [{ tool: "postman", cmd: "newman run ./tests/collection.json" }],
        };
      case "INTEGRATION":
        return {
          ...base,
          merged: ["server/db/schema.sql", "server/routes/tasks.ts", "server/middleware/rbac.ts", "app/features/board/KanbanBoard.tsx", "app/features/task/TaskDrawer.tsx"],
          conflicts: ["任务状态枚举前后端命名不一致：后端用 todo/doing/review/done，前端用 TODO/DOING/REVIEW/DONE，已统一为后端小写枚举"],
          notes: "接口契约与前端调用字段逐项对齐；分页游标统一使用任务 id；权限中间件已挂到全部任务相关路由。",
        };
      case "TESTING":
        return {
          ...base,
          cases: [
            { id: "TC1", title: "任务列表分页返回 200", result: "PASS" },
            { id: "TC2", title: "无权限成员读取任务被拒绝", result: "PASS" },
            { id: "TC3", title: "创建任务后出现在对应状态列", result: "PASS" },
            { id: "TC4", title: "拖拽任务跨列流转", result: "PASS" },
            { id: "TC5", title: "评论 @ 成员触发通知", result: "FAIL" },
          ],
          verdict: "FAIL",
          localCommands: [{ tool: "postman", cmd: "newman run ./tests/collection.json" }],
        };
      case "ACCEPTANCE":
        return {
          ...base,
          score: 88,
          checklist: [
            { item: "US1 创建项目并邀请成员", pass: true },
            { item: "US2 在看板中管理任务", pass: true },
            { item: "US3 任务详情编辑与评论", pass: true },
            { item: "US4 按条件筛选与检索", pass: true },
            { item: "评论 @ 成员通知到达（TC5 未通过）", pass: false },
          ],
          verdict: "PASS",
        };
      case "DONE":
        return {
          ...base,
          summary:
            (run.plan?.skipped.length ?? 0) > 0
              ? `${run.projectName} 已完成需要的阶段，跳过 ${run.plan?.skipped.length} 个不需要的阶段`
              : `${run.projectName} 已完成全部阶段`,
          deliverables: ["调研报告", "PRD", "UI 结构", "任务与接口契约", "后端代码", "前端代码", "测试报告", "验收报告"],
        };
      default:
        return base;
    }
  }
}
