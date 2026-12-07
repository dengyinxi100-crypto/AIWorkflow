# AI 全栈自动化工作流引擎（带联网调研与本地工具调用） · 开发提示词文件

> **使用方式**：把本文件完整交给 AI 编码助手（如 Cursor / Claude Code 等），作为唯一需求源。生成代码后按「第十五章 验收清单」逐条验证。

---

## 一、项目定位

构建一个 **Windows 桌面 exe**，内置多个可配置的 AI 模型。模拟一支带有**“市场调研”**能力的超级全栈团队，不仅包含传统的研发流程，更在初期加入**联网搜索、竞品调研、仿照参考**，确保方向正确后再进入代码编写。

同时，**深度集成宿主机本地软件**（如 Axure、Figma、PyCharm、Postman、Android 环境等），AI 可自动调用本地 CLI 生成项目、执行测试。
工作流：`市场调研 → 需求分析(PRD) → UI设计 → 任务拆解 → 后端开发 → 前端开发 → 测试 → 验收`

并具备**升级（Escalation）机制**：任何模块失败时，自动上浮到「Manager（管理模型）」兜底。

---

## 二、核心能力清单

| # | 能力 | 说明 |
|---|------|------|
| 1 | **多 API 接入** | 1~10 个 API 端点（OpenAI/Anthropic/Gemini/DeepSeek 等） |
| 2 | **联网搜索与调研** | 通过搜索 API（Tavily/Serper/Bing）或 Playwright 抓取竞品数据 |
| 3 | **本地工具链感知** | **扫描并绑定本地软件**（如 PyCharm, Postman, Keil, Axure 等） |
| 4 | **自动化执行** | 通过 `child_process` 或脚本，让 AI 调用本地软件的 CLI / 接口 |
| 5 | **工作流状态机** | 可视化展示阶段，实时呈现当前执行的任务 |
| 6 | **AI 思考过程流** | 流式显示推理过程，包含执行本地命令/联网搜索的实时日志 |
| 7 | **升级兜底** | 失败/超时 → 自动升级到 Manager，接管后续所有工作 |
| 8 | **持久化** | 中断恢复、日志回溯、项目快照 |

---

## 三、模型角色定义（Role Registry）

| 角色 ID | 名称 | 职责 | 依赖的底层能力/工具 |
|---------|------|------|----------------------|
| `dispatcher`| **任务划分官** | 按**角色**分配任务（范围、任务清单、依赖、是否上场），先读工程现状，必要时向用户提问 | - |
| `researcher`| **市场调研员** | 联网搜索、竞品功能分析、提炼“仿照”方案 | **搜索 API (Tavily/Bing)、Playwright** |
| `product` | 产品经理 | 结合调研报告输出 PRD、用户故事 | - |
| `uiux` | 设计师 | 设计稿分析、生成 UI 结构 | **Axure RP11, Figma, Canva** |
| `architect` | 架构/任务划分 | 拆分前后端任务、接口契约 | - |
| `backend` | 后端工程师 | 实现 API / 数据层 / 业务逻辑 | **PyCharm, IDEA, VS Code, Postman** |
| `frontend` | 前端/移动端 | 实现 UI / 交互 / 安卓打包 | **HBuilderX, Android SDK, npm CLI** |
| `tester` | 测试工程师 | 生成用例、执行自动化测试 | **Postman, Wireshark, MQTTX, Python** |
| `acceptance` | 验收官 | 对照 PRD 逐条验收、打分 | - |
| `manager` | **管理模型** | 兜底、前端开发备份、最终裁决 | **All**（最高权限） |

**硬性规则**：
- `manager` 必须配置，且不能与其他角色使用完全相同的 API Key（防止自我兜底逻辑死锁）。
- 任何角色连续 **2 次** 失败 / 超时 **>180s** / 输出无法解析 → 升级到 `manager`。
- `dispatcher` 未绑定时不视为运行失败：TRIAGE 标为跳过，按完整流程执行。
- 每个角色的系统提示词都必须包含「你在工作流中的位置」：第几阶段、上游是谁、下游是谁、自己的产出交给谁，避免重复上游工作或替下游做决定。

