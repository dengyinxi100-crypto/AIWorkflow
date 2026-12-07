# AIWorkflow

> Windows 桌面端的 **AI 全栈自动化工作流引擎**：把「市场调研 → 产品 → 设计 → 任务拆解 → 前后端开发 → 测试 → 验收」这一整支虚拟团队装进一个桌面应用。
>
> 状态：`v0.1.0`，可运行；界面、提示词与阶段编排仍在快速迭代。

输入一句需求，它先做任务划分，再按需要推进最多 13 个阶段，产出调研报告、PRD、UI 结构、任务拆解、代码、测试与验收结论；在授权后可调用本机工具、执行本地命令、联网搜索，并把成果直接写进你选定的工作区。

---

## 核心能力

| 能力 | 说明 |
|---|---|
| 多端点接入 | 1~10 个 API 端点（OpenAI / Anthropic / Gemini / DeepSeek 等），可分别绑定到不同角色 |
| 角色化流水线 | 任务划分官、市场调研员、产品经理、设计师、架构师、后端、前端、测试、验收、管理模型 |
| 联网调研 | 搜索 API（Tavily / Serper 等）与页面抓取，调研结果进入 PRD |
| 本地工具链 | 扫描并绑定本机软件，经审批后调用 CLI 执行命令、跑测试 |
| 升级兜底 | 角色连续失败 / 超时 / 输出不可解析时自动升级到管理模型接管 |
| 可中断恢复 | 运行、阶段、日志与消息全部落库，重启后可回溯与继续 |
| 文件产出 | 阶段产物直接写入所选工作区，带「打开文件」与全文预览；越界访问需先向用户申请 |
| 权限与审批 | 危险命令、越权路径、写入动作都有拦截与人工确认 |

### 工作流阶段

`INIT` → `TRIAGE`（任务划分）→ `RESEARCH`（市场调研）→ `ANALYSIS`（需求分析）→ `UI_DESIGN` → `TASK_DIVISION` → `DEV_BACKEND` / `DEV_FRONTEND` / `TEST_PLAN` → `INTEGRATION` → `TESTING` → `ACCEPTANCE` → `DONE`

任务划分会按需求判定范围，不需要的阶段显式跳过；`TRIAGE` 未绑定时按完整流程执行。

### AI 程度

默认 `OFF`（不请求模型，用内置数据跑通流程，所有动作需人工确认）。可切到 `LOW` / `HIGH` / `MAX`，逐步放开 AI 自查与自动执行。

---

## 技术栈

- **运行时**：Electron 45（主进程 + preload + 渲染进程）
- **界面**：React 19 + TypeScript 7 + Vite 8
- **数据**：SQLite（`node:sqlite` 的 `DatabaseSync`，WAL 模式），密钥经 Electron `safeStorage`（Windows DPAPI）加密后入库
- **打包**：electron-builder，Windows portable exe + 外部 `app` 目录（驱动壳只负责定位并加载业务代码，换版本无需重打壳）

---

## 目录结构

```
src/
├─ main/       主进程：数据库、工作流引擎、LLM 客户端、动作拦截器、IPC
├─ preload/    预加载脚本，暴露受控的 window API
├─ renderer/   React 界面（首页、工作台、设置、权限、说明书）
├─ shared/     主/渲染共享：类型、提示词、阶段协议、权限规则
└─ shell/      驱动壳：定位并校验外部 app 目录
tests/         单元测试 + Electron 冒烟测试
scripts/       构建、打包、图标生成
docs/          使用说明书、产品评测报告
build/         应用图标
db/            空数据库模板（见下）
```

---

## 快速开始

要求：Windows 10/11，Node.js ≥ 22（`node:sqlite`），npm。

```bash
npm install        # 安装依赖
npm run dev        # 开发模式（Vite + Electron）
npm run build      # 类型检查 + 构建渲染进程与主进程
npm test           # 单元测试
npm run test:ui    # Electron 界面冒烟测试
npm run pack       # 打包 portable exe（输出到 release/package）
```

> 首次运行需要在「设置 → 角色绑定」里给 **管理模型（manager）** 绑定一个端点，否则无法开始运行；只想先看流程时可以新建一个 Key 留空的端点，并把 AI 程度设为 `OFF`。

---

## 数据库

运行时数据库位于用户数据目录：

```
%APPDATA%\AIWorkflow\aiworkflow.db
```

仓库内的 [`db/aiworkflow.db`](db/aiworkflow.db) 是**空库模板**：

- 只保留完整的表结构（13 张表、18 个 schema 对象、索引齐全），**0 行数据**；
- 不含任何 API Key、密钥密文、角色绑定、工作区记录或运行日志；
- 结构与程序运行时自动建出的库完全一致，可直接使用。

使用方式：

1. 关闭 AIWorkflow；
2. 把 `db/aiworkflow.db` 复制到 `%APPDATA%\AIWorkflow\aiworkflow.db`（目录不存在就先创建）；
3. 重新启动，按引导添加端点、绑定角色即可。

重置：关闭程序后删除该文件，重启会自动重建空库；权限规则会在首次启动时重新播种。

> 数据库中的 API Key 只以 `safeStorage` 加密后的密文（`api_key_enc`）形式存在；空库模板里该字段没有任何记录。

---

## 安全与隐私

- 密钥不明文落库；系统级安全存储不可用时界面会显式提示「密钥加密不可用」。
- 本地命令、文件读写被限制在当前工作区内；越界需要向用户发起申请并由用户拍板。
- 危险命令模式有独立拦截与审批弹窗。
- 仓库与空库模板均不含任何账号凭据。

---

## 文档

- [`docs/使用说明书.md`](docs/使用说明书.md)：完整功能、设置项与常见问题
- [`docs/产品评测报告.md`](docs/产品评测报告.md)：产品评测与改进项
- [`Workbench.md`](Workbench.md)：最初的需求规格与验收清单

---

## 许可

暂未选择开源许可证；在补充 LICENSE 之前，保留所有权利。
