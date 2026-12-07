const { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

/**
 * 组装「外部应用目录」（默认 release/app）。
 * 驱动壳只负责加载它，因此后续主进程或前端更新只需重新执行本脚本，
 * 不需要重新封装 exe。
 */

const root = resolve(__dirname, "..");
const outputRoot = resolve(root, process.argv[2] ?? "release");
const appDir = join(outputRoot, "app");

const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const dependencies = Object.keys(packageJson.dependencies ?? {});

/** 只搬运运行时真正需要的产物，源码与开发依赖不进应用目录 */
const entries = [
  { from: "dist", to: "dist" },
  { from: "dist-electron/main", to: "dist-electron/main" },
  { from: "dist-electron/preload", to: "dist-electron/preload" },
  { from: "dist-electron/shared", to: "dist-electron/shared" },
];

for (const entry of entries) {
  const source = join(root, entry.from);
  if (!existsSync(source)) {
    console.error(`缺少构建产物：${entry.from}，请先执行 npm run build`);
    process.exit(1);
  }
}

rmSync(appDir, { recursive: true, force: true });
mkdirSync(appDir, { recursive: true });

for (const entry of entries) {
  cpSync(join(root, entry.from), join(appDir, entry.to), { recursive: true });
}

for (const name of dependencies) {
  const source = join(root, "node_modules", name);
  if (!existsSync(source)) {
    console.error(`缺少运行时依赖：node_modules/${name}，请先执行 npm install`);
    process.exit(1);
  }
  cpSync(source, join(appDir, "node_modules", name), { recursive: true });
}

writeFileSync(
  join(appDir, "app.json"),
  `${JSON.stringify(
    {
      name: packageJson.build?.productName ?? packageJson.name,
      version: packageJson.version,
      description: packageJson.description,
      dependencies,
    },
    null,
    2,
  )}\n`,
  "utf8",
);

/**
 * 复制单个文件。
 * 不用 cpSync：当前 Node 构建在 cpSync 覆盖已存在文件时会段错误（exit 139），
 * 读写方式在覆盖场景下稳定。
 */
function copyFile(source, target) {
  writeFileSync(target, readFileSync(source));
}

/** 说明书随应用目录分发：改说明书只需替换 app，不需要重新封装 exe */
const manualSource = join(root, "docs", "使用说明书.md");
const hasManual = existsSync(manualSource);
if (hasManual) {
  copyFile(manualSource, join(appDir, "使用说明书.md"));
} else {
  console.warn("未找到 docs/使用说明书.md，应用内说明书页面将显示缺失提示");
}

/** 图标随应用目录分发：主进程用它设置窗口/任务栏图标 */
const iconSource = join(root, "build", "icon.png");
if (existsSync(iconSource)) {
  mkdirSync(join(appDir, "assets"), { recursive: true });
  copyFile(iconSource, join(appDir, "assets", "icon.png"));
} else {
  console.warn("未找到 build/icon.png，窗口将回退到 exe 内嵌图标");
}

/** Windows 窗口图标优先用 ICO，保留 16~256 多尺寸帧 */
const iconIcoSource = join(root, "build", "icon.ico");
if (existsSync(iconIcoSource)) {
  mkdirSync(join(appDir, "assets"), { recursive: true });
  copyFile(iconIcoSource, join(appDir, "assets", "icon.ico"));
} else {
  console.warn("未找到 build/icon.ico，窗口图标将回退到 PNG");
}

/** 桌面快捷方式引用的 ico：与 build/icon.ico 同源，随发布根目录一起刷新 */
const shortcutIconSource = join(root, "build", "icon.ico");
if (existsSync(shortcutIconSource)) {
  copyFile(shortcutIconSource, join(outputRoot, "AIWorkflow.ico"));
  copyFile(shortcutIconSource, join(outputRoot, "AIWorkflow-logo.ico"));
} else {
  console.warn("未找到 build/icon.ico，桌面快捷方式图标可能不会更新");
}

/** 发布根目录也放一份，方便用户不启动程序就能阅读 */
const releaseManual = join(outputRoot, "使用说明书.md");
if (hasManual) {
  copyFile(manualSource, releaseManual);
}

console.log(`应用目录已生成：${appDir}`);
console.log(`  入口：dist-electron/main/main.js`);
console.log(`  前端：dist/index.html`);
console.log(`  运行时依赖：${dependencies.join(", ") || "无"}`);
if (hasManual) {
  console.log(`  说明书：${join(appDir, "使用说明书.md")}`);
  console.log(`  发布根说明书：${releaseManual}`);
}
console.log(`  图标：${join(appDir, "assets", "icon.png")}`);
console.log(`  快捷方式图标：${join(outputRoot, "AIWorkflow-logo.ico")}`);