---

## 四、联网搜索与调研集成（Web Search & Research）【新增】

为了让 AI 能够“仿照”和“调研”，系统必须内置联网检索能力。

### 4.1 搜索工具接入模式
1. **API 模式（推荐）**：用户在设置中配置第三方搜索 API Key（如 Tavily, Serper.dev, Bing Search API）。程序直接用 `fetch` 请求并返回结构化 JSON。
2. **爬虫模式（兜底）**：内置 Playwright，当无搜索 API 时，使用无头浏览器打开百度/Bing/Google，抓取前 3 页的搜索结果及网页正文。

### 4.2 调研工作流执行细节
- **竞品信息提取**：`researcher` 模型生成搜索关键词 → 系统调用搜索 API 获取摘要 → 模型筛选有价值的 URL → 系统用 Playwright 抓取目标网页的正文 → 喂给模型输出报告。
- **“仿照”能力**：调研员不仅分析功能，还要提取目标产品的信息架构、核心流程、甚至使用 Axure/Figma 导出的草图作为输入，让 AI 总结出“仿照开发建议”。

### 4.3 UI 配置
设置页新增 Tab【联网搜索】：
| 引擎名 | API Key | 状态 | 测试 |
|--------|---------|------|------|
| Tavily | `tvly-xxx` | 🟢 正常 | [测试] |
| 无头爬虫 | 默认内置 | 🟢 正常 | [测试] |

---

## 五、本地工具链集成（Local Toolchain）

### 5.1 预置工具模板
| 分类 | 工具名称 | 引擎内调用方式 |
|------|----------|----------------|
| **设计** | Axure RP11 / Figma / Canva | 导出 HTML 原型目录、解析设计 Token |
| **代码 IDE** | PyCharm / Visual Studio / Eclipse | CLI 调用：`pycharm64.exe <project>` |
| **嵌入式** | Keil / STM32CubeIDE / ESP-IDF | 调用 `make` 或 `idf.py build` 编译固件 |
| **网络/测试**| Postman / MQTTX / Wireshark | 调用 Newman 跑测试集、利用 CLI 抓包 |
| **虚拟化** | VMware / VirtualBox | 通过 `VBoxManage` 启停测试虚拟机 |
| **移动端** | Android 环境 | `adb install`, `gradle build` |

### 5.2 执行机制
系统底层使用 `child_process` 运行本地命令。AI 输出动作标签：
```json
{"action":"execute_local","tool":"postman","command":"newman run ./collection.json"}
```
前端拦截后由引擎执行，并将 stdout/stderr 实时反馈给模型。

---

## 六、工作流状态机

```
[INIT]
  │
  ▼
[TRIAGE] ── dispatcher ──► 判定范围：哪些阶段需要执行、哪些跳过；必要时提问
  │
  ▼
[RESEARCH] ── researcher ──► 联网搜索、抓取竞品、输出调研报告
  │
  ▼
[ANALYSIS] ── product ──► 结合调研报告输出 PRD
  │
  ▼
[UI_DESIGN] ── uiux ──► 生成 UI 结构、调用 Figma/Axure 规范
  │
  ▼
[TASK_DIVISION] ── architect ──► 输出 tasks.json
  │
  ├──────────────┬──────────────┐
  ▼              ▼              ▼
[DEV_BACKEND] [DEV_FRONTEND] [TEST_PLAN]
 (调IDE)        (调HBuilder)   (调测试工具)
  │              │              │
  └──────┬───────┘              │
         ▼                      │
     [INTEGRATION] ◄────────────┘
         │
         ▼
     [TESTING] ── tester ──► 本地执行自动化测试
         │
         ├─ FAIL → 升级/回退
         ▼
     [ACCEPTANCE] ── acceptance 或 manager ──► 验收报告
         │
         ▼
      [DONE]
```

