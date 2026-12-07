const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const { mkdir, writeFile } = require("node:fs/promises");
const path = require("node:path");

/**
 * 验证「只封装驱动」：用驱动壳入口启动，应用代码全部来自外部 app 目录。
 * 运行前需先执行 npm run build && npm run stage:app。
 */

const root = path.resolve(__dirname, "..");
const appDir = path.join(root, "release", "app");
process.env.AIWORKFLOW_APP_DIR = appDir;
delete process.env.ELECTRON_RENDERER_URL;

require(path.join(root, "dist-electron/shell/main.js"));

async function run() {
  await app.whenReady();
  // 驱动壳在 whenReady 里同步加载外部主进程，等窗口出现
  const deadline = Date.now() + 20_000;
  let window = null;
  while (Date.now() < deadline) {
    window = BrowserWindow.getAllWindows()[0] ?? null;
    if (window && !window.webContents.isLoading()) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assert.ok(window, "驱动壳未创建窗口");

  const url = window.webContents.getURL();
  assert.ok(url.includes("release/app/dist/index.html"), `窗口未加载外部前端：${url}`);

  const info = await window.webContents.executeJavaScript("window.aiWorkflow.shell.getInfo()", true);
  assert.equal(info.appDir, appDir, `驱动未指向外部应用目录：${info.appDir}`);
  assert.equal(info.appName, "AIWorkflow");
  assert.equal(info.appVersion, "0.1.0");
  assert.match(info.shellVersion, /^\d+\.\d+\.\d+$/, `驱动版本异常：${info.shellVersion}`);
  assert.notEqual(info.shellVersion, info.electronVersion, "驱动版本不应等于 Electron 版本");

  const shape = await window.webContents.executeJavaScript(
    `({
      titlebar: document.querySelectorAll('.titlebar').length,
      buttons: document.querySelectorAll('.titlebar-button').length,
      nav: document.querySelectorAll('.nav-item').length,
      framed: window.outerHeight - window.innerHeight
    })`,
    true,
  );
  assert.equal(shape.titlebar, 1, "外部前端未渲染自绘标题栏");
  assert.equal(shape.buttons, 3, "标题栏按钮数量异常");
  assert.equal(shape.nav, 3, `导航项数量异常：${shape.nav}`);

  // 外部主进程注册的 IPC 必须可用（说明业务代码确实来自 app 目录）
  const state = await window.webContents.executeJavaScript("window.aiWorkflow.settings.getState()", true);
  assert.ok(Array.isArray(state.endpoints), "外部主进程 IPC 不可用");

  await new Promise((resolve) => setTimeout(resolve, 600));
  await window.webContents.executeJavaScript(
    "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    true,
  );
  const outputDirectory = path.join(root, "artifacts");
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(
    path.join(outputDirectory, "shell-driver.png"),
    (await window.webContents.capturePage()).toPNG(),
  );

  // 说明书必须来自外部 app 目录，而不是驱动壳内置（首页右上角浮层）
  await window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('.home-head-state button')).find((node) => node.textContent.includes('说明书')).click()`,
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 900));
  const manual = await window.webContents.executeJavaScript(
    `({
      headings: document.querySelectorAll('.manual-heading').length,
      tables: document.querySelectorAll('.manual-table').length,
      toc: document.querySelectorAll('.manual-toc a').length,
      missing: document.querySelectorAll('.empty-state').length,
      path: document.querySelector('.manual-source code')?.textContent ?? ''
    })`,
    true,
  );
  assert.equal(manual.missing, 0, "外部 app 目录缺少说明书");
  assert.ok(manual.headings >= 20, `说明书标题数量异常：${manual.headings}`);
  assert.ok(manual.tables >= 5, `说明书表格数量异常：${manual.tables}`);
  assert.ok(manual.toc >= 10, `说明书目录数量异常：${manual.toc}`);
  assert.ok(
    manual.path.replace(/\\/g, "/").includes("release/app"),
    `说明书未从外部 app 目录读取：${manual.path}`,
  );

  await window.webContents.executeJavaScript(
    "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    true,
  );
  await writeFile(
    path.join(outputDirectory, "manual.png"),
    (await window.webContents.capturePage()).toPNG(),
  );

  console.log(`SHELL_DRIVER_OK appDir=${info.appDir} version=${info.appVersion} url=${url}`);
  console.log(`SHELL_WINDOW_OK titlebar=${shape.titlebar} buttons=${shape.buttons} nav=${shape.nav} chrome=${shape.framed}px`);
  console.log(`SHELL_MANUAL_OK headings=${manual.headings} tables=${manual.tables} toc=${manual.toc} path=${manual.path}`);
  window.destroy();
  app.quit();
}

run().catch((error) => {
  console.error(error);
  app.exit(1);
});
