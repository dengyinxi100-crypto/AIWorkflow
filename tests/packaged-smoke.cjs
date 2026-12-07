const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright-core");

/**
 * Step 7：打包产物自测。
 *
 * 验证三件事：
 * 1. exe 里的 asar 只有驱动壳，不含业务代码；
 * 2. 便携 exe 能加载同级的外部 app 目录（不是内置代码）；
 * 3. 外部 app 的主进程 IPC、前端界面、说明书都可用。
 *
 * 运行前需先执行 npm run pack（产出 release/package）。
 */

const root = path.resolve(__dirname, "..");
const packageDir = path.join(root, "release", "package");
const portableExe = path.join(packageDir, "AIWorkflow-0.1.0-portable.exe");
const appDir = path.join(packageDir, "app");
const artifacts = path.join(root, "artifacts");
const DEBUG_PORT = 9347;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 用 CDP 直接截图。
 * 不用 page.screenshot：它会等待网页字体加载，离线环境下会超时。
 */
async function capture(page, fileName) {
  const client = await page.context().newCDPSession(page);
  const { data } = await client.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(path.join(artifacts, fileName), Buffer.from(data, "base64"));
  await client.detach().catch(() => undefined);
}

function checkLayout() {
  assert.ok(existsSync(portableExe), `缺少便携 exe：${portableExe}`);
  assert.ok(existsSync(appDir), `缺少外部 app 目录：${appDir}`);
  for (const entry of [
    path.join("dist-electron", "main", "main.js"),
    path.join("dist-electron", "preload", "preload.js"),
    path.join("dist", "index.html"),
    "app.json",
    "使用说明书.md",
  ]) {
    assert.ok(existsSync(path.join(appDir, entry)), `app 目录缺少 ${entry}`);
  }
  assert.ok(existsSync(path.join(packageDir, "使用说明书.md")), "发布目录缺少说明书");
  const size = statSync(portableExe).size;
  assert.ok(size > 50 * 1024 * 1024, `便携 exe 体积异常：${size}`);
  console.log(`LAYOUT_OK exe=${(size / 1024 / 1024).toFixed(1)}MB app=${appDir}`);
}

/** asar 里只允许出现驱动壳与它依赖的共享模块 */
async function checkAsar() {
  const asar = require("@electron/asar");
  const asarPath = path.join(packageDir, "win-unpacked", "resources", "app.asar");
  assert.ok(existsSync(asarPath), `缺少 app.asar：${asarPath}`);

  const entries = asar.listPackage(asarPath).map((item) => item.replace(/\\/g, "/"));
  assert.ok(entries.includes("/dist-electron/shell/main.js"), "asar 缺少驱动壳入口");
  assert.ok(entries.includes("/dist-electron/shared/ipc.js"), "asar 缺少驱动壳依赖的共享模块");

  // 业务代码一律不得进入 exe
  for (const forbidden of ["/dist-electron/main", "/dist-electron/preload", "/dist/", "/node_modules"]) {
    assert.ok(
      !entries.some((entry) => entry.startsWith(forbidden)),
      `asar 不应包含业务代码：${forbidden}`,
    );
  }
  const size = statSync(asarPath).size;
  assert.ok(size < 200 * 1024, `asar 体积过大，疑似混入业务代码：${size}`);
  console.log(`ASAR_OK entries=${entries.length} size=${size}B`);
  console.log(`  ${entries.join(" ")}`);
}

async function waitForDebuggerUrl(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch {
      // 便携 exe 首次运行需要解压，等待期间连接被拒绝属正常
    }
    await sleep(500);
  }
  return null;
}