**跳过规则（实现口径）**：
- TRIAGE 以**角色**为主口径：`roles[].needed=false` 的角色负责的阶段直接标为「已跳过」，不调用模型、不计入进度分母；`stages[]` 只做兼容与精细覆盖。
- `roles[].tasks` 是该角色的任务清单，会注入他的提示词；任务划分是分给角色，不是分给某个模型实例。
- 每个角色动手前必须读取工程现状（工作区目录树、本次运行已写入的文件、已完成阶段摘要），在现有实现上增量修改，不允许假装工程是空的。
- 模型没表态的角色默认上场；全部 false 时回退完整流程。
- **允许窄任务组直接到验收**：`research_only` 等范围按 `SCOPE_ROLE_DEFAULTS` 关掉无关角色；调研类默认保留产品经理（把结论收敛成交付物），只要原始报告时显式把 product 标为不需要。验收默认保留（调研报告/设计稿/文档同样是交付物），只有显式表态才跳过。
- 引擎按阶段组顺序执行，未安排的中间阶段直接跳过；例如「调研 + 产品 → 验收」的实际执行序列是 `INIT → TRIAGE → RESEARCH → ANALYSIS → ACCEPTANCE → DONE`，纯调研是 `INIT → TRIAGE → RESEARCH → ACCEPTANCE → DONE`。
- 依赖归一化：只做前端时跳过 DEV_BACKEND，只做后端时跳过 DEV_FRONTEND；缺少任一端产物时 INTEGRATION 无意义可直接跳过；两端都没有代码产物时 TASK_DIVISION / TESTING 也跳过。
- 计划固化在 `workflow_run.plan_json`（含 `roles` / `projectState`），续跑沿用同一份计划。

---

## 七、API 与配置结构

```ts
interface ApiEndpoint {
  id: string; provider: 'openai'|'anthropic'|'gemini'|'custom';
  baseUrl: string; apiKey: string; model: string;
  supportsReasoning: boolean;
}

interface SearchConfig {
  provider: 'tavily'|'serper'|'bing'|'puppeteer';
  apiKey?: string;
  maxResults: number;
}

interface LocalTool {
  id: string; name: string; path: string;
  type: 'cli'|'gui'|'api'; autoApprove: boolean;
}
```

---

## 八、提示词模板（内置）

### 8.1 researcher（市场调研员）【新增】
```text
你是资深市场调研员。基于用户需求，生成搜索关键词，并分析竞品。
你必须严格遵守输出格式：
{
  "keywords": ["关键词1", "关键词2"],
  "competitor_analysis": [
    {"name": "竞品名", "url": "", "core_features": [], "ui_style": "", "worth_copying": []}
  ],
  "summary": "调研结论，包括建议仿照的模块和技术方向"
}
```

### 8.2 product（产品）
```text
你是资深产品经理。结合前置调研报告，输出最终 PRD。
必须严格输出 JSON：{"summary":"","userStories":[{"id":"US1","title":"","acceptance":[]}]}
```

### 8.3 uiux（UI设计）
```text
你是资深UI/UX设计师。基于 PRD 和调研报告，输出 UI 结构和参考组件。
{"layout":"","colorTheme":"","components":[{"name":"","props":{}}]}
```

### 8.4 architect（架构）
```text
你是技术架构师。拆解任务并定义接口契约。
{"tasks":[{"id":"T1","type":"backend|frontend|test","desc":"","dependsOn":[]}],"apiContract":[]}
```

### 8.5 backend（后端）
```text
你是后端工程师。根据 task 输出代码文件。
{"files":[{"path":"","content":""}],"blockers":[]}
```

### 8.6 frontend（前端/移动端）
```text
你是前端/Android工程师。输出组件代码或Android构建指令。
{"files":[],"blockers":[],"androidBuildCommand":"gradle assemble"}
```

