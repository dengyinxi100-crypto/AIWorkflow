/**
 * 真实模型 + 真实应用的冒烟测试。
 *
 * 与 electron-smoke.cjs 的区别：这里不使用本地 SSE 假供应商，而是从用户已有的
 * 模型接入配置里复制端点（密钥在主进程用 safeStorage 解密后重新保存到隔离库），
 * 用真实模型跑一条很小的需求，覆盖：
 *   - 角色匹配：不同角色绑定不同模型/端点
 *   - 人工审查：每步确认卡片
 *   - 修改：退回并由管理模型判断重做起点
 *   - 暂停后断点重续 + 补充说明：不重开运行、已完成阶段不重跑
 *
 * 所有数据都在临时 userData 与临时工作区里，不碰用户的真实运行记录和 E:\Workbench。
 */

const { app, BrowserWindow, ipcMain, session } = require("electron");
const assert = require("node:assert/strict");
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AppDatabase } = require("../dist-electron/main/database.js");
const { ElectronSecretCipher } = require("../dist-electron/main/electron-cipher.js");
const {
  registerSettingsIpc,
  registerRoleIpc,
  registerWorkflowIpc,
  registerActionIpc,
  registerLlmIpc,
  registerQuotaIpc,
  registerPermissionIpc,
  registerManualIpc,
  registerCcSwitchIpc,
  registerFileIpc,
  registerWorkspaceIpc,
} = require("../dist-electron/main/ipc.js");
const { createAppWindow, registerWindowIpc } = require("../dist-electron/main/app-window.js");
const { MockStageExecutor } = require("../dist-electron/main/stage-executor.js");
const { LlmStageExecutor } = require("../dist-electron/main/llm-stage-executor.js");
const { WorkflowEngine } = require("../dist-electron/main/workflow-engine.js");
const { ApprovalHub } = require("../dist-electron/main/approval-hub.js");
const { ActionInterceptor } = require("../dist-electron/main/action-interceptor.js");
const { streamChat } = require("../dist-electron/main/llm-client.js");

const root = path.resolve(__dirname, "..");
const artifacts = path.join(root, "artifacts", "real-ai");
const REQUIREMENT =
  "做一个纯前端的待办清单页面：一个输入框、一个列表，每项可以删除；用单个 HTML 文件交付，不需要后端、数据库和自动化测试。";

let database;
let userDataDir = "";
let workspaceDir = "";
let engine;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readableError(error) {
  return error instanceof Error ? error.message : String(error);
}

async function evalJs(window, expression) {
  return window.webContents.executeJavaScript(expression, true);
}

async function waitFor(label, expression, predicate, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await expression();
    if (predicate(value)) return value;
    await sleep(250);
  }
  throw new Error(`等待「${label}」超时，最后取值：${JSON.stringify(value)}`);
}

async function screenshot(window, name) {
  const image = await window.webContents.capturePage();
  writeFileSync(path.join(artifacts, name), image.toPNG());
}