/** 启动便携 exe 并通过调试端口检查真实运行状态 */
async function checkPortableRuntime() {
  const env = { ...process.env };
  // 某些 AI 编程工具会注入该变量，Electron 会因此以纯 Node 模式启动而无法创建窗口
  delete env.ELECTRON_RUN_AS_NODE;

  // 独立 userData：避免和用户正在运行的正式实例抢磁盘缓存（表现为 ERR_FAILED 加载失败）
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "aiworkflow-packaged-"));
  const child = spawn(
    portableExe,
    [`--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profileDir}`],
    {
      cwd: packageDir,
      stdio: "ignore",
      windowsHide: true,
      env,
    },
  );

  let browser = null;
  try {
    const version = await waitForDebuggerUrl(DEBUG_PORT, 90_000);
    assert.ok(version, "便携 exe 未在 90 秒内启动调试端口");
    console.log(`PORTABLE_BOOT_OK browser=${version.Browser}`);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
    const context = browser.contexts()[0];
    assert.ok(context, "未取得渲染上下文");
    const page = await context.waitForEvent("page", { timeout: 30_000 }).catch(() => context.pages()[0]);
    assert.ok(page, "便携 exe 未创建窗口");

    await page.waitForSelector(".titlebar", { timeout: 30_000 });
    await page.waitForSelector(".nav-item", { timeout: 30_000 });

    const info = await page.evaluate(() => window.aiWorkflow.shell.getInfo());
    assert.equal(
      path.normalize(info.appDir).toLowerCase(),
      path.normalize(appDir).toLowerCase(),
      `便携 exe 未加载同级 app 目录：${info.appDir}`,
    );
    assert.equal(info.appName, "AIWorkflow");
    assert.equal(info.appVersion, "0.1.0");
    assert.match(info.shellVersion, /^\d+\.\d+\.\d+$/, `驱动版本异常：${info.shellVersion}`);
    assert.notEqual(info.shellVersion, info.electronVersion, "驱动版本不应等于 Electron 版本");

    const shape = await page.evaluate(() => ({
      url: location.href,
      titlebar: document.querySelectorAll(".titlebar").length,
      buttons: document.querySelectorAll(".titlebar-button").length,
      nav: document.querySelectorAll(".nav-item").length,
    }));
    assert.ok(shape.url.includes("/app/dist/index.html"), `前端未来自外部 app 目录：${shape.url}`);
    assert.equal(shape.titlebar, 1, "自绘标题栏缺失");
    assert.equal(shape.buttons, 3, "标题栏按钮数量异常");
    assert.equal(shape.nav, 3, `导航项数量异常：${shape.nav}`);

    const state = await page.evaluate(() => window.aiWorkflow.settings.getState());
    assert.ok(Array.isArray(state.endpoints), "外部主进程 IPC 不可用");

    // 发布件默认开启「每步确认」：真实模型每个阶段完成后必须停下等用户审查
    const stepReviewDefault = await page.evaluate(
      () => document.querySelector('[data-testid="home-step-review"]')?.checked ?? null,
    );
    assert.equal(stepReviewDefault, true, "发布件默认未开启每步确认");
    console.log("PORTABLE_STEP_REVIEW_OK default=on");

    await capture(page, "step7-packaged-home.png");

    // 窄窗口断点：发布件必须和源码构建一样，在 1080 宽下保持可用（评测 P1-01）
    {
      const client = await page.context().newCDPSession(page);
      await client.send("Emulation.setDeviceMetricsOverride", {
        width: 1080,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await sleep(600);
      const compact = await page.evaluate(() => {
        const shell = document.querySelector(".home-shell");
        return {
          viewport: [window.innerWidth, window.innerHeight],
          chatWidth: Math.round(document.querySelector(".home-chat")?.getBoundingClientRect().width ?? 0),
          sideWidth: Math.round(document.querySelector(".home-side")?.getBoundingClientRect().width ?? 0),
          overflow: shell ? shell.scrollWidth - shell.clientWidth : -1,
        };
      });
      await client.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
      await client.detach().catch(() => undefined);
      await sleep(400);
      assert.ok(compact.viewport[0] <= 1100, `窄窗视口异常：${compact.viewport.join("x")}`);
      assert.equal(compact.overflow, 0, `窄窗下首页横向溢出：${compact.overflow}`);
      assert.ok(compact.chatWidth >= 440, `窄窗下对话区被压扁：${compact.chatWidth}px`);
      assert.ok(compact.sideWidth >= 260, `窄窗下额度栏被压扁：${compact.sideWidth}px`);
      console.log(`PORTABLE_NARROW_OK viewport=${compact.viewport.join("x")} chat=${compact.chatWidth}`);
    }

    // 说明书必须来自外部 app 目录（首页右上角浮层）
    await page.waitForSelector(".home-head-state button", { timeout: 15_000 });
    await page.evaluate(() => {
      Array.from(document.querySelectorAll(".home-head-state button"))
        .find((node) => node.textContent.includes("说明书"))
        .click();
    });
    await page.waitForSelector(".manual-heading", { timeout: 15_000 });
    const manual = await page.evaluate(() => ({
      headings: document.querySelectorAll(".manual-heading").length,
      tables: document.querySelectorAll(".manual-table").length,
      missing: document.querySelectorAll(".empty-state").length,
      path: document.querySelector(".manual-source code")?.textContent ?? "",
    }));
    assert.equal(manual.missing, 0, "外部 app 目录缺少说明书");
    assert.ok(manual.headings >= 20, `说明书标题数量异常：${manual.headings}`);
    assert.ok(manual.tables >= 5, `说明书表格数量异常：${manual.tables}`);
    assert.ok(
      manual.path.replace(/\\/g, "/").includes("/app/"),
      `说明书未从外部 app 目录读取：${manual.path}`,
    );

    await capture(page, "step7-packaged-manual.png");

    console.log(`PORTABLE_APP_OK appDir=${info.appDir} shell=${info.shellVersion} app=${info.appVersion}`);
    console.log(`PORTABLE_UI_OK url=${shape.url} titlebar=${shape.titlebar} nav=${shape.nav}`);
    console.log(`PORTABLE_MANUAL_OK headings=${manual.headings} tables=${manual.tables} path=${manual.path}`);

    return {
      exe: portableExe,
      exeSizeMB: Number((statSync(portableExe).size / 1024 / 1024).toFixed(1)),
      appDir: info.appDir,
      shellVersion: info.shellVersion,
      appVersion: info.appVersion,
      electronVersion: info.electronVersion,
      rendererUrl: shape.url,
      manualPath: manual.path,
    };
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    child.kill();
    await sleep(500);
    // 便携 exe 会解压出独立进程，child.kill() 只杀掉解压器；按 user-data-dir 找出真正的
    // 主进程整棵树停掉，否则 9347 端口和临时目录会被下一次测试的旧实例占用。
    try {
      const escaped = profileDir.replace(/'/g, "''");
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "Name='AIWorkflow.exe'" | Where-Object { $_.CommandLine -like '*${escaped}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ],
        { stdio: "ignore", windowsHide: true, timeout: 20_000 },
      );
    } catch {
      // 清理失败不影响测试结论
    }
    await sleep(800);
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch (error) {
      console.log(`PROFILE_CLEANUP_SKIPPED ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function main() {
  mkdirSync(artifacts, { recursive: true });
  checkLayout();
  await checkAsar();
  const report = await checkPortableRuntime();
  writeFileSync(
    path.join(artifacts, "step7-packaged-report.json"),
    `${JSON.stringify({ ok: true, checkedAt: new Date().toISOString(), ...report }, null, 2)}\n`,
    "utf8",
  );
  console.log("STEP7_PACKAGED_OK");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