### 8.7 tester（测试）
```text
你是测试工程师。生成用例并使用本地工具（如 Postman）执行。
{"cases":[],"verdict":"PASS|FAIL","localCommands":[{"tool":"postman","cmd":"..."}]}
```

### 8.8 manager（兜底）
```text
你是技术负责人，全权接管被升级的任务。你可以调用所有本地工具和搜索。
输出目标 stage 的 JSON 结构，附加 {"_escalation":{"from":"","reason":"","fix":""}}
```

---

## 九、UI 界面设计（单窗口，四栏）


### 关键组件更新
1. **调研报告 Tab**：中间区域新增，展示 `researcher` 生成的竞品对比表和链接。
2. **极右栏工具状态**：除了本地软件，还增加【联网搜索】状态指示（如 Tavily API 🟢正常）。

### 布局断点（实现口径）
- 导航为「首页 / 工作台 / 设置」三个视图；工作台在宽窗是「时间轴 + 报告 + 日志流」三栏。
- `≥1360px`：首页 = 对话 + 工作区栏 + 额度栏；工作台三栏常驻。
- `<1360px`：首页固定「对话 + 额度栏」两列，工作区栏改成覆盖额度栏的抽屉；工作台日志流改成顶栏「日志流」开关控制的抽屉（Esc/收起关闭）。
- `<1120px`：设置页端点 / 搜索编辑区上下堆叠，统计条说明独占一行。
- 最小窗口 `1080×700`；窄窗下不允许横向溢出，也不允许整列不可达（日志流必须有入口）。

### 运行中人机交互（实现口径）

- 进度卡下方显示任务划分卡：范围标签 + 一句话结论 + 跳过阶段；被跳过的阶段不计入进度分母。
- 输入区按状态切换：`new` 新建 / `running` 打断并补充 / `continue` 补充并继续 / `answer` 回答并继续；按钮文案随之变化，运行中主按钮旁另有「暂停」。
- 运行中允许打字（附件仍只属于新建运行）；提交时先暂停在途调用，再把内容写入运行上下文并从断点继续。
- AI 提问时输入区上方出现问答卡（问题、可选项、提问原因），点选项填入输入框；回答后自动继续。
- 放弃运行放在进度卡右侧的次要按钮，避免误点。
- 对话区按时间把阶段气泡与「补充说明 / 回答 / 提问」气泡混排，补充说明不会沉到最开始。
### 首页输入区附件（实现口径）- 入口：拖拽文件/图片到首页任意位置、在输入框粘贴截图或整段网址；最多 6 个。
- 颜色反馈按类型固定：文件 `--attach-file`（蓝）、图片 `--attach-image`（紫）、网页 `--attach-url`（绿）；拖拽悬停时输入区边框、虚线覆盖层与提示文字同步换色，混合拖入用主题强调色。
- 文件路径经 preload 的 `webUtils.getPathForFile` 读取（Electron 32 起 `File.path` 已移除）；剪贴板图片没有路径，改传 data URL，由主进程写入 `<userData>/attachments/<runId>/`。
- 文本文件与网页摘录在启动时进入阶段提示词与自审查提示词；图片只落盘并展示缩略图，不把像素塞进纯文本接口。
- 附件随 `workflow_run.attachments_json` 持久化，历史运行、续跑与用户气泡都可回看。

---

## 十、执行引擎与工具调用逻辑

```ts
// 搜索执行器
async function executeSearch(query: string, config: SearchConfig) {
  if (config.provider !== 'puppeteer') {
    return await fetchFromApi(config.provider, config.apiKey, query);
  } else {
    // 使用内置 Playwright
    const browser = await playwright.chromium.launch();
    const page = await browser.newPage();
    await page.goto(`https://www.bing.com/search?q=${encodeURIComponent(query)}`);
    const text = await page.evaluate(() => document.body.innerText);
    await browser.close();
    return text;
  }
}

