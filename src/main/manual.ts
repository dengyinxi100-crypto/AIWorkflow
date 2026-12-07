import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * 应用内说明书。
 *
 * 说明书文件随外部 app 目录一起分发，主进程按自身位置解析，
 * 因此改说明书只需要替换 app 目录，不需要重新封装驱动壳。
 */

export const MANUAL_FILE_NAME = "使用说明书.md";

/** 读取上限，防止异常大文件把渲染层撑爆 */
const MAX_MANUAL_CHARS = 400_000;

export interface ManualFile {
  path: string;
  markdown: string;
}

/**
 * 应用根目录。
 * 外部 app 目录结构为 `<app>/dist-electron/main`，开发态工程根同样是 `dist-electron/main` 的上两级。
 */
export function appRootFromMainDir(mainDir: string): string {
  return resolve(mainDir, "..", "..");
}

/** 候选位置：app 根目录优先，其次是工程内的 docs 目录 */
export function manualCandidates(appRoot: string): string[] {
  return [join(appRoot, MANUAL_FILE_NAME), join(appRoot, "docs", MANUAL_FILE_NAME)];
}

/** 依次尝试候选位置；都读不到时返回 null，由调用方给出提示 */
export async function readManualFile(appRoot: string): Promise<ManualFile | null> {
  for (const path of manualCandidates(appRoot)) {
    try {
      const raw = await readFile(path, "utf8");
      return {
        path,
        markdown: raw.length > MAX_MANUAL_CHARS ? raw.slice(0, MAX_MANUAL_CHARS) : raw,
      };
    } catch {
      // 换下一个候选位置
    }
  }
  return null;
}
