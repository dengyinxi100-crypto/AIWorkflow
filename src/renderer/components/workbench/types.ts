import type { RoleId } from "../../../shared/roles";
import type { StageId } from "../../../shared/workflow";

/** 右栏日志流的一条记录 */
export interface LogEntry {
  id: number;
  runId: string;
  stage: StageId;
  attempt: number;
  role: RoleId | null;
  level: "info" | "action" | "warn";
  message: string;
  at: number;
}

/** 某个阶段某次尝试的实时 token 流 */
export interface LiveStream {
  key: string;
  runId: string;
  stage: StageId;
  attempt: number;
  role: RoleId | null;
  text: string;
  reasoning: string;
  updatedAt: number;
}

export type LogFilter = "all" | "action" | "think" | "output";

export function streamKey(runId: string, stage: StageId, attempt: number): string {
  return `${runId}:${stage}:${attempt}`;
}

export function formatClock(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}