/** 从用户已有配置里复制端点；密钥只在内核解密后再加密写入隔离库 */
async function importRealEndpoints(cipher) {
  const realDbPath = path.join(app.getPath("appData"), "aiworkflow", "aiworkflow.db");
  if (!existsSync(realDbPath)) throw new Error(`找不到真实配置库：${realDbPath}`);
  const sourceCopy = path.join(userDataDir, "source.db");
  copyFileSync(realDbPath, sourceCopy);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${realDbPath}${suffix}`)) copyFileSync(`${realDbPath}${suffix}`, `${sourceCopy}${suffix}`);
  }
  const source = new AppDatabase(sourceCopy, cipher);
  const resolved = [];
  let search = null;
  try {
    const endpoints = source.listEndpoints();
    console.log(`REAL_SOURCE_DB path=${sourceCopy} endpoints=${endpoints.length}`);
    for (const endpoint of endpoints) {
      if (!endpoint.enabled || !endpoint.hasApiKey) {
        console.log(`REAL_SOURCE_SKIP model=${endpoint.model} enabled=${endpoint.enabled} hasKey=${endpoint.hasApiKey}`);
        continue;
      }
      try {
        const llm = await source.resolveEndpointForLlm(endpoint.id);
        console.log(`REAL_SOURCE_OK model=${endpoint.model} keyLen=${llm.apiKey.length}`);
        if (llm.apiKey) resolved.push(llm);
      } catch (error) {
        console.log(`REAL_SOURCE_FAIL model=${endpoint.model} ${readableError(error)}`);
      }
    }
    // 搜索配置也带过去，调研阶段才能真实联网（不复制就只剩"搜索未启用"）
    try {
      const config = source.getSearchConfig();
      if (config.enabled) {
        const credentials = await source.getSearchCredentials();
        if (credentials?.apiKey) {
          search = {
            provider: credentials.provider,
            apiKey: credentials.apiKey,
            maxResults: credentials.maxResults,
          };
          console.log(`REAL_SEARCH_OK provider=${search.provider} maxResults=${search.maxResults}`);
        }
      }
    } catch (error) {
      console.log(`REAL_SEARCH_SKIP ${readableError(error)}`);
    }
  } finally {
    source.close();
  }
  if (resolved.length < 2) throw new Error(`真实端点不足（${resolved.length} 个），至少需要两个不同密钥`);
  return { endpoints: resolved, search };
}

function createDatabaseIpc(db, cipher) {
  registerSettingsIpc(db, cipher);
  registerRoleIpc(db);
  registerQuotaIpc(db, (state) => broadcast("quota:event", state));
  registerManualIpc();
  registerCcSwitchIpc(db);
  registerFileIpc();
  registerWorkspaceIpc(db);
}

function broadcast(channel, payload) {
  for (const target of BrowserWindow.getAllWindows()) {
    if (!target.isDestroyed()) target.webContents.send(channel, payload);
  }
}

/**
 * 全流程真实冒烟（REAL_SCENARIO=full）：
 * 需求只说「用单个 HTML 文件做待办清单」，完全不提后端；
 * 断言任务划分跳过后端，然后逐步人工审查、退回修改、暂停补充续跑，跑到 completed。
 */
async function runFullScenario(window) {
  const requirement =
    "用单个 HTML 文件做一个待办清单页面：一个输入框、一个列表，每项可以删除，能在浏览器里直接打开使用。";
  const detailOf = (runId) => engine.getRun(runId);
  const statusOf = (runId) => detailOf(runId).run.status;

  await evalJs(window, "document.querySelector('[data-testid=\"home-new-chat\"]')?.click()");
  await sleep(300);
  await evalJs(
    window,
    `(() => {
      const input = document.querySelector('[data-testid="home-composer-input"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(requirement)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await sleep(300);
  const runCountBefore = database.listRuns(true).length;
  await evalJs(window, "document.querySelector('[data-testid=\"home-composer-submit\"]').click()");
  const runId = await waitFor(
    "创建运行",
    () =>
      database
        .listRuns(true)
        .find((run) => run.projectName.includes("待办") || run.projectName.includes("HTML"))?.id ?? null,
    (value) => Boolean(value),
    30_000,
  );
  assert.ok(database.listRuns(true).length > runCountBefore, "UI 提交后没有创建运行");
  console.log(`FULL_RUN_STARTED run=${runId}`);

  let pauses = 0;
  let rejected = false;
  let supplemented = false;
  const deadline = Date.now() + 50 * 60_000;

  while (Date.now() < deadline) {
    const detail = detailOf(runId);
    const status = detail.run.status;

    if (status === "failed") {
      throw new Error(`真实运行失败：${detail.run.error ?? "未知错误"}`);
    }
    if (status === "completed") break;

    if (status === "awaiting_input") {
      await engine.sendMessage(runId, "按你的判断执行：只要一个单文件 HTML，列表项带删除按钮。");
      await sleep(800);
      continue;
    }

    if (status === "awaiting_review") {
      // 状态事件先到、React 后渲染：等卡片真正出现再断言
      await waitFor(
        "步骤确认卡渲染",
        () => evalJs(window, `document.querySelector('.home-review')?.dataset.reviewKind ?? ''`),
        (value) => value === "step",
        20_000,
      );
      const review = detailOf(runId).run.review;
      assert.ok(review, "等待确认但缺少 review");
      assert.equal(review.kind, "step", `确认类型异常：${review.kind}`);
      const card = await evalJs(
        window,
        `({
          title: document.querySelector('#home-review-title')?.textContent ?? '',
          primary: document.querySelector('.home-review-actions .button-primary')?.textContent ?? '',
          panes: document.querySelectorAll('.home-review-step').length,
          kind: document.querySelector('.home-review')?.dataset.reviewKind ?? ''
        })`,
      );
      assert.equal(card.kind, "step");
      assert.match(card.title, /步骤确认/);
      assert.ok(card.panes >= 1, "步骤确认卡未展示产出");
      pauses += 1;
      console.log(`FULL_REVIEW_${pauses}_OK stages=${review.stages.join("/")} panes=${card.panes}`);
      if (pauses === 1) {
        const plan = detailOf(runId).run.plan;
        const backendRole = plan?.roles.find((role) => role.role === "backend");
        const backendStage = plan?.stages.find((stage) => stage.id === "DEV_BACKEND");
        console.log(`FULL_PLAN scope=${plan?.scope} backendRole=${backendRole?.needed} backendStage=${backendStage?.needed} skipped=${plan?.skipped.map((item) => item.id).join("/") || "none"} roles=${plan?.roles.filter((role) => role.needed).map((role) => role.role).join("/")}`);
      }
      await screenshot(window, `full-${String(pauses).padStart(2, "0")}-review.png`);

      // 第一次暂停：测试「修改」——退回给管理模型判断重做起点
      if (!rejected) {
        rejected = true;
        await evalJs(
          window,
          `Array.from(document.querySelectorAll('.home-review-actions .button')).find((node) => node.textContent === '退回修改').click()`,
        );
        await sleep(300);
        const modes = await evalJs(
          window,
          `Array.from(document.querySelectorAll('.home-reject-option')).map((node) => ({ text: node.textContent, active: node.classList.contains('is-active') }))`,
        );
        assert.ok(modes.some((item) => item.active && item.text.includes("管理模型")), "默认未选择管理模型判断");
        await evalJs(
          window,
          `(() => {
            const area = document.querySelector('.home-review-reject textarea');
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(area, '范围确认：只要一个单文件 HTML 页面，列表项右侧都有删除按钮，页面标题用「我的待办」；不要生成其他文件。');
            area.dispatchEvent(new Event('input', { bubbles: true }));
          })()`,
        );
        await sleep(200);
        await evalJs(
          window,
          `Array.from(document.querySelectorAll('.home-review-actions .button')).find((node) => node.textContent.includes('提交修改意见')).click()`,
        );
        const route = await waitFor(
          "管理模型判断重做起点",
          () => {
            const current = detailOf(runId);
            return {
              status: current.run.status,
              decision: current.messages.find((message) => message.kind === "decision")?.content ?? "",
            };
          },
          (value) => Boolean(value.decision) || value.status === "failed",
          180_000,
        );
        assert.ok(route.decision, "管理模型没有给出重做起点");
        console.log(`FULL_MODIFY_OK decision=${route.decision.replace(/\s+/g, " ").slice(0, 120)}`);
        await screenshot(window, "full-modify-decision.png");
        continue;
      }

      // 其余暂停：人工审查通过，交给下一个 AI
      await evalJs(window, "document.querySelector('.home-review-actions .button-primary').click()");
      const afterConfirm = await waitFor(
        "确认后继续",
        () => statusOf(runId),
        (value) => value !== "awaiting_review",
        60_000,
      );

      // 第一次进入 running：测试「暂停 + 补充说明 + 断点重续」
      if (!supplemented && afterConfirm === "running") {
        await waitFor(
          "暂停按钮出现",
          () =>
            evalJs(
              window,
              "Boolean(Array.from(document.querySelectorAll('.home-composer-actions .wb-button')).find((node) => node.textContent.trim() === '暂停'))",
            ),
          Boolean,
          30_000,
        );
        const doneBefore = new Map(
          detailOf(runId)
            .stages.filter((stage) => stage.status === "succeeded")
            .map((stage) => [stage.stage, stage.startedAt]),
        );
        await evalJs(
          window,
          `Array.from(document.querySelectorAll('.home-composer-actions .wb-button')).find((node) => node.textContent.trim() === '暂停').click()`,
        );
        await waitFor("运行暂停", () => statusOf(runId), (value) => value === "paused", 30_000);
        const mode = await waitFor(
          "继续模式",
          () => evalJs(window, "document.querySelector('.home-composer')?.dataset.mode ?? ''"),
          (value) => value === "continue",
          15_000,
        );
        assert.equal(mode, "continue", `暂停后输入区模式异常：${mode}`);
        await evalJs(
          window,
          `(() => {
            const input = document.querySelector('[data-testid="home-composer-input"]');
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(input, '补充说明：页面标题用「我的待办」，每个列表项右侧放一个「删除」按钮，样式保持简洁。');
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`,
        );
        await sleep(200);
        await evalJs(window, "document.querySelector('[data-testid=\"home-composer-submit\"]').click()");
        await waitFor(
          "补充说明入库并续跑",
          () => {
            const current = detailOf(runId);
            return {
              status: current.run.status,
              messages: current.messages.map((message) => message.content),
            };
          },
          (value) =>
            value.messages.some((content) => content.includes("每个列表项右侧")) &&
            value.status !== "paused",
          60_000,
        );
        const after = detailOf(runId);
        for (const [stage, startedAt] of doneBefore) {
          assert.equal(
            after.stages.find((item) => item.stage === stage)?.startedAt,
            startedAt,
            `暂停续跑后 ${stage} 被重跑了`,
          );
        }
        supplemented = true;
        console.log(`FULL_SUPPLEMENT_OK completedStages=${doneBefore.size}`);
        await screenshot(window, "full-supplement.png");
      }
      continue;
    }

    await sleep(500);
  }

  const final = detailOf(runId);
  assert.equal(final.run.status, "completed", `运行未跑完：${final.run.status} ${final.run.error ?? ""}`);
  assert.ok(final.run.plan, "运行完成但缺少计划");

  // 匹配输出是否有效：没提后端时，任务划分应跳过 backend / DEV_BACKEND
  const backendRole = final.run.plan.roles.find((role) => role.role === "backend");
  assert.equal(backendRole?.needed, false, `后端角色没有被跳过：${JSON.stringify(backendRole)}`);
  assert.equal(
    final.run.plan.stages.find((stage) => stage.id === "DEV_BACKEND")?.needed,
    false,
    "阶段计划没有跳过后端开发",
  );
  assert.equal(final.stages.find((stage) => stage.stage === "DEV_BACKEND")?.status, "skipped");
  const frontendStage = final.stages.find((stage) => stage.stage === "DEV_FRONTEND");
  assert.equal(frontendStage?.status, "succeeded", `前端开发未成功：${frontendStage?.status}`);
  assert.equal(frontendStage?.role, "frontend");
  const output = frontendStage.output;
  assert.ok(output && Array.isArray(output.files) && output.files.length > 0, "前端没有产出文件");
  const htmlFile = output.files.find((file) => /\.html?$/i.test(file.path)) ?? output.files[0];
  assert.match(htmlFile.content, /<html|<!doctype/i, "前端产出不是有效 HTML");
  assert.ok(existsSync(path.join(workspaceDir, htmlFile.path)), `HTML 未写入工作区：${htmlFile.path}`);

  const quota = database.getQuotaState();
  const frontendEndpoint = quota.endpoints.find((endpoint) => endpoint.roles.includes("frontend"));
  assert.ok(frontendEndpoint, "前端角色没有绑定端点");
  const uiModels = await evalJs(
    window,
    `Array.from(new Set(Array.from(document.querySelectorAll('.chat-model')).map((node) => node.textContent.trim()).filter(Boolean)))`,
  );
  assert.ok(uiModels.length >= 2, `界面只显示了 ${uiModels.length} 个模型：${uiModels.join(",")}`);

  console.log(`FULL_DONE pauses=${pauses} stages=${final.stages.map((stage) => `${stage.stage}:${stage.status}`).join(",")}`);
  console.log(
    `FULL_ROLE_MATCH_OK backend=skipped frontend=${frontendEndpoint.model} file=${htmlFile.path} models=${uiModels.join("|")}`,
  );
  await screenshot(window, "full-completed.png");
}

/**
 * 最小冒烟（REAL_SCENARIO=mini）：只证明「角色匹配跳过没提到的后端 + 前端真的产出 HTML + 流程能跑完」。
 * 需求里把任务组定清楚（只写 HTML、直接验收），不再逐阶段做大量退回/补充。
 */
async function runMiniScenario(window) {
  const requirement =
    "用单个 HTML 文件做一个待办清单页面：一个输入框、一个列表，每项可以删除；只要这个 HTML 文件，不用调研、不用 UI 稿、不用任务拆解，写完直接验收。";
  const detailOf = (runId) => engine.getRun(runId);
  const statusOf = (runId) => detailOf(runId).run.status;

  await evalJs(window, "document.querySelector('[data-testid=\"home-new-chat\"]')?.click()");
  await sleep(300);
  await evalJs(
    window,
    `(() => {
      const input = document.querySelector('[data-testid="home-composer-input"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(requirement)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await sleep(300);
  await evalJs(window, "document.querySelector('[data-testid=\"home-composer-submit\"]').click()");
  const runId = await waitFor(
    "创建运行",
    () =>
      database
        .listRuns(true)
        .find((run) => run.projectName.includes("待办") || run.projectName.includes("HTML"))?.id ?? null,
    (value) => Boolean(value),
    30_000,
  );
  console.log(`MINI_RUN_STARTED run=${runId}`);

  let pauses = 0;
  let frontendChecked = false;
  let acceptanceChecked = false;
  const deadline = Date.now() + 20 * 60_000;

  while (Date.now() < deadline) {
    const detail = detailOf(runId);
    const status = detail.run.status;
    if (status === "failed") throw new Error(`真实运行失败：${detail.run.error ?? "未知错误"}`);
    if (status === "completed") break;

    if (status === "awaiting_input") {
      await engine.sendMessage(runId, "按你的判断执行：只要一个单文件 HTML，列表带删除按钮。");
      await sleep(800);
      continue;
    }

    if (status === "awaiting_review") {
      await waitFor(
        "步骤确认卡渲染",
        () => evalJs(window, `document.querySelector('.home-review')?.dataset.reviewKind ?? ''`),
        (value) => value === "step",
        20_000,
      );
      const review = detailOf(runId).run.review;
      assert.ok(review);
      assert.equal(review.kind, "step");
      const ui = await waitFor(
        "确认面板布局",
        () =>
          evalJs(
            window,
            `(() => {
              const slot = document.querySelector('.home-review-slot');
              const card = document.querySelector('.home-review');
              const composer = document.querySelector('.home-composer');
              return {
                slot: Boolean(slot),
                slotHeight: slot ? Math.round(slot.getBoundingClientRect().height) : 0,
                cardHeight: card ? Math.round(card.getBoundingClientRect().height) : 0,
                composerDisplay: composer ? getComputedStyle(composer).display : 'missing',
                title: document.querySelector('#home-review-title')?.textContent ?? '',
              };
            })()`,
          ),
        (value) => Boolean(value.slot) && value.cardHeight >= 120,
        15_000,
      );
      assert.equal(ui.slot, true, "确认面板没有占用输入框位置");
      assert.ok(ui.cardHeight >= 120, `确认面板不可见：${ui.cardHeight}`);
      assert.equal(ui.composerDisplay, "none", "等待确认时输入框仍然可见");
      assert.match(ui.title, /步骤确认/);
      pauses += 1;
      console.log(`MINI_REVIEW_${pauses}_OK stages=${review.stages.join("/")} slot=${ui.slotHeight}px card=${ui.cardHeight}px`);
      if (pauses === 1) {
        const plan = detailOf(runId).run.plan;
        const backendRole = plan?.roles.find((role) => role.role === "backend");
        const backendStage = plan?.stages.find((stage) => stage.id === "DEV_BACKEND");
        console.log(
          `MINI_PLAN scope=${plan?.scope} backendRole=${backendRole?.needed} backendStage=${backendStage?.needed} skipped=${plan?.skipped.map((item) => item.id).join("/") || "none"}`,
        );
      }

      if (review.stages.includes("DEV_FRONTEND") && !frontendChecked) {
        const record = detailOf(runId).stages.find((stage) => stage.stage === "DEV_FRONTEND");
        const files = record?.output?.files;
        assert.ok(Array.isArray(files) && files.length > 0, "前端阶段没有产出文件");
        const html = files.find((file) => /\.html?$/i.test(file.path)) ?? files[0];
        assert.match(html.content, /<html|<!doctype/i, "前端产出不是有效 HTML");
        frontendChecked = true;
        console.log(
          `MINI_FRONTEND_OK files=${files.map((file) => file.path).join(",")} htmlLen=${html.content.length} natural=${Boolean(record?.output?._naturalOutput)}`,
        );
      }
      if (review.stages.includes("ACCEPTANCE")) {
        acceptanceChecked = true;
      }
      await screenshot(window, `mini-${String(pauses).padStart(2, "0")}-review.png`);
      await evalJs(window, "document.querySelector('.home-review-actions .button-primary').click()");
      await waitFor("确认后继续", () => statusOf(runId), (value) => value !== "awaiting_review", 60_000);
      continue;
    }

    await sleep(500);
  }

  const final = detailOf(runId);
  assert.equal(final.run.status, "completed", `运行未跑完：${final.run.status} ${final.run.error ?? ""}`);
  const backendRole = final.run.plan?.roles.find((role) => role.role === "backend");
  assert.equal(backendRole?.needed, false, "任务划分没有跳过后端角色");
  assert.equal(final.run.plan?.stages.find((stage) => stage.id === "DEV_BACKEND")?.needed, false);
  assert.equal(final.stages.find((stage) => stage.stage === "DEV_BACKEND")?.status, "skipped");
  assert.equal(frontendChecked, true, "没有验证到前端 HTML 产出");
  assert.equal(acceptanceChecked, true, "没有走到验收");
  console.log(`MINI_DONE pauses=${pauses} stages=${final.stages.map((stage) => `${stage.stage}:${stage.status}`).join(",")}`);
  console.log("MINI_OK backend=skipped frontend=html acceptance=reviewed");
  await screenshot(window, "mini-completed.png");
}

async function main() {
  userDataDir = mkdtempSync(path.join(os.tmpdir(), "aiworkflow-realsmoke-"));
  workspaceDir = mkdtempSync(path.join(os.tmpdir(), "aiworkflow-realworkspace-"));
  app.setPath("userData", userDataDir);
  // safeStorage 在 Windows 上用 profile 里的 Local State 保存加密密钥；
  // 换 userData 后必须把原 profile 的 Local State 一起带过来，否则旧密钥解不开。
  const realProfile = path.join(app.getPath("appData"), "aiworkflow");
  if (existsSync(path.join(realProfile, "Local State"))) {
    copyFileSync(path.join(realProfile, "Local State"), path.join(userDataDir, "Local State"));
  } else {
    throw new Error(`找不到原配置的 Local State：${realProfile}`);
  }
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["*://fonts.googleapis.com/*"] }, (_details, callback) => callback({ cancel: true }));
  mkdirSync(artifacts, { recursive: true });

  const cipher = new ElectronSecretCipher();
  const imported = await importRealEndpoints(cipher);
  const realEndpoints = imported.endpoints;
  console.log(`REAL_ENDPOINTS_OK imported=${realEndpoints.length} models=${realEndpoints.map((item) => item.model).join(",")}`);

  // 隔离库：重新保存端点（会重新用 safeStorage 加密）
  database = new AppDatabase(path.join(userDataDir, "aiworkflow.db"), cipher);
  if (imported.search) {
    await database.saveSearchConfig({
      provider: imported.search.provider,
      apiKey: imported.search.apiKey,
      maxResults: imported.search.maxResults,
      enabled: true,
    });
  }
  const saved = [];
  for (const endpoint of realEndpoints) {
    const record = await database.saveEndpoint({
      provider: endpoint.provider,
      baseUrl: endpoint.baseUrl,
      model: endpoint.model,
      apiKey: endpoint.apiKey,
      supportsReasoning: false,
      enabled: true,
    });
    saved.push({ ...endpoint, id: record.id });
  }

  // 角色匹配：按模型名挑端点；manager 必须与其他角色不同密钥（不同端点天然满足）
  const findModel = (pattern) => {
    const hit = saved.find((item) => pattern.test(item.model) || pattern.test(item.baseUrl));
    return hit ?? saved[saved.length - 1];
  };
  const manager = findModel(/luna|gpt|momo/i);
  const dispatcher = findModel(/deepseek/i);
  const product = findModel(/glm|qwen/i) ?? dispatcher;
  const uiux = findModel(/minimax|abab/i) ?? product;
  const frontend = uiux;
  const roleMap = {
    manager,
    dispatcher,
    researcher: dispatcher,
    backend: dispatcher,
    tester: dispatcher,
    acceptance: dispatcher,
    product,
    architect: product,
    uiux,
    frontend,
  };
  for (const [role, endpoint] of Object.entries(roleMap)) {
    database.setRoleBinding(role, endpoint.id);
  }
  const bindingState = await database.getRoleBindingState();
  assert.equal(bindingState.runnable, true, `角色绑定不可运行：${bindingState.issues.map((item) => item.message).join("；")}`);
  const distinctManager = saved.filter((item) => item.id !== manager.id && item.model === manager.model);
  console.log(
    `REAL_ROLE_MATCH_OK runnable=${bindingState.runnable} manager=${manager.model} dispatcher=${dispatcher.model} product=${product.model} frontend=${frontend.model} sameModelOther=${distinctManager.length}`,
  );

  // 真实连通性：每个端点发一条极小的请求，避免跑到一半才发现 401
  for (const endpoint of saved) {
    const ping = await streamChat({
      endpoint: { provider: endpoint.provider, baseUrl: endpoint.baseUrl, model: endpoint.model },
      apiKey: endpoint.apiKey,
      messages: [
        { role: "system", content: "只回复两个字：可用" },
        { role: "user", content: "连通性测试" },
      ],
      maxTokens: 8,
      temperature: 0,
      timeoutMs: 45_000,
    });
    assert.ok(ping.ok, `端点 ${endpoint.model} 不可用：${ping.error ?? "未知错误"}`);
    console.log(`REAL_PING_OK model=${endpoint.model} latency=${ping.latencyMs}ms`);
  }

  database.setWorkspacePath(workspaceDir);
  database.setAiLevel("low");
  database.setStepReviewEnabled(true);

  createDatabaseIpc(database, cipher);
  const approvals = new ApprovalHub();
  approvals.onRequest((request) => broadcast("actions:approval", request));
  const interceptor = new ActionInterceptor(database, approvals);
  registerActionIpc(interceptor, approvals);
  registerPermissionIpc(database, interceptor, (state) => broadcast("permissions:event", state));
  engine = new WorkflowEngine(
    database,
    (mode, failStages) =>
      mode === "real"
        ? new LlmStageExecutor({
            database,
            interceptor,
            onUsage: (state) => broadcast("quota:event", state),
          })
        : new MockStageExecutor({ failStages }),
    { onUsage: (state) => broadcast("quota:event", state) },
  );
  engine.onEvent((event) => broadcast("workflow:event", event));
  registerWorkflowIpc(engine);
  registerLlmIpc(database, (delta) => broadcast("llm:delta", delta), (state) => broadcast("quota:event", state));
  registerWindowIpc();
  ipcMain.handle("shell:get-info", () => ({
    shellVersion: "0.0.0-realsmoke",
    electronVersion: process.versions.electron ?? "",
    appDir: root,
    appVersion: "0.1.0",
    appName: "AIWorkflow",
  }));

  const window = createAppWindow({
    preloadPath: path.join(root, "dist-electron/preload/preload.js"),
    rendererFile: path.join(root, "dist/index.html"),
    show: true,
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    console.log(`RENDERER_GONE reason=${details.reason} exitCode=${details.exitCode}`);
  });
  await window.loadFile(path.join(root, "dist/index.html"));
  await waitFor("首页加载", () => evalJs(window, "Boolean(document.querySelector('.home-composer'))"), Boolean);

  if (process.env.REAL_SCENARIO === "full") {
    await runFullScenario(window);
    console.log("REAL_AI_SMOKE_OK");
    window.destroy();
    return;
  }

  if (process.env.REAL_SCENARIO === "mini") {
    await runMiniScenario(window);
    console.log("REAL_AI_SMOKE_OK");
    window.destroy();
    return;
  }

  const runCountBefore = database.listRuns(true).length;
  await evalJs(
    window,
    `(() => {
      const input = document.querySelector('[data-testid="home-composer-input"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(REQUIREMENT)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await sleep(300);
  await evalJs(window, "document.querySelector('[data-testid=\"home-composer-submit\"]').click()");

  const runId = await waitFor(
    "运行创建",
    () => database.listRuns(true).find((run) => run.id !== "" && run.projectName.includes("纯前端"))?.id ?? null,
    (value) => Boolean(value),
    30_000,
  );
  assert.ok(database.listRuns(true).length > runCountBefore, "UI 提交后没有创建运行");
  console.log(`REAL_RUN_STARTED run=${runId}`);

  const getDetail = () => engine.getRun(runId);
  const statusOf = () => getDetail().run.status;

  // 1) 人工审查：第一个业务阶段（TRIAGE）完成后应停下
  const firstPause = await waitFor(
    "TRIAGE 步骤确认",
    async () => {
      const detail = getDetail();
      // 任务划分官可能先反问：自动回答一个最小范围，再继续等确认暂停
      if (detail.run.status === "awaiting_input") {
        await engine.sendMessage(runId, "按你的判断执行：纯前端单文件页面，不需要后端、数据库与自动化测试。");
      }
      return { status: detail.run.status, review: detail.run.review, error: detail.run.error };
    },
    (value) => value.status === "awaiting_review" && value.review?.kind === "step",
    240_000,
  );
  const firstDetail = getDetail();
  assert.ok(firstDetail.run.review.stages.length > 0, "步骤确认缺少阶段");
  assert.ok(firstDetail.run.plan, "缺少任务划分计划");
  assert.ok(firstDetail.run.plan.roles.length >= 6, "计划缺少角色级任务");
  const card = await evalJs(
    window,
    `({
      title: document.querySelector('#home-review-title')?.textContent ?? '',
      primary: document.querySelector('.home-review-actions .button-primary')?.textContent ?? '',
      roles: document.querySelector('.home-plan')?.textContent ?? '',
      panes: document.querySelectorAll('.home-review-step').length
    })`,
  );
  assert.match(card.title, /步骤确认/);
  assert.match(card.primary, /确认并交给下一个 AI/);
  assert.ok(card.panes >= 1, "步骤确认卡未展示本阶段产出");
  console.log(
    `REAL_TRIAGE_REVIEW_OK scope=${firstDetail.run.plan.scope} roles=${firstDetail.run.plan.roles.filter((role) => role.needed).map((role) => role.role).join("/")} skipped=${firstDetail.run.plan.skipped.map((item) => item.id).join("/") || "none"}`,
  );
  await screenshot(window, "01-triage-review.png");

  // 2) 修改：退回给管理模型判断重做起点
  await evalJs(window, `Array.from(document.querySelectorAll('.home-review-actions .button')).find((node) => node.textContent === '退回修改').click()`);
  await sleep(300);
  const modeState = await evalJs(
    window,
    `Array.from(document.querySelectorAll('.home-reject-option')).map((node) => ({ text: node.textContent, active: node.classList.contains('is-active') }))`,
  );
  assert.ok(modeState.some((item) => item.active && item.text.includes("管理模型")), "默认未选择由管理模型判断起点");
  await evalJs(
    window,
    `(() => {
      const textarea = document.querySelector('.home-review-reject textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, '范围太大：只要一个纯前端单文件页面，一个输入框加一个列表，能删除即可；不要后端、数据库和自动化测试。');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await sleep(200);
  await evalJs(window, `Array.from(document.querySelectorAll('.home-review-actions .button')).find((node) => node.textContent.includes('提交修改意见')).click()`);

  const routeState = await waitFor(
    "管理模型判断重做起点",
    async () => {
      const detail = getDetail();
      const decision = detail.messages.find((message) => message.kind === "decision");
      return {
        status: detail.run.status,
        decision: decision?.content ?? "",
        current: detail.run.currentStage,
        plan: detail.run.plan,
        error: detail.run.error,
      };
    },
    (value) => Boolean(value.decision) || value.status === "failed",
    180_000,
  );
  assert.ok(routeState.decision, `管理模型没有给出重做起点：${routeState.error ?? routeState.status}`);
  assert.notEqual(routeState.status, "failed", `退回后运行失败：${routeState.error ?? ""}`);
  console.log(`REAL_ROUTE_OK from=${routeState.current} planScope=${routeState.plan?.scope ?? "(重新判断中)"} decision=${routeState.decision.replace(/\s+/g, " ").slice(0, 120)}`);
  await screenshot(window, "02-route-decision.png");

  // 3) 人工审查：等重做后的下一个暂停
  const secondPause = await waitFor(
    "重做后的步骤确认",
    async () => {
      const detail = getDetail();
      if (detail.run.status === "awaiting_input") {
        return { status: detail.run.status, questions: detail.run.questions };
      }
      return { status: detail.run.status, review: detail.run.review, error: detail.run.error };
    },
    (value) =>
      (value.status === "awaiting_review" && value.review?.kind === "step") ||
      value.status === "failed" ||
      value.status === "completed",
    240_000,
  );
  if (secondPause.status === "awaiting_input") {
    // 真实模型可能会反问：回答后继续等暂停
    await evalJs(
      window,
      `(async () => {
        const run = (await window.aiWorkflow.workflow.list()).find((item) => item.projectName.includes('纯前端'));
        await window.aiWorkflow.workflow.sendMessage(run.id, '按你的判断执行：纯前端单文件，不需要后端与自动化测试。');
      })()`,
    );
    await waitFor(
      "回答后步骤确认",
      () => getDetail().run.status,
      (status) => status === "awaiting_review" || status === "failed",
      240_000,
    );
  }
  assert.equal(getDetail().run.status, "awaiting_review", `重做后未进入确认：${getDetail().run.error ?? getDetail().run.status}`);
  await screenshot(window, "03-second-review.png");

  // 记录已成功阶段，用来验证暂停续跑不会重跑它们
  const doneBefore = new Map(
    getDetail()
      .stages.filter((stage) => stage.status === "succeeded")
      .map((stage) => [stage.stage, stage.startedAt]),
  );
  assert.ok(doneBefore.size >= 1, "确认前应有已成功阶段");

  // 4) 确认后立刻暂停，验证断点重续 + 补充说明
  await evalJs(window, `document.querySelector('.home-review-actions .button-primary').click()`);
  await waitFor("运行恢复", () => statusOf(), (status) => status === "running" || status === "awaiting_review", 30_000);
  await waitFor(
    "暂停按钮出现",
    () => evalJs(window, "Boolean(Array.from(document.querySelectorAll('.home-composer-actions .wb-button')).find((node) => node.textContent.trim() === '暂停'))"),
    Boolean,
    30_000,
  );
  await evalJs(window, `Array.from(document.querySelectorAll('.home-composer-actions .wb-button')).find((node) => node.textContent.trim() === '暂停').click()`);
  const paused = await waitFor("运行暂停", () => statusOf(), (status) => status === "paused", 30_000);
  const composerMode = await evalJs(window, "document.querySelector('.home-composer')?.dataset.mode ?? ''");
  assert.equal(composerMode, "continue", `暂停后输入区模式异常：${composerMode}`);
  console.log(`REAL_PAUSE_OK status=${paused} mode=${composerMode}`);
  await screenshot(window, "04-paused.png");

  await evalJs(
    window,
    `(() => {
      const input = document.querySelector('[data-testid="home-composer-input"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '补充说明：列表项右侧加一个「删除」按钮，点击后立即移除；页面标题用「我的待办」。');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await sleep(200);
  await evalJs(window, `document.querySelector('[data-testid="home-composer-submit"]').click()`);
  await waitFor(
    "补充说明入库",
    async () => getDetail().messages.map((message) => message.content),
    (messages) => messages.some((content) => content.includes("列表项右侧加一个")),
    30_000,
  );
  await waitFor("续跑", () => statusOf(), (status) => status === "running" || status === "awaiting_review" || status === "completed", 30_000);
  const afterResume = getDetail();
  for (const [stage, startedAt] of doneBefore) {
    const current = afterResume.stages.find((item) => item.stage === stage);
    assert.equal(current?.startedAt, startedAt, `暂停续跑后 ${stage} 被重跑了`);
  }
  console.log(`REAL_RESUME_OK completedStages=${doneBefore.size} messages=${afterResume.messages.length}`);

  // 5) 下一轮确认卡（补充说明生效后再停下）
  const thirdPause = await waitFor(
    "补充说明后的步骤确认",
    () => getDetail().run.status,
    (status) => status === "awaiting_review" || status === "completed" || status === "failed",
    300_000,
  );
  assert.equal(thirdPause, "awaiting_review", `补充说明后未进入确认：${getDetail().run.error ?? thirdPause}`);
  const thirdCard = await evalJs(
    window,
    `({ title: document.querySelector('#home-review-title')?.textContent ?? '', panes: document.querySelectorAll('.home-review-step').length })`,
  );
  assert.match(thirdCard.title, /步骤确认/);
  console.log(`REAL_THIRD_REVIEW_OK title=${thirdCard.title.replace(/\s+/g, "")}`);
  await screenshot(window, "05-third-review.png");

  // 6) 角色匹配：UI 上每个阶段显示负责模型；额度端点角色对应绑定
  const quota = database.getQuotaState();
  for (const [role, endpoint] of Object.entries(roleMap)) {
    const bound = quota.endpoints.find((item) => item.endpointId === endpoint.id)?.roles ?? [];
    assert.ok(bound.includes(role), `额度端点 ${endpoint.model} 缺少角色 ${role}`);
  }
  const stageRoles = getDetail().stages.filter((stage) => stage.role).map((stage) => `${stage.stage}=${stage.role}`);
  const uiModels = await evalJs(
    window,
    `Array.from(new Set(Array.from(document.querySelectorAll('.chat-model')).map((node) => node.textContent.trim()).filter(Boolean)))`,
  );
  assert.ok(uiModels.length >= 2, `界面只显示了 ${uiModels.length} 个模型：${uiModels.join(",")}`);
  console.log(`REAL_ROLE_MATCH_UI_OK models=${uiModels.join(" | ")} stages=${stageRoles.slice(0, 6).join(",")}`);

  // 停止后续花费：放弃运行
  await evalJs(window, `Array.from(document.querySelectorAll('.home-review-actions .button')).find((node) => node.textContent.includes('放弃整个运行')).click()`);
  await waitFor("运行结束", () => statusOf(), (status) => status === "cancelled" || status === "completed", 30_000);
  console.log(`REAL_RUN_ENDED status=${statusOf()}`);

  console.log("REAL_AI_SMOKE_OK");
  window.destroy();
}

main()
  .then(() => {
    database?.close();
    database = undefined;
    for (const dir of [userDataDir, workspaceDir]) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 句柄可能还占用一会儿，失败不影响测试结论
      }
    }
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    try {
      database?.close();
    } catch {}
    app.exit(1);
  });