// 升级逻辑
async function executeWithEscalation(stage, input) {
  let attempts = 0;
  while (attempts < 2) {
    const r = await runStage(stage, input);
    if (r.ok) return r;
    attempts++;
  }
  pushStage('ESCALATED');
  return await runStageAs('manager', stage, input);
}
```

### 运行中的人机交互（实现口径）

一次运行不是「提交后不可干预」，而是一条可以打断、补充、继续的对话：

- **每步确认（默认开启）**：真实模型的业务阶段完成后，运行进入 `awaiting_review`（`review.kind="step"`），把审查与修改的机会交给用户；用户可「确认并交给下一个 AI」或「退回修改」。退回支持三种范围：`auto` 由管理模型判断起点（`shared/revise.ts`，输出 `scope/start_from/targets/reason/instructions`），`current` 只重做本步，`restart` 全部打回并从 TRIAGE 重来；退回不写文件，保留上一版产出作为修订上下文。内置数据模式（OFF）不暂停。
- **暂停**：`workflow:pause` 设置 halt=pause 并 abort 在途请求；该阶段回到 `pending`，已完成阶段保留，运行状态 `paused`。
- **补充说明 / 继续**：`workflow:message` 把用户内容写入 `run_message` 表（kind=guidance），状态回到 `running`，从第一个非 succeeded / 非 skipped 的阶段继续；所有后续阶段的用户提示词都会带上「用户补充与问答」，优先级高于需求原文。
- **打断并补充**：运行中提交内容 = 先暂停再发消息；引擎会等待执行循环真正退出后才启动新一轮，避免两个循环同时写阶段记录。
- **AI 提问**：模型输出 `{"action":"ask_user","questions":[...]}`（最多 3 个）→ 阶段不计失败、不触发升级，运行状态 `awaiting_input`；用户回答后清空问题、把问答写入上下文，从该阶段重新执行。
- **JSON 修复优先于兜底**：解析失败先本地修复（围栏/尾逗号/中文引号/单引号/裸换行/截断补全），修不好再做一次极小的定向修复调用，最后才整阶段重试；避免「本来能输出却触发 manager」的额外消耗。
- **工作区边界**：读/写/改只允许工作区内相对路径；`execute_local` 的 cwd 设为工作区，命令出现工作区外绝对路径或 `..` 时直接 blocked；需要越权时模型输出 `request_access`（kind=workspace/elevated），执行器返回 `needsInput` 暂停，把原因/路径/允许或拒绝交给用户。
- **文件动作**：`ACTION_KINDS` 增加 `write_file` / `edit_file`；拦截器校验相对路径/敏感路径/大小后直接写工作区并 `appendWrittenFiles`，返回 `file`；执行器把动作写过的文件挂到阶段产出 `files` 上（`_filesWritten: true`），引擎不再重复写盘。edit_file 找不到 `old_text` 时返回失败，提示先 read_file。
- **阶段完成直接写盘**：引擎在阶段成功、且有工作区时立即 `writeWorkspaceFiles` 并 `appendWrittenFiles`，不再等文件确认；步骤确认卡只做审查/修改。文件审查暂停（kind=files）在有工作区时不再触发。
- **所有角色都写文件**：`FILE_FIRST_HINT` 要求除任务划分外的每个阶段把成果写成文件（报告/PRD/设计稿/任务清单/接口契约/测试用例/验收报告），修改已有文件先 `read_file` 再输出完整新版本；`FILE_OUTPUT_HINT` 允许任何阶段带文件。
- **文件提取**：`shared/dev-output.ts` 从「### 相对路径 + 代码块」、无文件名代码块或整段 HTML 中提取 `files[]`；前端/后端不再强制 JSON，解析顺序是「JSON 且带 files → 自然文件 → 报错重试」，自然文件带 `_naturalOutput: true`。围栏没闭合（截断）也收；说明文字里提到 index.html 不再误跳过代码块。
- **开发阶段预算**：初始 16384；`finish_reason=length/max_tokens` 或只有思考没有正文时自动翻倍到 32768 重试；供应商拒绝大 max_tokens 时自动回退一档。`llm-client` 现在带回 finishReason。
- **执行期间锁定角色**：`workflow:has-active` 返回是否有 running/paused/awaiting_review/awaiting_input 的运行；`roles:bind` 与 `roles:save-customization` 在有活动运行时直接拒绝，设置页角色面板每 2s 检查并禁用绑定/个性化。
- **每轮产出文件可回看**：`HomePanel` 的阶段气泡用 `toCodeView(record.output)` 列出 `files`（路径/行数/是否已写入），点开走 `.app-file-preview-modal` 预览内容；历史运行同样可用，不依赖工作区。
- **确认面板占用输入框**：`awaiting_review` 时 `HomePanel` 在输入框位置渲染 `.home-review-slot`（高度 = `composerHeight`，可拖动、内部滚动），输入框暂时 `display:none`，确认/退回后恢复；有文件但未选工作区时也照样暂停，只是不展示待写文件。

---

## 十一、数据模型（SQLite）

```sql
CREATE TABLE api_endpoint (
  id TEXT PRIMARY KEY, provider TEXT, base_url TEXT, 
  api_key_enc BLOB, model TEXT, enabled INT
);

