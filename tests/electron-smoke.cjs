const { app, BrowserWindow, ipcMain, session } = require("electron");
const assert = require("node:assert/strict");
const { mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { AppDatabase } = require("../dist-electron/main/database.js");
const { ElectronSecretCipher } = require("../dist-electron/main/electron-cipher.js");
const { registerSettingsIpc, registerRoleIpc, registerWorkflowIpc, registerActionIpc, registerLlmIpc, registerQuotaIpc, registerPermissionIpc, registerManualIpc, registerCcSwitchIpc, registerFileIpc, registerWorkspaceIpc } = require("../dist-electron/main/ipc.js");
const { createAppWindow, registerWindowIpc } = require("../dist-electron/main/app-window.js");
const { MockStageExecutor } = require("../dist-electron/main/stage-executor.js");
const { LlmStageExecutor } = require("../dist-electron/main/llm-stage-executor.js");
const { WorkflowEngine } = require("../dist-electron/main/workflow-engine.js");
const { ApprovalHub } = require("../dist-electron/main/approval-hub.js");
const { ActionInterceptor } = require("../dist-electron/main/action-interceptor.js");

const root = path.resolve(__dirname, "..");
let database;
let server;
let userDataDir = "";

function createSseServer(pieces) {
  return http.createServer((request, response) => {
    if (!request.url?.includes("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    let index = 0;
    const timer = setInterval(() => {
      if (index < pieces.length) {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: pieces[index] } }] })}\n\n`);
        index += 1;
        return;
      }
      clearInterval(timer);
      response.write("data: [DONE]\n\n");
      response.end();
    }, 40);
  });
}

/** 等待界面完成重绘，避免截图拿到上一帧 */
async function settle(window, delayMs = 600) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  // 窗口被其他窗口遮挡时 requestAnimationFrame 可能长期不触发，必须留超时兜底
  await window.webContents.executeJavaScript(
    `new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve(true);
      };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 1200);
    })`,
    true,
  );
}

/**
 * 刷新页面并等待重绘。
 * 离线环境下 Google Fonts 请求可能迟迟不结束，did-finish-load 会一直不触发；
 * 这里用 1.5 秒兜底，DOM 可查询即可继续（字体失败会回退系统字体）。
 */
async function reloadWindow(window, delayMs = 700) {
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    window.webContents.once("did-finish-load", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  window.webContents.reload();
  await loaded;
  await settle(window, delayMs);
}

/**
 * 轮询界面状态直到满足条件：不依赖固定 sleep，也不依赖展示文案。
 * 超时后抛出最后一次取值，方便定位是哪个选择器/状态没有落定。
 */
async function waitFor(window, label, expression, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await window.webContents.executeJavaScript(expression, true);
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待「${label}」超时，最后取值：${JSON.stringify(value)}`);
}

