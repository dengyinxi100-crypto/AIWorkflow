export interface ToolTemplate {
  id: string;
  name: string;
  category: string;
  type: "cli" | "gui" | "api";
  exeNames: string[];
  candidates: string[];
}

// 路径中的 %TOKEN% 由主进程按本机环境展开；候选路径中的 * 表示单层目录通配。
export const TOOL_TEMPLATES: ToolTemplate[] = [
  { id: "python", name: "Python", category: "运行环境", type: "cli", exeNames: ["python.exe", "python3.exe"], candidates: ["%LOCALAPPDATA%\\Programs\\Python\\Python3*\\python.exe"] },
  { id: "node", name: "Node.js / npm", category: "运行环境", type: "cli", exeNames: ["node.exe", "npm.cmd"], candidates: ["%PROGRAMFILES%\\nodejs\\node.exe"] },
  { id: "git", name: "Git", category: "运行环境", type: "cli", exeNames: ["git.exe"], candidates: ["%PROGRAMFILES%\\Git\\cmd\\git.exe"] },
  { id: "pycharm", name: "PyCharm", category: "代码 IDE", type: "gui", exeNames: [], candidates: ["%PROGRAMFILES%\\JetBrains\\PyCharm*\\bin\\pycharm64.exe", "%LOCALAPPDATA%\\Programs\\PyCharm*\\bin\\pycharm64.exe", "%PROGRAMFILES%\\JetBrains\\PyCharm*\\bin\\pycharm.exe"] },
  { id: "idea", name: "IntelliJ IDEA", category: "代码 IDE", type: "gui", exeNames: [], candidates: ["%PROGRAMFILES%\\JetBrains\\IntelliJ IDEA*\\bin\\idea64.exe", "%LOCALAPPDATA%\\Programs\\IntelliJ IDEA*\\bin\\idea64.exe"] },
  { id: "vscode", name: "Visual Studio Code", category: "代码 IDE", type: "gui", exeNames: ["code.cmd"], candidates: ["%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe", "%PROGRAMFILES%\\Microsoft VS Code\\Code.exe"] },
  { id: "visualstudio", name: "Visual Studio", category: "代码 IDE", type: "gui", exeNames: [], candidates: ["%PROGRAMFILES%\\Microsoft Visual Studio\\*\\*\\Common7\\IDE\\devenv.exe"] },
  { id: "keil", name: "Keil MDK", category: "嵌入式", type: "gui", exeNames: [], candidates: ["C:\\Keil_v5\\UV4\\UV4.exe", "%PROGRAMFILES%\\Keil_v5\\UV4\\UV4.exe"] },
  { id: "stm32cubeide", name: "STM32CubeIDE", category: "嵌入式", type: "gui", exeNames: [], candidates: ["%PROGRAMFILES%\\ST\\STM32CubeIDE*\\stm32cubeide.exe"] },
  { id: "esp-idf", name: "ESP-IDF (idf.py)", category: "嵌入式", type: "cli", exeNames: ["idf.py"], candidates: ["%IDF_PATH%\\tools\\idf.py"] },
  { id: "postman", name: "Postman / Newman", category: "网络与测试", type: "api", exeNames: ["newman.cmd"], candidates: ["%LOCALAPPDATA%\\Postman\\Postman.exe", "%PROGRAMFILES%\\Postman\\Postman.exe"] },
  { id: "wireshark", name: "Wireshark / tshark", category: "网络与测试", type: "cli", exeNames: ["tshark.exe"], candidates: ["%PROGRAMFILES%\\Wireshark\\Wireshark.exe", "%PROGRAMFILES%\\Wireshark\\tshark.exe"] },
  { id: "mqtx", name: "MQTTX", category: "网络与测试", type: "gui", exeNames: [], candidates: ["%LOCALAPPDATA%\\Programs\\MQTTX\\MQTTX.exe", "%PROGRAMFILES%\\MQTTX\\MQTTX.exe"] },
  { id: "adb", name: "Android adb", category: "移动端", type: "cli", exeNames: ["adb.exe"], candidates: ["%ANDROID_HOME%\\platform-tools\\adb.exe", "%ANDROID_SDK_ROOT%\\platform-tools\\adb.exe", "%LOCALAPPDATA%\\Android\\Sdk\\platform-tools\\adb.exe"] },
  { id: "gradle", name: "Gradle", category: "移动端", type: "cli", exeNames: ["gradle.bat", "gradle.exe"], candidates: ["%PROGRAMFILES%\\Android\\Android Studio\\gradle\\*\\bin\\gradle.bat"] },
  { id: "hbuilderx", name: "HBuilderX", category: "移动端", type: "gui", exeNames: [], candidates: ["%PROGRAMFILES%\\HBuilderX\\HBuilderX.exe", "%LOCALAPPDATA%\\Programs\\HBuilderX\\HBuilderX.exe"] },
  { id: "axure", name: "Axure RP 11", category: "设计", type: "gui", exeNames: [], candidates: ["%PROGRAMFILES(X86)%\\Axure\\Axure RP 11\\AxureRP11.exe", "%PROGRAMFILES%\\Axure\\Axure RP 11\\AxureRP11.exe", "%LOCALAPPDATA%\\Programs\\Axure\\Axure RP 11\\AxureRP11.exe"] },
  { id: "figma", name: "Figma", category: "设计", type: "gui", exeNames: [], candidates: ["%LOCALAPPDATA%\\Figma\\Figma.exe", "%PROGRAMFILES%\\Figma\\Figma.exe"] },
  { id: "canva", name: "Canva", category: "设计", type: "gui", exeNames: [], candidates: ["%LOCALAPPDATA%\\Programs\\Canva\\Canva.exe"] },
  { id: "virtualbox", name: "VirtualBox", category: "虚拟化", type: "cli", exeNames: ["VBoxManage.exe"], candidates: ["%PROGRAMFILES%\\Oracle\\VirtualBox\\VBoxManage.exe"] },
];