CREATE TABLE search_config (
  id TEXT PRIMARY KEY, provider TEXT, api_key_enc BLOB, enabled INT
);

CREATE TABLE local_tool (
  id TEXT PRIMARY KEY, name TEXT, path TEXT, 
  type TEXT, auto_approve INT
);

CREATE TABLE workflow_run (
  id TEXT PRIMARY KEY, project_name TEXT, status TEXT, current_stage TEXT,
  requirement TEXT, attachments_json TEXT, mode TEXT, created_at INT,
  updated_at INT, error TEXT, review_json TEXT,
  plan_json TEXT, questions_json TEXT, written_json TEXT, archived_at INT
);

CREATE TABLE stage_record (
  id TEXT PRIMARY KEY, run_id TEXT, stage TEXT, role TEXT, 
  ok INT, escalated INT, duration_ms INT
);

CREATE TABLE run_message (
  id TEXT PRIMARY KEY, run_id TEXT, role TEXT, kind TEXT,
  content TEXT, stage TEXT, created_at INT
);

CREATE TABLE app_setting (
  key TEXT PRIMARY KEY, value TEXT, updated_at INT
);

CREATE TABLE tool_exec_log (
  id TEXT PRIMARY KEY, run_id TEXT, tool_id TEXT, 
  command TEXT, output TEXT, success INT, created_at INT
);
```

---

## 十二、安全 & 稳定性

1. **API Key 加密**：使用 `electron.safeStorage` 存储。
2. **工具调用安全**：默认 AI 调用本地工具必须显式点击「同意」。用户可开启「自动执行白名单」。
3. **网络请求超时**：搜索 API 默认超时 30s，编译命令默认超时 300s，LLM 请求默认 180s。
4. **JSON 修复**：本地修复优先（去围栏/注释、全角转半角、中文引号、单引号、补键引号、裸换行转义、尾逗号、截断补全），本地修不好再做一次极小输出上限的定向修复，最后才整阶段重试并升级；修复记录写入产出 `_jsonRepair`。
5. **断点续跑**：所有状态写入 SQLite，随时可以“暂停/继续”；用户补充说明写入 `run_message` 并注入后续阶段提示词，已完成阶段不重跑。
6. **附件边界**：只接受用户主动拖入/粘贴的路径；主进程重新校验绝对路径与文件类型，图片只允许 PNG/JPEG/WebP/GIF 且 ≤10 MB；网页地址走公网校验，禁止本机与内网。

---

## 十三、打包要求

```yaml
appId: com.yourname.aiworkflow
productName: AIWorkflow
win:
  target: portable
  icon: build/icon.ico
