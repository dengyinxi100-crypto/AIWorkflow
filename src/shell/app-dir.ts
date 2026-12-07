import { join } from "node:path";

/**
 * 驱动壳自身版本，与外部 app 版本相互独立：
 * 只换 app 目录时驱动版本不变，改驱动壳才需要重新封装 exe。
 */
export const SHELL_VERSION = "1.0.0";

/** 外部应用目录必须具备的入口文件，缺一不可 */
export const APP_REQUIRED_FILES = [
  join("dist-electron", "main", "main.js"),
  join("dist-electron", "preload", "preload.js"),
  join("dist", "index.html"),
] as const;

/** 开发态由 Vite 提供前端，此时不要求 dist/index.html */
export const APP_REQUIRED_FILES_DEV = APP_REQUIRED_FILES.filter(
  (file) => file !== join("dist", "index.html"),
);

export interface AppDirCandidate {
  dir: string;
  /** 命中来源，便于排障时告诉用户实际用的是哪一个 */
  source: "env" | "portable" | "resources" | "development";
}

export interface AppDirLookup {
  /** AIWORKFLOW_APP_DIR，可显式指定外部应用目录 */
  envDir?: string | undefined;
  /** 便携版 exe 原始所在目录（electron-builder 会注入 PORTABLE_EXECUTABLE_DIR） */
  portableDir?: string | undefined;
  /** 可执行文件所在目录（解包安装时 exe 旁边） */
  execDir: string;
  /** Electron resources 目录 */
  resourcesPath: string;
  /** 未打包时的工程根目录 */
  developmentRoot: string;
}

/** 按优先级列出候选目录：显式指定 > 便携版旁边 > exe 旁边 > resources > 开发态工程根 */
export function appDirCandidates(lookup: AppDirLookup): AppDirCandidate[] {
  const candidates: AppDirCandidate[] = [];
  const push = (dir: string | undefined, source: AppDirCandidate["source"]): void => {
    const value = dir?.trim();
    if (value && !candidates.some((item) => item.dir === value)) candidates.push({ dir: value, source });
  };
  push(lookup.envDir, "env");
  // 便携版运行时 process.execPath 指向临时解压目录，必须用原始 exe 目录
  push(lookup.portableDir ? join(lookup.portableDir, "app") : undefined, "portable");
  push(join(lookup.execDir, "app"), "portable");
  push(join(lookup.resourcesPath, "app"), "resources");
  push(lookup.developmentRoot, "development");
  return candidates;
}

/** 目录是否包含全部必需入口 */
export function isCompleteAppDir(
  dir: string,
  exists: (path: string) => boolean,
  required: readonly string[] = APP_REQUIRED_FILES,
): boolean {
  return required.every((file) => exists(join(dir, file)));
}

/** 目录缺少哪些入口，用于错误提示 */
export function missingAppFiles(
  dir: string,
  exists: (path: string) => boolean,
  required: readonly string[] = APP_REQUIRED_FILES,
): string[] {
  return required.filter((file) => !exists(join(dir, file)));
}

/** 返回第一个完整可用的应用目录；都不完整时返回 null */
export function resolveAppDir(
  candidates: AppDirCandidate[],
  exists: (path: string) => boolean,
  required: readonly string[] = APP_REQUIRED_FILES,
): AppDirCandidate | null {
  for (const candidate of candidates) {
    if (isCompleteAppDir(candidate.dir, exists, required)) return candidate;
  }
  return null;
}

export interface AppManifest {
  name: string | null;
  version: string | null;
}

/** 读取外部应用目录的 app.json；缺失或格式不对时返回空信息而不是抛错 */
export function readAppManifest(
  dir: string,
  readFile: (path: string) => string | null,
): AppManifest {
  const raw = readFile(join(dir, "app.json"));
  if (!raw) return { name: null, version: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { name: null, version: null };
    const record = parsed as Record<string, unknown>;
    return {
      name: typeof record.name === "string" ? record.name : null,
      version: typeof record.version === "string" ? record.version : null,
    };
  } catch {
    return { name: null, version: null };
  }
}
