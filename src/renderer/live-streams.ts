/**
 * 运行中的 token 流是「实时」数据：不落库，但也不应该因为切页面就消失。
 *
 * 首页和工作台各自订阅事件时，组件一卸载（切到设置、从工作台回首页）就会丢掉
 * 已经收到的流式输出，回到工作台只剩阶段日志。这里改成一个模块级小仓库：
 * App 常驻订阅事件写进来，两个页面用 useSyncExternalStore 读取。
 */

import type { WorkflowEvent } from "../shared/workflow";
import { streamKey, type LiveStream } from "./components/workbench/types";

const MAX_STREAM_CHARS = 20_000;
/** 最多保留多少条流；一次运行 13 个阶段、每个阶段最多几次尝试，60 条足够回溯 */
const MAX_STREAMS = 60;

const streams = new Map<string, LiveStream>();
let snapshot: LiveStream[] = [];
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = [...streams.values()];
  for (const listener of listeners) listener();
}

/** 写入一条流式增量；同一 run+stage+attempt 会追加到同一条里 */
export function ingestStreamEvent(
  event: Extract<WorkflowEvent, { type: "stage-stream" }>,
): void {
  const key = streamKey(event.runId, event.stage, event.attempt);
  const previous = streams.get(key);
  const next: LiveStream = {
    key,
    runId: event.runId,
    stage: event.stage,
    attempt: event.attempt,
    role: event.role,
    text: `${previous?.text ?? ""}${event.text}`.slice(-MAX_STREAM_CHARS),
    reasoning: `${previous?.reasoning ?? ""}${event.reasoning}`.slice(-MAX_STREAM_CHARS),
    updatedAt: Date.now(),
  };
  // 重新插入，保持最近使用的顺序
  streams.delete(key);
  streams.set(key, next);
  while (streams.size > MAX_STREAMS) {
    const oldest = streams.keys().next().value;
    if (oldest === undefined) break;
    streams.delete(oldest);
  }
  publish();
}

/** 清空实时流：新建运行或切换运行时调用 */
export function clearLiveStreams(): void {
  if (streams.size === 0) return;
  streams.clear();
  publish();
}

export function getLiveStreams(): LiveStream[] {
  return snapshot;
}

export function subscribeLiveStreams(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