asar: true
```

产物：`dist/AIWorkflow-x.x.x-portable.exe`

封装后的启动器外壳位于 `release/package/AIWorkflow-0.1.0-portable.exe`，同级 `app` 目录保存全部业务代码。桌面快捷方式 `G:\Desktop\AIWorkflow.lnk` 指向该 exe，起始位置设为 `release/package`；换版本只替换 `app`，快捷方式无需重建，移动或重命名 exe 后需重新创建快捷方式。详细说明见 `docs/使用说明书.md` 的「启动器外壳与桌面快捷方式」。

---

## 十四、验收清单（自检表）

- [ ] 能添加 ≥3 个 API 并测试连通性。
- [ ] **能配置搜索 API（如 Tavily），并测试联网搜索。**
- [ ] **输入需求（如“做一个类似小红书的App”），AI 能自动搜索并生成竞品报告，甚至抓取网页正文。**
- [ ] 能自动扫描到本机的 PyCharm、Postman、Python 等路径。
- [ ] `manager` 未绑定时点「运行」被拦截。
- [ ] 输入需求能跑完整个时间轴（包含调研阶段）。
- [ ] 右栏能实时看到 token 流式输出。
- [ ] **本地工具调用**：AI 能生成一段 Python 脚本，并成功调用本地 `python.exe` 执行。
- [ ] **工具调用拦截**：当 AI 尝试调用未授权的工具时，弹出许可弹窗。
- [ ] 中断程序重启后能断点恢复。
- [ ] **每步确认**：真实模式完成一个阶段后停下，确认后才进入下一个 AI；退回修改会带着意见重做且不写文件。
- [ ] **按角色划分**：TRIAGE 输出角色级任务清单；后端角色不上场时后端阶段不调用模型；每个角色提示词包含工程现状与已写入文件。
- [ ] **变更路由**：退回时管理模型能决定从上游/本步/下游开始改；只重做本步与全部打回两种手动模式可用。
- [ ] **任务划分**：只描述前端需求时，后端阶段被跳过且不调用模型；任务划分官未绑定时按完整流程执行。
- [ ] **暂停后继续**：运行中暂停 → 补充说明 → 从断点继续，已完成阶段不重跑，补充说明进入提示词。
- [ ] **AI 提问**：模型输出 ask_user 后运行停在「等待回答」，回答后从该阶段继续，且不计失败、不触发兜底。
- [ ] **JSON 修复**：尾逗号/围栏/中文引号/截断输出能本地修复，不额外调用模型。
- [ ] **上下游位置**：任一阶段系统提示词都写明上游、下游与职责边界。
- [ ] 打包成单文件便携 exe。

---

## 十五、给 AI 编码助手的执行指令

> 请按以下顺序交付，每步完成后等我确认再继续：
>
> **Step 1**：脚手架 + Electron 主进程 + SQLite + 设置页（API 管理 + 搜索 API 配置）。
> **Step 2**：**联网搜索实现**（对接 Tavily/Serper 接口 + Playwright 抓取兜底）+ **本地工具扫描器**。
> **Step 3**：角色绑定表（含调研员）+ 状态机骨架（mock 数据跑通含调研的流程）。
> **Step 4**：LLM 客户端 + 流式解析 + 本地命令执行拦截器 + 搜索拦截器。
> **Step 5**：提示词模板注入 + 各阶段真实调用（调研→PRD→代码）+ 升级机制。
> **Step 6**：四栏 UI 打磨（重点实现中间的调研报告视图和右栏的日志流）。
> **Step 7**：打包 exe 自测。
>
> 代码要求：TypeScript 严格模式，重点处理网络抓取解析、`child_process` 的跨平台兼容性和错误捕获。
> 在未允许下严禁rm -rf 或 format等危险操作，除非用户下达整理文件的指令。


---

**（文件结束）**










