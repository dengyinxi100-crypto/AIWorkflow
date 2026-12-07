const { spawn } = require("node:child_process");
const electronPath = require("electron");

const env = { ...process.env };
// 某些 AI 编程工具会继承此变量；桌面应用启动前必须真正移除，而不能设为空字符串。
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, process.argv.slice(2), {
  stdio: "inherit",
  windowsHide: false,
  env,
});

child.on("error", (error) => {
  console.error(`Electron 启动失败：${error.message}`);
  process.exitCode = 1;
});

child.on("close", (code, signal) => {
  if (signal) {
    console.error(`Electron 被信号 ${signal} 终止`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = code ?? 1;
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