/** 按导航文字点击，避免新增导航项后索引漂移 */
async function clickNav(window, label) {
  const clicked = await window.webContents.executeJavaScript(
    `(() => {
      const node = Array.from(document.querySelectorAll('.nav-item')).find((item) => item.textContent.includes(${JSON.stringify(label)}));
      if (!node) return false;
      node.click();
      return true;
    })()`,
    true,
  );
  if (!clicked) {
    await window.webContents.executeJavaScript(
      "Array.from(document.querySelectorAll('.nav-item')).find((node) => node.textContent.includes('设置')).click()",
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    await window.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('.settings-tab')).find((node) => node.textContent.includes(${JSON.stringify(label)}))?.click()`,
      true,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 600));
}

async function run() {
  // 独立 userData：避免和用户正在运行的正式实例抢磁盘缓存（表现为 ERR_FAILED 加载失败）
  userDataDir = await mkdtemp(path.join(os.tmpdir(), "aiworkflow-smoke-"));
  app.setPath("userData", userDataDir);
  await app.whenReady();
  // 测试环境不访问 Google Fonts：离线时字体请求可能让渲染进程长时间停在 loading
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ["*://fonts.googleapis.com/*", "*://fonts.gstatic.com/*"] },
    (_details, callback) => callback({ cancel: true }),
  );
  const cipher = new ElectronSecretCipher();
  database = new AppDatabase(":memory:", cipher);
  registerSettingsIpc(database, cipher);
  registerRoleIpc(database);
  registerQuotaIpc(database, (state) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send("quota:event", state);
    }
  });

  const approvals = new ApprovalHub();
  approvals.onRequest((request) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send("actions:approval", request);
    }
  });
  const interceptor = new ActionInterceptor(database, approvals);
  registerActionIpc(interceptor, approvals);
  registerPermissionIpc(database, interceptor, (state) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send("permissions:event", state);
    }
  });
  registerManualIpc();
  registerCcSwitchIpc(database);
  registerFileIpc();
  registerWorkspaceIpc(database);

  const engine = new WorkflowEngine(database, (mode, failStages) =>
    mode === "real"
      ? new LlmStageExecutor({
          database,
          interceptor,
          onUsage: (state) => {
            for (const target of BrowserWindow.getAllWindows()) {
              if (!target.isDestroyed()) target.webContents.send("quota:event", state);
            }
          },
        })
      : new MockStageExecutor({ delayMs: 300, failStages }),
  );
  engine.onEvent((event) => {
    for (const target of BrowserWindow.getAllWindows()) {
      if (!target.isDestroyed()) target.webContents.send("workflow:event", event);
    }
  });
  registerWorkflowIpc(engine);
  registerLlmIpc(
    database,
    (delta) => {
      for (const target of BrowserWindow.getAllWindows()) {
        if (!target.isDestroyed()) target.webContents.send("llm:delta", delta);
      }
    },
    (state) => {
      for (const target of BrowserWindow.getAllWindows()) {
        if (!target.isDestroyed()) target.webContents.send("quota:event", state);
      }
    },
  );

  registerWindowIpc();
  ipcMain.handle("shell:get-info", () => ({
    shellVersion: "0.0.0-smoke",
    electronVersion: process.versions.electron ?? "",
    appDir: root,
    appVersion: "0.1.0-smoke",
    appName: "AIWorkflow",
  }));

  const window = createAppWindow({
    preloadPath: path.join(root, "dist-electron/preload/preload.js"),
    rendererFile: path.join(root, "dist/index.html"),
    show: true,
  });

  window.webContents.on("console-message", (_event, level, message, line, source) => {
    if (level >= 2) console.log(`RENDERER_CONSOLE level=${level} ${message} (${source}:${line})`);
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    console.log(`RENDERER_GONE reason=${details.reason} exitCode=${details.exitCode}`);
  });
  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    console.log(`PRELOAD_ERROR ${preloadPath} ${error?.message ?? error}`);
  });

  // 卡死定位：executeJavaScript 如果 120 秒不返回，直接把调用片段打出来，
  // 否则冒烟会无声地挂住（历史上出现过渲染进程/主进程失联的情况）。
  {
    const original = window.webContents.executeJavaScript.bind(window.webContents);
    window.webContents.executeJavaScript = (code, userGesture) => {
      const label = String(code).replace(/\s+/g, " ").trim().slice(0, 120);
      const startedAt = Date.now();
      return Promise.race([
        original(code, userGesture),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error(`EXEC_JS_TIMEOUT(120s)：${label}`)), 120_000);
        }),
      ]).finally(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed > 8_000) console.log(`EXEC_JS_SLOW ${elapsed}ms ${label}`);
      });
    };
  }

  await window.loadFile(path.join(root, "dist/index.html"));
  const state = await window.webContents.executeJavaScript(
    "window.aiWorkflow.settings.getState()",
    true,
  );
  assert.ok(Array.isArray(state.endpoints));
  assert.equal(state.searchConfig.provider, "tavily");
  assert.equal(state.storage.databasePath, ":memory:");

  server = http.createServer((request, response) => {
    if (request.url !== "/v1/models") {
      response.writeHead(404).end();
      return;
    }
    // 只接受已保存的那把密钥，顺带验证“编辑时留空 → 解密原密钥”真的生效
    if (request.headers.authorization !== "Bearer smoke-test-secret") {
      response.writeHead(401).end("unauthorized");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        data: [
          { id: "smoke-model-a", owned_by: "smoke" },
          { id: "o3-mini", owned_by: "smoke" },
        ],
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const savedState = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.saveEndpoint({
      provider: "custom",
      baseUrl: "http://127.0.0.1:${address.port}/v1",
      apiKey: "smoke-test-secret",
      model: "smoke-model",
      supportsReasoning: false,
      enabled: true
    })`,
    true,
  );
  assert.equal(savedState.endpoints.length, 1);
  assert.equal(savedState.endpoints[0].hasApiKey, true);
  assert.match(savedState.endpoints[0].keyFingerprint, /^[0-9a-f]{8}$/, "密钥指纹未生成");
  assert.equal(JSON.stringify(savedState).includes("smoke-test-secret"), false);

  const connectionResult = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.testEndpoint({
      id: "${savedState.endpoints[0].id}",
      provider: "custom",
      baseUrl: "http://127.0.0.1:${address.port}/v1",
      apiKey: "",
      model: "smoke-model",
      supportsReasoning: false,
      enabled: true
    })`,
    true,
  );
  assert.equal(connectionResult.ok, true, connectionResult.message);

  // 拉取供应商现有模型
  const modelList = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.listModels({
      provider: "custom",
      baseUrl: "http://127.0.0.1:${address.port}/v1",
      apiKey: "smoke-test-secret"
    })`,
    true,
  );
  assert.equal(modelList.ok, true, modelList.message);
  assert.equal(modelList.source, "remote");
  assert.equal(modelList.models.length, 2);
  assert.equal(modelList.models[1].reasoning, true, "o3-mini 应被标记为推理模型");
  console.log(`MODEL_LIST_OK count=${modelList.models.length}`);

  const deletedState = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.deleteEndpoint("${savedState.endpoints[0].id}")`,
    true,
  );
  assert.equal(deletedState.endpoints.length, 0);
  await new Promise((resolve) => server.close(resolve));
  server = undefined;

  // 导航与挂载断言只看结构（data-nav），不吃「模型接入」这类只存在于空态里的展示文案
  const renderState = await waitFor(
    window,
    "页面渲染出导航栏",
    `({
      navItems: Array.from(document.querySelectorAll('.primary-nav .nav-item')).map((node) => node.dataset.nav ?? ''),
      rootChildren: document.getElementById('root').children.length,
      background: getComputedStyle(document.documentElement).backgroundColor
    })`,
    (state) => state.rootChildren > 0 && state.navItems.length === 3,
  );
  assert.deepEqual(renderState.navItems, ["home", "workbench", "settings"], `导航栏入口异常：${renderState.navItems.join(",")}`);
  assert.equal(renderState.background, "rgb(16, 18, 15)", "样式表未正确加载");

  // 删除端点后额度栏应回到空态：独立用例，刷新后等状态落定再断言（原先与端点写入存在竞态）
  await new Promise((resolve) => {
    window.webContents.once("did-finish-load", resolve);
    window.webContents.reload();
  });
  const quotaEmpty = await waitFor(
    window,
    "删除端点后额度栏回到空态",
    `({
      cards: document.querySelectorAll('.quota-card').length,
      empty: document.querySelectorAll('[data-testid="quota-empty"]').length,
      nav: Array.from(document.querySelectorAll('.primary-nav .nav-item')).map((node) => node.dataset.nav ?? '')
    })`,
    (state) => state.cards === 0 && state.empty === 1 && state.nav.length === 3,
  );
  assert.equal(quotaEmpty.empty, 1, "删除端点后额度栏未回到空态");
  console.log(`QUOTA_EMPTY_OK cards=${quotaEmpty.cards} nav=${quotaEmpty.nav.join("/")}`);

  // ───────────── 自绘标题栏：无系统标题栏与菜单栏 ─────────────
  const titlebarState = await window.webContents.executeJavaScript(
    `({
      bar: document.querySelectorAll('.titlebar').length,
      buttons: Array.from(document.querySelectorAll('.titlebar-button')).map((node) => node.getAttribute('aria-label')),
      dragRegion: getComputedStyle(document.querySelector('.titlebar-drag')).webkitAppRegion,
      controlsRegion: getComputedStyle(document.querySelector('.titlebar-controls')).webkitAppRegion,
      barTop: Math.round(document.querySelector('.titlebar').getBoundingClientRect().top),
      barHeight: Math.round(document.querySelector('.titlebar').getBoundingClientRect().height),
      closeRight: Math.round(window.innerWidth - document.querySelector('.titlebar-button.is-close').getBoundingClientRect().right),
      shellBelow: Math.round(document.querySelector('.app-shell').getBoundingClientRect().top)
    })`,
    true,
  );
  assert.equal(titlebarState.bar, 1, "缺少自绘标题栏");
  assert.deepEqual(titlebarState.buttons, ["最小化", "最大化", "关闭"], `标题栏按钮异常：${titlebarState.buttons.join(",")}`);
  assert.equal(titlebarState.dragRegion, "drag", "标题栏不可拖拽");
  assert.equal(titlebarState.controlsRegion, "no-drag", "标题栏按钮应阻止拖拽");
  assert.equal(titlebarState.barTop, 0, "标题栏未贴顶");
  assert.ok(titlebarState.barHeight >= 28 && titlebarState.barHeight <= 40, `标题栏高度异常：${titlebarState.barHeight}`);
  assert.ok(titlebarState.closeRight <= 1, `关闭按钮未贴右上角：${titlebarState.closeRight}`);
  assert.equal(titlebarState.shellBelow, titlebarState.barHeight, "内容区未紧贴标题栏下方");
  assert.equal(await window.webContents.executeJavaScript("require('electron')", true).catch(() => null), null, "渲染层不应暴露 Node");
  console.log(`TITLEBAR_OK height=${titlebarState.barHeight} buttons=${titlebarState.buttons.join("/")}`);

  // 窗口控制必须真实作用于宿主窗口
  const windowState = await window.webContents.executeJavaScript(
    "window.aiWorkflow.window.getState()",
    true,
  );
  assert.equal(windowState.maximized, false, "初始窗口不应处于最大化");
  const toggled = await window.webContents.executeJavaScript(
    "window.aiWorkflow.window.toggleMaximize()",
    true,
  );
  assert.equal(toggled, true, "最大化未生效");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await window.webContents.executeJavaScript("window.aiWorkflow.window.getState()", true).then((s) => s.maximized), true);
  const restoreLabel = await window.webContents.executeJavaScript(
    "document.querySelectorAll('.titlebar-button')[1].getAttribute('aria-label')",
    true,
  );
  assert.equal(restoreLabel, "还原", `最大化后按钮未切换为还原：${restoreLabel}`);
  await window.webContents.executeJavaScript("window.aiWorkflow.window.toggleMaximize()", true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await window.webContents.executeJavaScript("window.aiWorkflow.window.getState()", true).then((s) => s.maximized), false, "还原未生效");
  console.log("WINDOW_CONTROL_OK minimize=ipc maximize=toggle restore=toggle");

  // 驱动信息：应用目录与版本由驱动壳提供
  const shellInfo = await window.webContents.executeJavaScript("window.aiWorkflow.shell.getInfo()", true);
  assert.equal(shellInfo.appDir, root, `驱动未指向应用目录：${shellInfo.appDir}`);
  assert.equal(shellInfo.appVersion, "0.1.0-smoke");
  assert.ok(shellInfo.electronVersion.length > 0, "缺少 Electron 版本");
  console.log(`SHELL_INFO_OK appDir=${shellInfo.appDir} electron=${shellInfo.electronVersion}`);

  // 默认视图应为首页对话界面
  const homeShape = await window.webContents.executeJavaScript(
    `({
      shell: document.querySelectorAll('.home-shell').length,
      composer: document.querySelectorAll('.home-composer textarea').length,
      suggestions: document.querySelectorAll('.home-suggestion').length,
      side: document.querySelectorAll('.home-side').length,
      levelSlider: document.querySelectorAll('.home-ai-slider input[type="range"]').length,
      levelTicks: Array.from(document.querySelectorAll('.home-ai-slider-ticks span')).map((item) => item.textContent),
      flow: document.querySelectorAll('.home-flow').length,
      flowSteps: document.querySelectorAll('.home-flow-node').length,
      flowBottom: Math.round(document.querySelector('.home-flow')?.getBoundingClientRect().bottom ?? 0),
      chatTop: Math.round(document.querySelector('.home-chat')?.getBoundingClientRect().top ?? 0)
    })`,
    true,
  );
  assert.equal(homeShape.shell, 1, "首页未渲染");
  assert.equal(homeShape.composer, 1, "首页缺少对话输入框");
  assert.equal(homeShape.suggestions, 3, `首页建议词应为 3 条，实际 ${homeShape.suggestions}`);
  assert.equal(homeShape.side, 1, "首页缺少 AI 额度栏");
  assert.equal(homeShape.levelSlider, 1, "首页缺少 AI 程度滑块");
  assert.deepEqual(homeShape.levelTicks, ["OFF", "LOW", "HIGH", "MAX"], "首页 AI 程度滑块刻度不全");
  assert.equal(homeShape.flow, 1, "首页缺少流程进度区");
  assert.equal(homeShape.flowSteps, 13, `首页流程进度区应有 13 个阶段，实际 ${homeShape.flowSteps}`);
  assert.ok(homeShape.chatTop >= homeShape.flowBottom, "对话区未位于流程进度区下方");
  console.log(`HOME_SHAPE_OK suggestions=${homeShape.suggestions} flowSteps=${homeShape.flowSteps}`);

  // 每步确认：默认开启，首页开关能落库；冒烟后续流程依赖它关闭后的自动推进
  const stepToggle = await window.webContents.executeJavaScript(
    `(async () => ({
      exists: Boolean(document.querySelector('[data-testid="home-step-review"]')),
      checked: document.querySelector('[data-testid="home-step-review"]')?.checked ?? null,
      stored: await window.aiWorkflow.workflow.getStepReview()
    }))()`,
    true,
  );
  assert.equal(stepToggle.exists, true, "首页缺少每步确认开关");
  assert.equal(stepToggle.checked, true, `每步确认默认应开启：${stepToggle.checked}`);
  assert.equal(stepToggle.stored, true, "每步确认默认值未落库为开启");
  await window.webContents.executeJavaScript(
    `document.querySelector('[data-testid="home-step-review"]').click()`,
    true,
  );
  const stepOff = await waitFor(
    window,
    "每步确认关闭并落库",
    `window.aiWorkflow.workflow.getStepReview()`,
    (value) => value === false,
  );
  assert.equal(stepOff, false);
  console.log("STEP_REVIEW_TOGGLE_OK default=on toggled=off");

  // 工作区栏默认收起；用户展开后写入 localStorage，刷新后保持展开
  await window.webContents.executeJavaScript("localStorage.removeItem('aiworkflow.home.workspaceDockOpen')", true);
  await reloadWindow(window, 700);
  const dockDefault = await window.webContents.executeJavaScript(
    `({
      dock: document.querySelectorAll('.workspace-dock').length,
      toggle: document.querySelector('.home-workspace-toggle')?.textContent ?? ""
    })`,
    true,
  );
  assert.equal(dockDefault.dock, 0, "工作区栏不应默认展开");
  assert.ok(dockDefault.toggle.includes("展开"), `工作区栏默认状态应为收起：${dockDefault.toggle}`);
  await window.webContents.executeJavaScript("document.querySelector('.home-workspace-toggle').click()", true);
  await settle(window, 400);
  const dockOpened = await window.webContents.executeJavaScript(
    `({
      dock: document.querySelectorAll('.workspace-dock').length,
      saved: localStorage.getItem('aiworkflow.home.workspaceDockOpen')
    })`,
    true,
  );
  assert.equal(dockOpened.dock, 1, "工作区栏展开失败");
  assert.equal(dockOpened.saved, "1", "工作区栏展开状态未写入 localStorage");
  await reloadWindow(window, 700);
  assert.equal(
    await window.webContents.executeJavaScript("document.querySelectorAll('.workspace-dock').length", true),
    1,
    "刷新后工作区栏未恢复为展开",
  );
  await window.webContents.executeJavaScript("document.querySelector('.home-workspace-toggle').click()", true);
  await settle(window, 400);
  assert.equal(
    await window.webContents.executeJavaScript("localStorage.getItem('aiworkflow.home.workspaceDockOpen')", true),
    "0",
    "工作区栏收起状态未保存",
  );
  console.log("WORKSPACE_DOCK_PERSIST_OK default=collapsed restore=expanded");

  // 切到工作台校验四栏结构
  await clickNav(window, "工作台");
  const workbenchShape = await window.webContents.executeJavaScript(
    `({
      columns: document.querySelectorAll('.wb-columns > .wb-col').length,
      tabs: document.querySelectorAll('.wb-tab').length,
      stages: document.querySelectorAll('.wb-stage').length,
      statusCells: document.querySelectorAll('.wb-status-cell').length
    })`,
    true,
  );
  assert.equal(workbenchShape.columns, 3, `工作台应为导航外的三栏，实际 ${workbenchShape.columns}`);
  assert.equal(workbenchShape.tabs, 8, `报告栏应有 8 个 Tab，实际 ${workbenchShape.tabs}`);
  assert.equal(workbenchShape.stages, 13, `时间轴应列出 13 个阶段，实际 ${workbenchShape.stages}`);
  assert.ok(workbenchShape.statusCells >= 3, "右栏缺少工具与搜索状态条");
  console.log(`WORKBENCH_SHAPE_OK columns=${workbenchShape.columns} tabs=${workbenchShape.tabs} stages=${workbenchShape.stages}`);

  // 新建运行已移到首页：工作台按钮只负责跳回首页
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.wb-run-actions .wb-button')).find((node) => node.textContent.includes('新建运行')).click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const launchState = await window.webContents.executeJavaScript(
    `({
      home: document.querySelectorAll('.home-shell').length,
      newRun: document.querySelector('.home-project-name')?.getAttribute('placeholder') ?? '',
      projectInput: document.querySelectorAll('.home-project-name').length
    })`,
    true,
  );
  assert.equal(launchState.home, 1, "工作台新建运行未跳回首页");
  assert.ok(launchState.newRun.includes("项目名称"), "首页新建运行区缺少项目名称输入");
  assert.equal(launchState.projectInput, 1, "首页新建运行缺少项目名称输入");
  console.log("NEW_RUN_HOME_OK");
  await mkdir(path.join(root, "artifacts"), { recursive: true });
  const launchShot = await window.webContents.capturePage();
  await writeFile(path.join(root, "artifacts", "home-new-run.png"), launchShot.toPNG());

  // AI 权限页：四档与三份名单可操作
  await clickNav(window, "AI 权限");
  const permissionShape = await window.webContents.executeJavaScript(
    `({
      levels: document.querySelectorAll('.level-card').length,
      text: document.querySelector('.panel-layout')?.innerText ?? ''
    })`,
    true,
  );
  assert.equal(permissionShape.levels, 4, `AI 程度应有 4 档，实际 ${permissionShape.levels}`);
  for (const label of ["白名单", "需确认", "黑名单", "判定试算"]) {
    assert.ok(permissionShape.text.includes(label), `AI 权限页缺少「${label}」`);
  }
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.level-card')).find((node) => node.textContent.includes('HIGH')).click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const levelState = await window.webContents.executeJavaScript("window.aiWorkflow.permissions.getState()", true);
  assert.equal(levelState.aiLevel, "high", "AI 程度切换未生效");
  const permissionShot = await window.webContents.capturePage();
  await writeFile(path.join(root, "artifacts", "ai-permissions.png"), permissionShot.toPNG());
  await window.webContents.executeJavaScript("window.aiWorkflow.permissions.setAiLevel('off')", true);
  console.log(`PERMISSION_UI_OK levels=${permissionShape.levels} rules=${levelState.rules.length}`);

  // 说明书改为首页右上角浮层：前端演示可切换档位与试算权限
  await clickNav(window, "首页");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.home-head-state button')).find((node) => node.textContent.includes('说明书'))?.click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  const demoShape = await window.webContents.executeJavaScript(
    `({
      demo: document.querySelectorAll('.app-manual-modal .manual-demo').length,
      levels: document.querySelectorAll('.app-manual-modal .demo-level').length,
      cases: document.querySelectorAll('.app-manual-modal .demo-case').length,
      danger: document.querySelectorAll('.app-manual-modal .demo-danger li').length
    })`,
    true,
  );
  assert.equal(demoShape.demo, 1, "说明书浮层缺少前端演示");
  assert.equal(demoShape.levels, 4, `演示应提供 4 档 AI 程度，实际 ${demoShape.levels}`);
  assert.ok(demoShape.cases >= 8, `演示应提供至少 8 个权限样例，实际 ${demoShape.cases}`);
  assert.ok(demoShape.danger > 0, "演示缺少内置危险指令清单");
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.app-manual-modal .demo-level')).find((node) => node.textContent.includes('MAX')).click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const activeLevel = await window.webContents.executeJavaScript(
    "document.querySelector('.app-manual-modal .demo-level.is-active')?.innerText ?? ''",
    true,
  );
  assert.ok(activeLevel.includes("MAX"), `演示档位未切换：${activeLevel}`);
  console.log(`MANUAL_DEMO_OK levels=${demoShape.levels} cases=${demoShape.cases} danger=${demoShape.danger}`);
  const demoShot = await window.webContents.capturePage();
  await writeFile(path.join(root, "artifacts", "manual-demo.png"), demoShot.toPNG());
  await window.webContents.executeJavaScript(
    "document.querySelector('.app-modal-close')?.click()",
    true,
  );

  // 工作区桥接可用（文件 UI 已改为首页右侧工作区栏 + 全屏浮层）
  const workspaceShape = await window.webContents.executeJavaScript(
    "window.aiWorkflow.workspace.get().then((state) => ({ path: state.path, exists: state.exists, writable: state.writable }))",
    true,
  );
  assert.ok(typeof workspaceShape.path === "string", "工作区桥接返回异常");
  console.log(`WORKSPACE_BRIDGE_OK path=${workspaceShape.path || "(none)"}`);

  await clickNav(window, "模型接入");
  console.log("NAV_MODEL_OK");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await window.webContents.executeJavaScript(
    "Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 1500))]).then(() => new Promise((resolve) => { let done = false; const finish = () => { if (!done) { done = true; resolve(true); } }; requestAnimationFrame(() => requestAnimationFrame(finish)); setTimeout(finish, 1200); }))",
    true,
  );
  const screenshot = await window.webContents.capturePage();
  const outputDirectory = path.join(root, "artifacts");
  await mkdir(outputDirectory, { recursive: true });
  const outputPath = path.join(outputDirectory, "step1-settings.png");
  await writeFile(outputPath, screenshot.toPNG());

  const scanResult = await window.webContents.executeJavaScript("window.aiWorkflow.settings.scanTools()", true);
  assert.ok(Array.isArray(scanResult.tools), "工具扫描结果格式无效");
  console.log(`TOOLS_SCANNED=${scanResult.tools.length} ${scanResult.tools.map((tool) => tool.id).join(",") || "none"}`);

  // 扫描不到的模板可手动绑定路径；清除后回到自动扫描结果
  const manualBound = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.setToolPath("pycharm", ${JSON.stringify(process.execPath)})`,
    true,
  );
  const manualTool = manualBound.tools.find((tool) => tool.id === "pycharm");
  assert.equal(manualTool?.manual, true, "手动绑定后未标记为手动");
  assert.equal(manualTool?.path, process.execPath, "手动绑定的路径未生效");
  const manualCleared = await window.webContents.executeJavaScript(
    "window.aiWorkflow.settings.setToolPath('pycharm', null)",
    true,
  );
  assert.ok(
    !manualCleared.tools.find((tool) => tool.id === "pycharm")?.manual,
    "清除手动绑定后仍标记为手动",
  );
  console.log("TOOL_MANUAL_BIND_OK set/clear");

  const searchConfig = await window.webContents.executeJavaScript(
    "window.aiWorkflow.settings.saveSearchConfig({ provider: 'puppeteer', maxResults: 3, enabled: true })",
    true,
  );
  assert.equal(searchConfig.searchConfig.provider, "puppeteer");
  const crawlResult = await window.webContents.executeJavaScript("window.aiWorkflow.settings.search('Node.js 官方文档')", true);
  console.log(`CRAWLER_SEARCH ok=${crawlResult.ok} results=${crawlResult.results.length} ${crawlResult.error ?? ""}`);

  for (const [index, name] of [[1, "step2-search"], [2, "step2-tools"]]) {
    await clickNav(window, index === 1 ? "联网搜索" : "本地工具");
    if (index === 2) {
      await window.webContents.executeJavaScript("document.querySelector('.header-action').click()", true);
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const done = await window.webContents.executeJavaScript("document.querySelector('.header-action')?.textContent.includes('重新扫描')", true);
        if (done) break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 900));
    const tabShot = await window.webContents.capturePage();
    await writeFile(path.join(outputDirectory, `${name}.png`), tabShot.toPNG());
  }

  // Step 3：角色绑定与状态机骨架
  const managerEndpoint = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.saveEndpoint({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "smoke-manager-key",
      model: "manager-model",
      supportsReasoning: true,
      enabled: true
    })`,
    true,
  );
  const researcherEndpoint = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.saveEndpoint({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKey: "smoke-researcher-key",
      model: "researcher-model",
      supportsReasoning: false,
      enabled: true
    })`,
    true,
  );
  const managerId = managerEndpoint.endpoints.find((item) => item.model === "manager-model").id;
  const researcherId = researcherEndpoint.endpoints.find((item) => item.model === "researcher-model").id;

  // manager 未绑定时，主进程必须拒绝启动
  const blockedStart = await window.webContents.executeJavaScript(
    `window.aiWorkflow.workflow.start({ projectName: "冒烟", requirement: "验证拦截" })
       .then(() => "STARTED")
       .catch((error) => String(error.message || error))`,
    true,
  );
  assert.match(blockedStart, /管理模型（manager）尚未绑定/, `manager 未绑定却允许启动：${blockedStart}`);
  console.log(`RUN_BLOCKED_OK ${blockedStart.slice(0, 60)}`);

  // 共用同一把密钥也必须被阻断
  await window.webContents.executeJavaScript(`window.aiWorkflow.roles.bind("manager", "${managerId}")`, true);
  const sameKey = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.saveEndpoint({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "smoke-manager-key",
      model: "clone-model",
      supportsReasoning: false,
      enabled: true
    })`,
    true,
  );
  const cloneId = sameKey.endpoints.find((item) => item.model === "clone-model").id;
  const duplicateState = await window.webContents.executeJavaScript(
    `window.aiWorkflow.roles.bind("researcher", "${cloneId}")`,
    true,
  );
  assert.equal(duplicateState.runnable, false, "manager 与其他角色共用密钥时仍判定可运行");
  await window.webContents.executeJavaScript(`window.aiWorkflow.roles.bind("researcher", "${researcherId}")`, true);

  await clickNav(window, "角色绑定");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const roleSelects = await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.role-binding select')).map((select) => ({
      aria: select.getAttribute('aria-label') ?? '',
      value: select.value,
      label: select.selectedOptions[0]?.textContent ?? ''
    }))`,
    true,
  );
  console.log(`ROLE_ROWS=${roleSelects.map((item) => item.aria).join(",")}`);
  assert.equal(roleSelects.length, 10, `角色行数量异常：${roleSelects.length}`);
  const researcherSelect = roleSelects.find((item) => item.aria.includes("市场调研员"));
  const managerSelect = roleSelects.find((item) => item.aria.includes("管理模型"));
  assert.ok(researcherSelect, "角色绑定缺少市场调研员行");
  assert.ok(managerSelect, "角色绑定缺少管理模型行");
  assert.ok(researcherSelect.value !== "", "调研员下拉框未显示已绑定端点");
  assert.ok(managerSelect.value !== "", "管理模型下拉框未显示已绑定端点");
  assert.match(managerSelect.label, /manager-model/, `管理模型下拉框标签异常：${managerSelect.label}`);
  const roleShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step3-roles.png"), roleShot.toPNG());

  await clickNav(window, "首页");
  await new Promise((resolve) => setTimeout(resolve, 300));

  // 附件：拖拽悬停按文件类型变色；松手后进入附件条；发送后随运行持久化
  await window.webContents.executeJavaScript(
    `(() => {
      const form = document.querySelector('.home-composer');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], '参考图.png', { type: 'image/png' }));
      form.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`,
    true,
  );
  const dropFeedback = await waitFor(
    window,
    "拖拽图片时输入区变色",
    `({
      kind: document.querySelector('.home-composer')?.dataset.dropKind ?? '',
      hint: document.querySelector('.composer-drop-hint')?.textContent ?? '',
      hintClass: document.querySelector('.composer-drop-hint')?.className ?? '',
      border: getComputedStyle(document.querySelector('.home-composer')).borderTopColor
    })`,
    (state) => state.kind === "image" && state.border !== "rgb(52, 58, 48)",
  );
  assert.match(dropFeedback.hint, /图片/, `拖拽提示未标明图片：${dropFeedback.hint}`);
  assert.match(dropFeedback.hintClass, /is-image/, "拖拽提示未使用图片专用色");
  assert.notEqual(dropFeedback.border, "rgb(52, 58, 48)", "拖拽时输入区边框未变成附件色");
  console.log(`DROP_FEEDBACK_OK kind=${dropFeedback.kind} border=${dropFeedback.border}`);
  const dropShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step3-home-drop.png"), dropShot.toPNG());

  await window.webContents.executeJavaScript(
    `(() => {
      const form = document.querySelector('.home-composer');
      const dt = new DataTransfer();
      dt.items.add(new File(['# 需求\\n必须支持拖拽上传'], 'brief.md', { type: 'text/markdown' }));
      form.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
      form.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`,
    true,
  );
  const attachmentChip = await waitFor(
    window,
    "拖入的文本文件出现在附件条",
    `({
      count: document.querySelectorAll('.composer-attachment').length,
      ready: document.querySelectorAll('.composer-attachment.is-file.is-ready').length,
      text: document.querySelector('.composer-attachment')?.textContent ?? '',
      hasAttachments: document.querySelector('.home-composer')?.dataset.hasAttachments ?? ''
    })`,
    (state) => state.count === 1 && state.ready === 1,
  );
  assert.match(attachmentChip.text, /brief\.md/, `附件条未显示文件名：${attachmentChip.text}`);
  assert.equal(attachmentChip.hasAttachments, "true", "有附件时输入区未标记");
  console.log(`ATTACHMENT_CHIP_OK count=${attachmentChip.count}`);
  const attachmentShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step3-home-attachments.png"), attachmentShot.toPNG());

  await window.webContents.executeJavaScript(
    `(() => {
      const project = document.querySelector('.home-project-name');
      const requirement = document.querySelector('.home-composer textarea');
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      const setInput = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setInput.call(project, '团队任务看板 SaaS');
      project.dispatchEvent(new Event('input', { bubbles: true }));
      setValue.call(requirement, '做一个团队任务看板 SaaS：Web 端加移动端，支持项目与任务管理、看板拖拽流转、成员角色权限、评论与通知，并提供 REST API 与自动化测试');
      requirement.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  await window.webContents.executeJavaScript(
    "document.querySelector('.home-composer .wb-button.is-primary').click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  const attachmentRun = await waitFor(
    window,
    "附件随运行保存并出现在用户气泡",
    `(async () => {
      const runs = await window.aiWorkflow.workflow.list();
      const run = runs.find((item) => item.projectName === '团队任务看板 SaaS');
      return {
        count: run?.attachments.length ?? 0,
        name: run?.attachments[0]?.name ?? '',
        excerpt: run?.attachments[0]?.excerpt ?? '',
        bubbles: document.querySelectorAll('.chat-attachments .chat-attachment').length
      };
    })()`,
    (state) => state.count === 1 && state.bubbles === 1,
  );
  assert.equal(attachmentRun.name, "brief.md");
  assert.match(attachmentRun.excerpt, /必须支持拖拽上传/, "附件内容未进入运行上下文");
  console.log(`ATTACHMENT_RUN_OK name=${attachmentRun.name} bubble=${attachmentRun.bubbles}`);

  // 暂停 → 补充说明 → 继续：必须继承已完成的阶段，而不是重新开一条运行
  const pauseState = await window.webContents.executeJavaScript(
    `(async () => {
      const run = (await window.aiWorkflow.workflow.list()).find((item) =>
        item.projectName.includes('团队任务看板'),
      );
      if (!run) return { status: 'NO_RUN' };
      const button = Array.from(document.querySelectorAll('.home-composer-actions .wb-button')).find(
        (node) => node.textContent.trim() === '暂停',
      );
      if (!button) {
        return { status: 'NO_PAUSE_BUTTON', runStatus: (await window.aiWorkflow.workflow.get(run.id)).run.status };
      }
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const detail = await window.aiWorkflow.workflow.get(run.id);
      return {
        runId: run.id,
        status: detail.run.status,
        mode: document.querySelector('.home-composer')?.dataset.mode ?? '',
        submit: document.querySelector('[data-testid="home-composer-submit"]')?.textContent ?? ''
      };
    })()`,
    true,
  );
  assert.equal(pauseState.status, "paused", `暂停失败：${JSON.stringify(pauseState)}`);
  assert.equal(pauseState.mode, "continue", `暂停后输入区未进入继续模式：${pauseState.mode}`);
  assert.match(pauseState.submit, /继续运行/, `暂停后按钮文案异常：${pauseState.submit}`);

  await window.webContents.executeJavaScript(
    `(() => {
      const textarea = document.querySelector('[data-testid="home-composer-input"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, '补充：移动端优先，桌面端只做适配');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  const submitLabel = await window.webContents.executeJavaScript(
    "document.querySelector('[data-testid=\"home-composer-submit\"]')?.textContent ?? ''",
    true,
  );
  assert.match(submitLabel, /补充并继续/, `补充说明后按钮文案异常：${submitLabel}`);
  await window.webContents.executeJavaScript(
    "document.querySelector('[data-testid=\"home-composer-submit\"]').click()",
    true,
  );
  const resumed = await waitFor(
    window,
    "补充说明后从断点继续",
    `(async () => {
      const run = (await window.aiWorkflow.workflow.list()).find((item) =>
        item.projectName.includes('团队任务看板'),
      );
      if (!run) return { status: 'NO_RUN', messages: [] };
      const detail = await window.aiWorkflow.workflow.get(run.id);
      return { status: detail.run.status, messages: detail.messages.map((item) => item.content) };
    })()`,
    (value) => value.messages.some((message) => message.includes('移动端优先')),
  );
  console.log(`PAUSE_RESUME_OK status=${resumed.status} messages=${resumed.messages.length}`);

  await clickNav(window, "工作台");
  console.log("WORKBENCH_OPENED");
  await new Promise((resolve) => setTimeout(resolve, 600));

  const runDeadline = Date.now() + 30_000;
  let finished = false;
  while (Date.now() < runDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const statusText = await window.webContents.executeJavaScript(
      "document.querySelector('.wb-run-card .wb-badge')?.textContent ?? ''",
      true,
    );
    if (statusText.includes("已完成")) {
      finished = true;
      break;
    }
  }
  assert.ok(finished, "mock 工作流未在 30 秒内跑完");

  const timelineState = await window.webContents.executeJavaScript(
    `({
      text: document.querySelector('.wb-stage-list')?.innerText ?? '',
      head: document.querySelector('.wb-timeline-col .wb-col-head')?.textContent ?? '',
      succeeded: document.querySelectorAll('.wb-stage.is-succeeded').length
    })`,
    true,
  );
  assert.ok(timelineState.text.includes("市场调研"), "时间轴缺少调研阶段");
  assert.ok(timelineState.text.includes("并行组"), "时间轴未标出并行组");
  assert.equal(timelineState.succeeded, 13, `时间轴未全部完成：${timelineState.succeeded} / 13`);
  assert.match(timelineState.head, /13 \/ 13/, `时间轴计数异常：${timelineState.head}`);

  // 点开调研阶段，确认竞品报告视图
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-stage')).find((node) => node.textContent.includes('市场调研')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  const researchView = await window.webContents.executeJavaScript(
    `({
      activeTab: document.querySelector('.wb-tab.is-active')?.textContent ?? '',
      kpis: Array.from(document.querySelectorAll('.wb-kpi strong')).map((node) => node.textContent),
      competitorRows: document.querySelectorAll('.wb-table tbody tr:not(.wb-detail-row)').length,
      summary: document.querySelector('.wb-summary')?.textContent ?? '',
      keywords: document.querySelectorAll('.wb-keyword').length
    })`,
    true,
  );
  assert.match(researchView.activeTab, /调研报告/, "点击调研阶段未切到调研报告 Tab");
  assert.equal(researchView.competitorRows, 3, `竞品表应有 3 行，实际 ${researchView.competitorRows}`);
  assert.equal(researchView.keywords, 5, `关键词应为 5 个，实际 ${researchView.keywords}`);
  assert.ok(researchView.kpis.length === 5, "调研报告缺少 KPI 行");
  assert.ok(researchView.summary.includes("三栏结构"), `调研结论异常：${researchView.summary.slice(0, 80)}`);

  // 展开竞品行，确认仿照建议与抓取摘录
  await window.webContents.executeJavaScript("document.querySelector('.wb-expand').click()", true);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const detailText = await window.webContents.executeJavaScript(
    "document.querySelector('.wb-detail-row')?.innerText ?? ''",
    true,
  );
  assert.ok(detailText.includes("仿照开发建议"), "展开竞品行未显示仿照建议");
  assert.ok(detailText.includes("抓取正文摘录"), "展开竞品行未显示抓取摘录");
  await settle(window);
  const workflowShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step3-workflow.png"), workflowShot.toPNG());
  console.log(`WORKFLOW_MOCK_OK competitors=${researchView.competitorRows} keywords=${researchView.keywords}`);

  // 任务划分：内置数据也会给出范围与阶段取舍，报告栏有独立 Tab
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-stage')).find((node) => node.textContent.includes('任务划分')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const planView = await window.webContents.executeJavaScript(
    `({
      activeTab: document.querySelector('.wb-tab.is-active')?.textContent ?? '',
      roleRows: document.querySelectorAll('[data-table="roles"] tbody tr').length,
      stageRows: document.querySelectorAll('[data-table="stages"] tbody tr').length,
      summary: document.querySelector('.wb-summary')?.textContent ?? '',
      rolesText: document.querySelector('[data-table="roles"]')?.textContent ?? ''
    })`,
    true,
  );
  assert.match(planView.activeTab, /任务划分/, "点击任务划分阶段未切到任务划分 Tab");
  assert.equal(planView.roleRows, 8, `角色分工表应有 8 行，实际 ${planView.roleRows}`);
  assert.equal(planView.stageRows, 10, `阶段取舍表应有 10 行，实际 ${planView.stageRows}`);
  assert.ok(planView.summary.length > 0, "任务划分缺少范围结论");
  assert.ok(planView.rolesText.includes("任务划分官") === false, "角色分工表不应包含任务划分官本身");
  assert.ok(planView.rolesText.includes("后端工程师"), "角色分工表缺少后端工程师");
  console.log(`TRIAGE_VIEW_OK roles=${planView.roleRows} stages=${planView.stageRows}`);

  // 首页任务划分卡与输入区模式
  await clickNav(window, "首页");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const homePlan = await window.webContents.executeJavaScript(
    `({
      plan: document.querySelectorAll('.home-plan').length,
      scope: document.querySelector('.home-plan-scope')?.textContent ?? '',
      current: document.querySelector('.home-current')?.textContent ?? '',
      mode: document.querySelector('.home-composer')?.dataset.mode ?? '',
      submit: document.querySelector('[data-testid="home-composer-submit"]')?.textContent ?? ''
    })`,
    true,
  );
  assert.equal(homePlan.plan, 1, "首页缺少任务划分卡");
  assert.match(homePlan.scope, /全栈/, `任务划分范围异常：${homePlan.scope}`);
  assert.match(homePlan.current, /阶段已完成/, `完成状态文案异常：${homePlan.current}`);
  assert.equal(homePlan.mode, "new", `完成后输入区应回到新建模式，实际 ${homePlan.mode}`);
  assert.equal(homePlan.submit, "发送", `完成后发送按钮文案应为发送，实际 ${homePlan.submit}`);
  console.log(`HOME_PLAN_OK scope=${homePlan.scope}`);
  await clickNav(window, "工作台");
  await new Promise((resolve) => setTimeout(resolve, 300));

  // 执行拦截：危险命令直接拦截
  await clickNav(window, "执行拦截");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await window.webContents.executeJavaScript(
    `(() => {
      const input = document.querySelectorAll('.interceptor-card input')[0];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'rm -rf C:\\\\temp');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  await window.webContents.executeJavaScript(
    "document.querySelectorAll('.interceptor-card')[1].querySelector('.button').click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 800));
  const blockedText = await window.webContents.executeJavaScript(
    "document.querySelector('.intercept-results')?.innerText ?? ''",
    true,
  );
  assert.ok(blockedText.includes("已拦截危险命令"), `危险命令未被拦截：${blockedText.slice(0, 120)}`);
  assert.equal(
    await window.webContents.executeJavaScript("document.querySelectorAll('.approval-dialog').length", true),
    0,
    "危险命令不应弹出审批",
  );

  // 执行拦截：未授权工具必须弹窗，同意后真实执行 python
  await window.webContents.executeJavaScript(
    `(() => {
      const select = document.querySelectorAll('.interceptor-card select')[0];
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      const option = Array.from(select.options).find((item) => item.value === 'python');
      setter.call(select, option.value);
      select.dispatchEvent(new Event('change', { bubbles: true }));

      const input = document.querySelectorAll('.interceptor-card input')[0];
      const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      inputSetter.call(input, 'python -c print(1+1)');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  await window.webContents.executeJavaScript(
    "document.querySelectorAll('.interceptor-card')[1].querySelector('.button').click()",
    true,
  );

  const approvalDeadline = Date.now() + 10_000;
  let dialogShown = false;
  while (Date.now() < approvalDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    dialogShown = await window.webContents.executeJavaScript(
      "document.querySelectorAll('.approval-dialog').length > 0",
      true,
    );
    if (dialogShown) break;
  }
  assert.ok(dialogShown, "未授权工具调用没有弹出许可弹窗");
  const interceptorTitle = await window.webContents.executeJavaScript(
    `({
      headings: Array.from(document.querySelectorAll('.workspace-header h1')).map((node) => node.textContent),
      activeNav: document.querySelector('.nav-item.is-active')?.textContent ?? '',
      activeTab: document.querySelector('.settings-tab.is-active span')?.textContent ?? ''
    })`,
    true,
  );
  assert.ok(interceptorTitle.headings.includes("执行拦截"), `审批弹窗出现时页面异常：${interceptorTitle.headings.join("/")}`);
  assert.ok(interceptorTitle.activeNav.includes("设置"), "执行拦截应位于设置页");
  assert.equal(interceptorTitle.activeTab, "执行拦截", `设置页分页错误：${interceptorTitle.activeTab}`);
  await settle(window);
  const approvalShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step4-approval.png"), approvalShot.toPNG());

  await window.webContents.executeJavaScript(
    "document.querySelector('.approval-actions .button-primary').click()",
    true,
  );
  const execDeadline = Date.now() + 20_000;
  let execText = "";
  while (Date.now() < execDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    execText = await window.webContents.executeJavaScript(
      "document.querySelector('.intercept-results')?.innerText ?? ''",
      true,
    );
    if (execText.includes("已执行")) break;
  }
  assert.ok(execText.includes("已执行"), `同意后命令未执行成功：${execText.slice(0, 200)}`);
  assert.ok(execText.includes("2"), `命令输出不符合预期：${execText.slice(0, 200)}`);
  const commandButtonDisabled = await window.webContents.executeJavaScript(
    "document.querySelectorAll('.interceptor-card')[1].querySelector('.button').disabled",
    true,
  );
  assert.equal(commandButtonDisabled, false, "执行完成后按钮仍处于禁用状态");
  await settle(window);
  const interceptorShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step4-interceptor.png"), interceptorShot.toPNG());
  console.log("INTERCEPTOR_OK approval=dialog executed=python");

  // ───────────── Step 5：供应商自动匹配、模型拉取与真实模式 ─────────────
  await clickNav(window, "模型接入");

  // CC Switch 导入面板应能打开（没有数据库时显示路径与提示，而不是报错崩掉）
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.header-actions .button')).find((node) => node.textContent.includes('从 CC Switch 导入')).click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  const ccswitchShape = await window.webContents.executeJavaScript(
    `({
      panel: document.querySelectorAll('.ccswitch-panel').length,
      text: document.querySelector('.ccswitch-panel')?.innerText ?? ''
    })`,
    true,
  );
  assert.equal(ccswitchShape.panel, 1, "CC Switch 导入面板未打开");
  assert.ok(ccswitchShape.text.includes("CC Switch"), `CC Switch 面板内容异常：${ccswitchShape.text.slice(0, 120)}`);
  console.log(`CCSWITCH_UI_OK pathShown=${ccswitchShape.text.includes(".cc-switch") || ccswitchShape.text.includes("未找到")}`);
  await window.webContents.executeJavaScript(
    "document.querySelector('.ccswitch-panel .button-quiet')?.click()",
    true,
  );

  const comboCount = await window.webContents.executeJavaScript(
    "document.querySelectorAll('.editor-section .combo input').length",
    true,
  );
  assert.equal(comboCount, 2, `供应商与模型应各有一个可搜索下拉，实际 ${comboCount}`);

  // 填写 Base URL 后应自动匹配供应商
  await window.webContents.executeJavaScript(
    `(() => {
      const input = document.querySelector('.editor-section input[type="url"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'https://api.moonshot.cn/v1');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const matchText = await window.webContents.executeJavaScript(
    "document.querySelector('.match-state')?.textContent ?? ''",
    true,
  );
  assert.ok(matchText.includes("月之暗面"), `Base URL 未触发自动匹配：${matchText}`);
  const vendorLabel = await window.webContents.executeJavaScript(
    "document.querySelector('input[aria-label=\"供应商\"]')?.value ?? ''",
    true,
  );
  assert.ok(vendorLabel.includes("月之暗面"), `供应商下拉未同步：${vendorLabel}`);
  const kimiShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "kimi-auto-match.png"), kimiShot.toPNG());

  // MiniMax 旧域名必须自动迁移到 api.minimax.cn，避免继续 401
  await window.webContents.executeJavaScript(
    `(() => {
      const input = document.querySelector('.editor-section input[type="url"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'https://api.minimaxi.chat/v1');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const minimaxState = await window.webContents.executeJavaScript(
    `({
      url: document.querySelector('.editor-section input[type="url"]')?.value ?? '',
      vendor: document.querySelector('input[aria-label="供应商"]')?.value ?? '',
      protocol: document.querySelector('.protocol-readout strong')?.textContent ?? ''
    })`,
    true,
  );
  assert.equal(minimaxState.url, "https://api.minimax.cn/v1", `MiniMax 旧域名未纠正：${minimaxState.url}`);
  assert.ok(minimaxState.vendor.includes("MiniMax"), `MiniMax 供应商未匹配：${minimaxState.vendor}`);
  assert.equal(minimaxState.protocol, "OpenAI", `MiniMax 协议识别异常：${minimaxState.protocol}`);
  const minimaxShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "minimax-auto-fix.png"), minimaxShot.toPNG());
  console.log(`MINIMAX_FIX_OK url=${minimaxState.url}`);

  // 拉取供应商现有模型并在下拉中可搜索选择
  const modelsServer = http.createServer((request, response) => {
    if (request.url !== "/v1/models") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "smoke-model-a" }, { id: "smoke-model-b" }] }));
  });
  await new Promise((resolve) => modelsServer.listen(0, "127.0.0.1", resolve));
  const modelsAddress = modelsServer.address();

  await window.webContents.executeJavaScript(
    `(() => {
      const input = document.querySelector('.editor-section input[type="url"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'http://127.0.0.1:${modelsAddress.port}/v1');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const protocolReadout = await window.webContents.executeJavaScript(
    `({
      text: document.querySelector('.protocol-readout strong')?.textContent ?? '',
      selects: document.querySelectorAll('.editor-section select').length
    })`,
    true,
  );
  assert.equal(protocolReadout.text, "OpenAI", `协议未自动识别为 OpenAI 兼容：${protocolReadout.text}`);
  assert.equal(protocolReadout.selects, 0, "编辑器仍保留手动协议下拉");
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.model-picker .button')).find((button) => button.textContent.includes('拉取供应商模型')).click()",
    true,
  );

  const fetchDeadline = Date.now() + 15_000;
  let noteText = "";
  while (Date.now() < fetchDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    noteText = await window.webContents.executeJavaScript(
      "document.querySelector('.field-note')?.textContent ?? ''",
      true,
    );
    if (noteText.includes("已从供应商获取")) break;
  }
  assert.ok(noteText.includes("已从供应商获取"), `在线拉取模型失败：${noteText}`);

  await window.webContents.executeJavaScript("document.querySelector('input[aria-label=\"模型名称\"]').click()", true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const optionTexts = await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.combo-option strong')).map((node) => node.textContent)",
    true,
  );
  assert.ok(optionTexts.includes("smoke-model-a"), `模型下拉缺少在线模型：${optionTexts.join(",")}`);
  await settle(window);
  const endpointShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step5-endpoint.png"), endpointShot.toPNG());
  await new Promise((resolve) => modelsServer.close(resolve));
  console.log(`AUTO_MATCH_OK vendor=${vendorLabel} models=${optionTexts.length}`);

  // 真实模式：只绑定 manager，其余角色失败后升级接管
  // 运行模式由 AI 程度推导，这里通过 AI 权限 IPC 切到 LOW
  await window.webContents.executeJavaScript(
    'window.aiWorkflow.permissions.setAiLevel("low")',
    true,
  );
  // 先切到工作台，保证运行期间的实时事件与 token 流被界面接收
  await clickNav(window, "工作台");
  const realServer = createSseServer([
    JSON.stringify({
      stage: "ok",
      summary: "冒烟真实模式",
      files: [{ path: "smoke-output.txt", content: "ok" }],
    }),
  ]);
  await new Promise((resolve) => realServer.listen(0, "127.0.0.1", resolve));
  const realAddress = realServer.address();
  const realEndpoint = await window.webContents.executeJavaScript(
    `window.aiWorkflow.settings.saveEndpoint({
      provider: "openai",
      baseUrl: "http://127.0.0.1:${realAddress.port}/v1",
      apiKey: "smoke-real-key",
      model: "real-manager-model",
      supportsReasoning: false,
      enabled: true
    })`,
    true,
  );
  const realManagerId = realEndpoint.endpoints.find((item) => item.model === "real-manager-model").id;
  await window.webContents.executeJavaScript(`window.aiWorkflow.roles.bind("manager", "${realManagerId}")`, true);
  await window.webContents.executeJavaScript(`window.aiWorkflow.roles.bind("researcher", null)`, true);

  // 这次真实运行打开每步确认：第一个业务阶段后必须停下来等用户审查
  await window.webContents.executeJavaScript("window.aiWorkflow.workflow.setStepReview(true)", true);
  const stepReviewBefore = await window.webContents.executeJavaScript(
    "window.aiWorkflow.workflow.getStepReview()",
    true,
  );
  console.log(`REAL_STEP_REVIEW_BEFORE=${stepReviewBefore}`);
  let realDetail = null;
  const realRunId = await window.webContents.executeJavaScript(
    `window.aiWorkflow.workflow.start({ projectName: "真实冒烟", requirement: "验证真实模式与升级" })
       .then((detail) => detail.run.id)
       .catch((error) => "ERROR:" + String(error.message || error))`,
    true,
  );
  assert.ok(!String(realRunId).startsWith("ERROR:"), `真实模式启动失败：${realRunId}`);

  const gated = await waitFor(
    window,
    "真实运行停在步骤确认",
    `window.aiWorkflow.workflow.get("${realRunId}")`,
    (detail) =>
      (detail.run.status === "awaiting_review" && detail.run.review?.kind === "step") ||
      detail.run.status === "failed" ||
      detail.run.status === "cancelled",
    120_000,
  );
  assert.equal(gated.run.status, "awaiting_review", `真实运行未停在步骤确认：${gated.run.error ?? gated.run.status}`);
  assert.equal(gated.run.mode, "real");
  assert.equal(gated.run.review.kind, "step");
  assert.ok(gated.run.review.stages.length > 0, "步骤确认缺少阶段");
  await clickNav(window, "首页");
  await new Promise((resolve) => setTimeout(resolve, 400));
  // 真实运行是通过 IPC 启动的，首页需要从历史对话里打开它才能看到确认卡
  await window.webContents.executeJavaScript(
    "document.querySelector('.home-history-toggle')?.click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const openedRealRun = await window.webContents.executeJavaScript(
    `(() => {
      const item = Array.from(document.querySelectorAll('.home-history-item')).find((node) =>
        node.textContent.includes('真实冒烟'),
      );
      if (!item) return false;
      item.click();
      return true;
    })()`,
    true,
  );
  assert.ok(openedRealRun, "历史对话里找不到真实冒烟运行");
  await new Promise((resolve) => setTimeout(resolve, 600));
  const stepCard = await window.webContents.executeJavaScript(
    `({
      kind: document.querySelector('.home-review')?.dataset.reviewKind ?? '',
      title: document.querySelector('#home-review-title')?.textContent ?? '',
      primary: document.querySelector('.home-review-actions .button-primary')?.textContent ?? '',
      hasReject: Array.from(document.querySelectorAll('.home-review-actions .button')).some((node) =>
        node.textContent.includes('退回修改'),
      ),
      outputs: document.querySelectorAll('.home-review-step').length,
      slot: Boolean(document.querySelector('.home-review-slot')),
      slotHeight: Math.round(document.querySelector('.home-review-slot')?.getBoundingClientRect().height ?? 0),
      composerDisplay: document.querySelector('.home-composer')
        ? getComputedStyle(document.querySelector('.home-composer')).display
        : 'missing'
    })`,
    true,
  );
  assert.equal(stepCard.slot, true, "确认面板没有占用输入框位置");
  assert.ok(stepCard.slotHeight >= 120, `确认面板高度异常：${stepCard.slotHeight}`);
  assert.equal(stepCard.composerDisplay, "none", "等待确认时输入框仍然可见");
  assert.equal(stepCard.kind, "step", `步骤确认卡类型异常：${stepCard.kind}`);
  assert.match(stepCard.title, /步骤确认/, `步骤确认卡标题异常：${stepCard.title}`);
  assert.match(stepCard.primary, /确认并交给下一个 AI/, `确认按钮文案异常：${stepCard.primary}`);
  assert.ok(stepCard.hasReject, "步骤确认缺少退回修改入口");
  assert.ok(stepCard.outputs >= 1, "步骤确认卡未展示本阶段产出");
  console.log(`STEP_REVIEW_UI_OK stages=${gated.run.review.stages.join(",")} outputs=${stepCard.outputs}`);

  // 阶段气泡里的产出文件入口：点击后应能预览内容
  const fileChipClicked = await window.webContents.executeJavaScript(
    `(() => {
      const chip = document.querySelector('.chat-file');
      if (!chip) return false;
      chip.click();
      return true;
    })()`,
    true,
  );
  assert.ok(fileChipClicked, "阶段气泡没有产出文件入口");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const filePreview = await window.webContents.executeJavaScript(
    `({
      open: Boolean(document.querySelector('.app-file-preview-modal')),
      name: document.querySelector('.app-file-preview-head strong')?.textContent ?? '',
      content: document.querySelector('.app-file-preview-content')?.textContent ?? ''
    })`,
    true,
  );
  assert.equal(filePreview.open, true, "点击产出文件没有打开预览");
  assert.match(filePreview.name, /smoke-output\.txt/, `预览文件名异常：${filePreview.name}`);
  assert.match(filePreview.content, /ok/, "预览内容为空");
  await settle(window);
  const filePreviewShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step5-file-preview.png"), filePreviewShot.toPNG());
  await window.webContents.executeJavaScript(
    "document.querySelector('.app-file-preview-modal .app-modal-close')?.click()",
    true,
  );
  console.log(`STAGE_FILE_PREVIEW_OK name=${filePreview.name}`);
  await settle(window);
  const stepReviewShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step5-step-review.png"), stepReviewShot.toPNG());

  // 关闭闸门后点击确认，剩余阶段自动跑完
  await window.webContents.executeJavaScript("window.aiWorkflow.workflow.setStepReview(false)", true);
  await window.webContents.executeJavaScript(
    "document.querySelector('.home-review-actions .button-primary').click()",
    true,
  );
  await window.webContents.executeJavaScript(
    `(async () => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const detail = await window.aiWorkflow.workflow.get("${realRunId}");
        if (detail.run.status !== "running") return detail.run.status;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return "TIMEOUT";
    })()`,
    true,
  );
  realDetail = await window.webContents.executeJavaScript(
    `window.aiWorkflow.workflow.get("${realRunId}")`,
    true,
  );
  assert.equal(realDetail.run.status, "completed", `真实模式未跑完：${realDetail.run.error}`);
  const researchStage = realDetail.stages.find((stage) => stage.stage === "RESEARCH");
  assert.equal(researchStage.role, "manager", "未绑定角色应升级到 manager");
  assert.equal(researchStage.escalated, true);
  assert.equal(researchStage.attempts, 3);
  assert.ok(researchStage.output && researchStage.output._escalation, "升级后应补充 _escalation");

  await clickNav(window, "工作台");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-run-item')).find((node) => node.textContent.includes('真实冒烟')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 600));
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-stage')).find((node) => node.textContent.includes('市场调研')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const escalationText = await window.webContents.executeJavaScript(
    "document.querySelector('.wb-escalation')?.innerText ?? ''",
    true,
  );
  assert.ok(escalationText.includes("管理模型接管"), `升级信息未展示：${escalationText.slice(0, 120)}`);
  // 报告栏也要能打开这一轮的产出文件
  const reportFileClicked = await window.webContents.executeJavaScript(
    `(() => {
      const head = Array.from(document.querySelectorAll('.wb-report-body .wb-file-head')).find((node) =>
        node.textContent.includes('smoke-output.txt'),
      );
      if (!head) return false;
      head.click();
      return true;
    })()`,
    true,
  );
  assert.ok(reportFileClicked, "报告栏没有产出文件入口");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const reportFilePreview = await window.webContents.executeJavaScript(
    `({
      open: Boolean(document.querySelector('.app-file-preview-modal')),
      name: document.querySelector('.app-file-preview-head strong')?.textContent ?? '',
      content: document.querySelector('.app-file-preview-content')?.textContent ?? ''
    })`,
    true,
  );
  assert.equal(reportFilePreview.open, true, "报告栏点击文件没有打开预览");
  assert.match(reportFilePreview.name, /smoke-output\.txt/);
  assert.match(reportFilePreview.content, /ok/);
  await window.webContents.executeJavaScript(
    "document.querySelector('.app-file-preview-modal .app-modal-close')?.click()",
    true,
  );
  console.log(`REPORT_STAGE_FILES_OK name=${reportFilePreview.name}`);
  await settle(window);
  const realShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step5-workflow-real.png"), realShot.toPNG());
  await new Promise((resolve) => realServer.close(resolve));
  console.log(`REAL_MODE_OK status=${realDetail.run.status} researchRole=${researchStage.role}`);

  // ───────────── Step 6：四栏工作台、报告视图与日志流 ─────────────
  // 重新打开 mock 运行，逐个 Tab 校验结构化视图
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-run-item')).find((node) => node.textContent.includes('内容社区') || node.textContent.includes('任务看板') || node.textContent.includes('团队任务看板')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 600));

  const tabExpectations = [
    { index: 2, label: "PRD", selector: ".wb-story", min: 4 },
    { index: 3, label: "UI 设计", selector: ".wb-table tbody tr", min: 6 },
    { index: 4, label: "任务拆解", selector: ".wb-method", min: 4 },
    { index: 5, label: "代码产物", selector: ".wb-file", min: 3 },
    { index: 6, label: "测试", selector: ".wb-verdict", min: 1 },
    { index: 7, label: "验收", selector: ".wb-check-item", min: 5 },
  ];
  for (const item of tabExpectations) {
    await window.webContents.executeJavaScript(`document.querySelectorAll('.wb-tab')[${item.index}].click()`, true);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const count = await window.webContents.executeJavaScript(
      `document.querySelectorAll('${item.selector}').length`,
      true,
    );
    assert.ok(count >= item.min, `${item.label} 视图内容不足：${count} < ${item.min}`);
    if (item.label === "代码产物") {
      await window.webContents.executeJavaScript("document.querySelector('.wb-file-head').click()", true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const codeText = await window.webContents.executeJavaScript(
        "document.querySelector('.wb-code')?.textContent ?? ''",
        true,
      );
      assert.ok(codeText.includes("CREATE TABLE"), `代码预览未展开：${codeText.slice(0, 80)}`);
      await window.webContents.executeJavaScript(
        `document.querySelector('.wb-file-actions .wb-raw-toggle')?.click()`,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const fullCode = await window.webContents.executeJavaScript(
        `document.querySelector('.app-file-preview-content')?.textContent ?? ''`,
        true,
      );
      assert.ok(fullCode.includes("CREATE TABLE"), `代码全文预览未打开：${fullCode.slice(0, 80)}`);
      await window.webContents.executeJavaScript(
        `document.querySelector('.app-file-preview-modal .app-modal-close')?.click()`,
        true,
      );
    }
  }
  console.log(`REPORT_TABS_OK tabs=${tabExpectations.length}`);

  // 验收视图应显示评分与未通过项
  const acceptanceView = await window.webContents.executeJavaScript(
    `({
      kpis: Array.from(document.querySelectorAll('.wb-kpi strong')).map((node) => node.textContent),
      failed: document.querySelectorAll('.wb-check-item.is-fail').length
    })`,
    true,
  );
  assert.ok(acceptanceView.kpis.some((value) => value.includes("88")), `验收评分异常：${acceptanceView.kpis.join(",")}`);
  assert.equal(acceptanceView.failed, 1, "验收清单应标出 1 个未通过项");

  // 回到调研报告并截图（第 2 个 Tab；第 1 个是任务划分）
  await window.webContents.executeJavaScript("document.querySelectorAll('.wb-tab')[1].click()", true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await settle(window);
  const reportShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step6-report.png"), reportShot.toPNG());

  // 右栏日志流：真实模式运行应留下阶段日志与模型输出
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-run-item')).find((node) => node.textContent.includes('真实冒烟')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 600));
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-stage')).find((node) => node.textContent.includes('市场调研')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const logState = await window.webContents.executeJavaScript(
    `({
      entries: document.querySelectorAll('.wb-log-entry').length,
      streams: document.querySelectorAll('.wb-stream-text').length,
      foot: document.querySelector('.wb-log-foot')?.textContent ?? ''
    })`,
    true,
  );
  assert.ok(logState.entries > 0, "右栏日志流没有任何条目");
  assert.ok(logState.streams > 0, "右栏未显示模型流式输出");
  assert.match(logState.foot, /市场调研/, `日志流底部未显示当前阶段：${logState.foot}`);

  // 日志过滤：切到「动作」后思考与输出应被隐藏
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.wb-filter')).find((node) => node.textContent === '动作').click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const filtered = await window.webContents.executeJavaScript(
    "document.querySelectorAll('.wb-stream-text').length",
    true,
  );
  assert.equal(filtered, 0, "动作过滤后仍显示模型输出");
  await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('.wb-filter')).find((node) => node.textContent === '全部').click()",
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  await settle(window);
  const logShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step6-logstream.png"), logShot.toPNG());
  console.log(`LOG_STREAM_OK entries=${logState.entries} streams=${logState.streams}`);

  // 工具状态条应反映搜索配置与本地工具
  const statusText = await window.webContents.executeJavaScript(
    "document.querySelector('.wb-status-strip')?.innerText ?? ''",
    true,
  );
  assert.ok(statusText.includes("无头爬虫"), "状态条缺少无头爬虫指示");
  assert.ok(statusText.includes("本地工具"), "状态条缺少本地工具指示");
  console.log(`TOOL_STATUS_OK ${statusText.replace(/\s+/g, " ").slice(0, 80)}`);

  // ───────────── Step 7：首页对话界面、进度与 AI 额度 ─────────────
  await clickNav(window, "首页");

  // 额度设置与清零走真实 IPC
  const quotaBefore = await window.webContents.executeJavaScript("window.aiWorkflow.quota.getState()", true);
  assert.ok(quotaBefore.endpoints.length > 0, "额度台账没有任何端点");
  const targetEndpoint = quotaBefore.endpoints.find((item) => item.model === "real-manager-model") ?? quotaBefore.endpoints[0];

  const quotaAfterSet = await window.webContents.executeJavaScript(
    `window.aiWorkflow.quota.setQuota("${targetEndpoint.endpointId}", 100000)`,
    true,
  );
  const setItem = quotaAfterSet.endpoints.find((item) => item.endpointId === targetEndpoint.endpointId);
  assert.equal(setItem.quotaTokens, 100000, "额度上限未写入");
  assert.ok(setItem.remainingTokens !== null, "设置上限后应能算出剩余额度");
  assert.equal(setItem.remainingTokens, 100000 - setItem.usedTokens, "剩余额度计算错误");

  // 真实模式已跑过一次，用量应大于 0
  assert.ok(setItem.usedTokens > 0, `真实模式调用后用量仍为 0：${JSON.stringify(setItem)}`);
  assert.ok(setItem.callCount > 0, "调用次数未累计");
  console.log(`QUOTA_OK used=${setItem.usedTokens} remaining=${setItem.remainingTokens} calls=${setItem.callCount} estimated=${setItem.estimatedCallCount}`);

  // 在首页输入需求并发送，先切回 OFF 跑一次内置数据对话
  await window.webContents.executeJavaScript(
    'window.aiWorkflow.permissions.setAiLevel("off")',
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 350));
  await window.webContents.executeJavaScript(
    `(() => {
      const textarea = document.querySelector('.home-composer textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, '做一个团队任务看板 SaaS：支持看板拖拽、成员权限、评论通知与 REST API');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  await window.webContents.executeJavaScript("document.querySelector('.home-composer .wb-button.is-primary').click()", true);

  const chatDeadline = Date.now() + 40_000;
  let chatDone = false;
  while (Date.now() < chatDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const statusText = await window.webContents.executeJavaScript(
      "document.querySelector('.home-current')?.textContent ?? ''",
      true,
    );
    if (statusText.includes("全部 13 个阶段已完成")) {
      chatDone = true;
      break;
    }
  }
  assert.ok(chatDone, "首页对话未在 40 秒内跑完");

  const chatState = await window.webContents.executeJavaScript(
    `({
      userBubbles: document.querySelectorAll('.chat-bubble.is-user').length,
      aiBubbles: document.querySelectorAll('.chat-bubble.is-ai').length,
      replies: document.querySelectorAll('.chat-reply').length,
      metrics: document.querySelectorAll('.chat-metrics span').length,
      progress: document.querySelector('.home-progress-numbers strong')?.textContent ?? '',
      current: document.querySelector('.home-current')?.textContent ?? '',
      modelLabels: Array.from(document.querySelectorAll('.chat-model')).map((node) => node.textContent),
      doneBubble: document.querySelectorAll('.chat-bubble.is-done').length
    })`,
    true,
  );
  assert.equal(chatState.userBubbles, 1, "缺少用户需求气泡");
  assert.equal(chatState.aiBubbles, 14, `AI 气泡应为 13 阶段 + 1 完成总结，实际 ${chatState.aiBubbles}`);
  assert.equal(chatState.progress, "100%", `整体进度异常：${chatState.progress}`);
  assert.match(chatState.current, /全部 13 个阶段已完成/, `进度卡当前状态异常：${chatState.current}`);
  assert.ok(chatState.replies >= 10, `完成回复数量不足：${chatState.replies}`);
  assert.ok(chatState.metrics > 0, "回复缺少指标标签");
  assert.equal(chatState.doneBubble, 1, "缺少完成总结气泡");
  assert.ok(chatState.modelLabels.length >= 10, "AI 气泡未标明负责模型");
  assert.ok(chatState.modelLabels.every((label) => label.length > 0), "存在空的负责模型标签");
  console.log(`HOME_CHAT_OK bubbles=${chatState.aiBubbles} replies=${chatState.replies} metrics=${chatState.metrics}`);

  await settle(window);
  const homeShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step7-home.png"), homeShot.toPNG());

  // 运行中流程只用一条节点线，不再铺开阶段瓦片
  const flowState = await window.webContents.executeJavaScript(
    `({
      dots: document.querySelectorAll('.home-mini-dots .home-mini-dot').length,
      tiles: document.querySelectorAll('.home-stage').length,
      expandButtons: Array.from(document.querySelectorAll('.home-progress .wb-button')).filter((node) => node.textContent.includes('展开')).length
    })`,
    true,
  );
  assert.equal(flowState.dots, 13, `运行中流程线应有 13 个节点，实际 ${flowState.dots}`);
  assert.equal(flowState.tiles, 0, `不应再渲染阶段瓦片，实际 ${flowState.tiles}`);
  assert.equal(flowState.expandButtons, 0, "不应再有展开阶段按钮");
  console.log(`HOME_FLOW_OK dots=${flowState.dots} tiles=0`);

  await settle(window);
  const flowShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step7-home-flow.png"), flowShot.toPNG());

  // 额度栏应显示剩余额度与用量
  const quotaPanel = await window.webContents.executeJavaScript(
    `({
      cards: document.querySelectorAll('.quota-card').length,
      text: document.querySelector('.home-side-body')?.innerText ?? ''
    })`,
    true,
  );
  assert.ok(quotaPanel.cards > 0, "额度栏没有任何模型卡片");
  assert.ok(quotaPanel.text.includes("剩余"), "额度栏未显示剩余额度");
  assert.ok(quotaPanel.text.includes("已用"), "额度栏未显示已用量");
  console.log(`QUOTA_PANEL_OK cards=${quotaPanel.cards}`);

  // 滚到有真实用量的额度卡片，确认进度条与剩余额度渲染正常
  await window.webContents.executeJavaScript(
    `(() => {
      const body = document.querySelector('.home-side-body');
      const card = Array.from(document.querySelectorAll('.quota-card')).find((node) => node.textContent.includes('real-manager-model'));
      if (body && card) body.scrollTop = card.offsetTop - body.offsetTop - 12;
    })()`,
    true,
  );
  await settle(window, 400);
  const quotaShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step7-quota.png"), quotaShot.toPNG());
  const quotaCardText = await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.quota-card')).find((node) => node.textContent.includes('real-manager-model'))?.innerText ?? ''`,
    true,
  );
  assert.ok(quotaCardText.includes("剩余"), `有额度的卡片未显示剩余：${quotaCardText}`);
  assert.ok(quotaCardText.includes("已用"), `有额度的卡片未显示已用：${quotaCardText}`);
  console.log(`QUOTA_CARD_OK ${quotaCardText.replace(/\s+/g, " ").slice(0, 90)}`);

  // ───────────── Step 8：窄窗口（1080×700）布局回归 ─────────────
  // 评测 P1-01：五列/三栏在 1080 下挤压、裁切、日志流整列消失；这里锁定修复后的最小可用形态
  window.setSize(1080, 700);
  await settle(window, 800);
  const narrowHome = await window.webContents.executeJavaScript(
    `({
      viewport: [window.innerWidth, window.innerHeight],
      shellOverflow: (() => { const node = document.querySelector('.home-shell'); return node.scrollWidth - node.clientWidth; })(),
      chatWidth: Math.round(document.querySelector('.home-chat')?.getBoundingClientRect().width ?? 0),
      sideWidth: Math.round(document.querySelector('.home-side')?.getBoundingClientRect().width ?? 0),
      sideVisible: getComputedStyle(document.querySelector('.home-side')).display !== 'none',
      headHeight: Math.round(document.querySelector('.home-head')?.getBoundingClientRect().height ?? 0)
    })`,
    true,
  );
  assert.ok(
    narrowHome.viewport[0] >= 1000 && narrowHome.viewport[0] <= 1100,
    `窄窗宽度异常：${narrowHome.viewport.join("x")}`,
  );
  assert.ok(narrowHome.shellOverflow <= 0, `窄窗下首页横向溢出：${narrowHome.shellOverflow}`);
  assert.equal(narrowHome.sideVisible, true, "窄窗下额度栏不应消失");
  assert.ok(narrowHome.sideWidth >= 260, `窄窗下额度栏被压得太窄：${narrowHome.sideWidth}px`);
  assert.ok(narrowHome.chatWidth >= 440, `窄窗下对话区被压扁：${narrowHome.chatWidth}px`);
  assert.ok(narrowHome.headHeight <= 80, `窄窗下首页头部换行：${narrowHome.headHeight}px`);

  // 工作区栏在窄窗口应改为覆盖层，而不是再挤掉一列对话区
  await window.webContents.executeJavaScript("document.querySelector('.home-workspace-toggle').click()", true);
  await settle(window, 500);
  const narrowDock = await window.webContents.executeJavaScript(
    `(() => {
      const dock = document.querySelector('.workspace-dock');
      const rect = dock?.getBoundingClientRect();
      return {
        dock: document.querySelectorAll('.workspace-dock').length,
        position: dock ? getComputedStyle(dock).position : "",
        right: rect ? Math.round(rect.right) : 0,
        width: rect ? Math.round(rect.width) : 0,
        viewport: window.innerWidth,
        chatWidth: Math.round(document.querySelector('.home-chat')?.getBoundingClientRect().width ?? 0),
        shellOverflow: (() => { const node = document.querySelector('.home-shell'); return node.scrollWidth - node.clientWidth; })()
      };
    })()`,
    true,
  );
  assert.equal(narrowDock.dock, 1, "窄窗下工作区栏展开失败");
  assert.equal(narrowDock.position, "absolute", "窄窗下工作区栏应改为覆盖层");
  assert.ok(narrowDock.right <= narrowDock.viewport, `工作区栏超出窗口：${narrowDock.right} > ${narrowDock.viewport}`);
  assert.ok(narrowDock.width >= 220, `窄窗下工作区栏过窄：${narrowDock.width}px`);
  assert.ok(narrowDock.chatWidth >= 440, `工作区栏展开后对话区被压扁：${narrowDock.chatWidth}px`);
  assert.ok(narrowDock.shellOverflow <= 0, `工作区栏展开后首页横向溢出：${narrowDock.shellOverflow}`);
  await window.webContents.executeJavaScript("document.querySelector('.home-workspace-toggle').click()", true);
  await settle(window, 300);
  console.log(`NARROW_HOME_OK ${narrowHome.viewport.join("x")} chat=${narrowHome.chatWidth} dockOverlay=${narrowDock.position}`);

  // 工作台：日志流在窄窗口收进右侧抽屉，且必须可达
  await clickNav(window, "工作台");
  await settle(window, 400);
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.wb-run-item')).find((node) => node.textContent.includes('真实冒烟'))?.click()`,
    true,
  );
  await settle(window, 600);
  const narrowWorkbench = await window.webContents.executeJavaScript(
    `({
      logDisplay: getComputedStyle(document.querySelector('.wb-log-col')).display,
      toggleDisplay: getComputedStyle(document.querySelector('[data-testid="wb-log-toggle"]')).display,
      reportWidth: Math.round(document.querySelector('.wb-report-col')?.getBoundingClientRect().width ?? 0),
      columnsOverflow: (() => { const node = document.querySelector('.wb-columns'); return node.scrollWidth - node.clientWidth; })(),
      topbarOverflow: (() => { const node = document.querySelector('.wb-topbar'); return node.scrollWidth - node.clientWidth; })()
    })`,
    true,
  );
  assert.equal(narrowWorkbench.logDisplay, "none", "窄窗下日志栏不应继续占三栏");
  assert.notEqual(narrowWorkbench.toggleDisplay, "none", "窄窗下缺少日志流开关");
  assert.ok(narrowWorkbench.reportWidth >= 520, `窄窗下报告栏被压扁：${narrowWorkbench.reportWidth}px`);
  assert.ok(narrowWorkbench.columnsOverflow <= 0, `窄窗下工作台横向溢出：${narrowWorkbench.columnsOverflow}`);
  assert.ok(narrowWorkbench.topbarOverflow <= 0, `窄窗下工作台顶栏横向溢出：${narrowWorkbench.topbarOverflow}`);

  await window.webContents.executeJavaScript(
    "document.querySelector('[data-testid=\"wb-log-toggle\"]').click()",
    true,
  );
  const openedLog = await waitFor(
    window,
    "窄窗日志抽屉展开",
    `(() => {
      const node = document.querySelector('.wb-log-col');
      const rect = node.getBoundingClientRect();
      return {
        display: getComputedStyle(node).display,
        width: Math.round(rect.width),
        right: Math.round(rect.right),
        viewport: window.innerWidth,
        expanded: document.querySelector('[data-testid="wb-log-toggle"]').getAttribute('aria-expanded'),
        entries: node.querySelectorAll('.wb-log-entry').length,
        blockWidth: (() => {
          const block = node.querySelector('.wb-log-block');
          return block ? Math.round(block.getBoundingClientRect().width) : 0;
        })()
      };
    })()`,
    (shape) => shape.display !== "none" && shape.width >= 320 && shape.entries > 0,
  );
  assert.equal(openedLog.expanded, "true", "日志抽屉未标记为展开");
  if (openedLog.blockWidth > 0) {
    assert.ok(openedLog.blockWidth >= 160, `日志详情块被挤成竖排：${openedLog.blockWidth}px`);
  }
  assert.ok(
    Math.abs(openedLog.right - openedLog.viewport) <= 1,
    `日志抽屉未贴住右边：${openedLog.right} / ${openedLog.viewport}`,
  );
  await settle(window, 300);
  const narrowLogShot = await window.webContents.capturePage();
  await writeFile(path.join(outputDirectory, "step8-narrow-log-drawer.png"), narrowLogShot.toPNG());

  // Esc 应能收起抽屉，键盘用户不用去够按钮
  await window.webContents.executeJavaScript(
    "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))",
    true,
  );
  const closedLog = await waitFor(
    window,
    "Esc 收起日志抽屉",
    "getComputedStyle(document.querySelector('.wb-log-col')).display",
    (value) => value === "none",
  );
  assert.equal(closedLog, "none", "Esc 未收起日志抽屉");
  console.log(
    `NARROW_WORKBENCH_OK report=${narrowWorkbench.reportWidth} logWidth=${openedLog.width} entries=${openedLog.entries}`,
  );

  // 恢复默认窗口尺寸，避免影响收尾
  window.setSize(1440, 920);
  await settle(window, 400);

  // ───────────── Step 9：返回首页保留当前对话 +「新对话」按钮 ─────────────
  await clickNav(window, "首页");
  await waitFor(
    window,
    "首页恢复当前对话",
    "Boolean(document.querySelector('.home-view:not(.is-hidden) .chat-bubble.is-user'))",
    (value) => value === true,
  );
  const homeBefore = await window.webContents.executeJavaScript(
    `({
      bubble: document.querySelector('.chat-bubble.is-user p')?.textContent ?? '',
      newChatVisible: (() => {
        const node = document.querySelector('[data-testid="home-new-chat"]');
        return Boolean(node && node.getBoundingClientRect().width > 0);
      })()
    })`,
    true,
  );
  assert.ok(homeBefore.bubble.length > 0, "首页没有当前对话气泡");
  assert.equal(homeBefore.newChatVisible, true, "查看历史对话时应显示「新对话」按钮");

  await clickNav(window, "工作台");
  await settle(window, 300);
  await clickNav(window, "首页");
  await waitFor(
    window,
    "从工作台返回首页",
    "Boolean(document.querySelector('.home-view:not(.is-hidden) .chat-bubble.is-user'))",
    (value) => value === true,
  );
  const homeAfter = await window.webContents.executeJavaScript(
    `({
      bubble: document.querySelector('.chat-bubble.is-user p')?.textContent ?? '',
      newChatVisible: (() => {
        const node = document.querySelector('[data-testid="home-new-chat"]');
        return Boolean(node && node.getBoundingClientRect().width > 0);
      })()
    })`,
    true,
  );
  assert.equal(homeAfter.bubble, homeBefore.bubble, "切到工作台再回首页后当前对话被重置");
  assert.equal(homeAfter.newChatVisible, true, "返回首页后「新对话」按钮丢失");
  console.log("HOME_STATE_OK conversation preserved");

  await window.webContents.executeJavaScript(
    "document.querySelector('[data-testid=\"home-new-chat\"]').click()",
    true,
  );
  const newChatState = await waitFor(
    window,
    "新对话清空",
    `({
      users: document.querySelectorAll('.chat-bubble.is-user').length,
      empty: Boolean(document.querySelector('.home-empty')),
      button: document.querySelectorAll('[data-testid="home-new-chat"]').length
    })`,
    (value) => value.users === 0 && value.empty === true && value.button === 0,
  );
  assert.equal(newChatState.button, 0, "已经是新对话时不应再显示「新对话」按钮");
  console.log("NEW_CHAT_OK empty and button hidden");

  console.log(`UI_SMOKE_OK endpoints=${state.endpoints.length} encryption=${state.storage.encryptionAvailable} nav=${renderState.navItems.join("/")} encryptedConnection=${connectionResult.ok}`);
  console.log(`SCREENSHOT=${outputPath}`);
  window.destroy();
  database.close();
  database = undefined;
  await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
  // 用 exit(0) 明确成功退出：quit() 在测试窗口销毁后可能被 Electron 记为异常退出
  app.exit(0);
}

run().catch(async (error) => {
  console.error(error);
  server?.close();
  database?.close();
  if (userDataDir) await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
  app.exit(1);
});


