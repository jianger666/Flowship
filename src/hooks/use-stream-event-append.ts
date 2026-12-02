"use client";

/**
 * useStreamEventAppend：SSE 落盘事件 → 本地 `task.events` 的追加。chat / task 两种会话形态共用这**一份**。
 *
 * 为什么抽出来（第三十六轮 review P2-5）：这段逻辑原先内联在任务页里（task 路径的 SSE `onEvent` 与传给 ChatView 的
 * `onEventAppend` 共用一个 `useCallback`），任务页是个 3000 行的组件、没法单测——而它守着几条一旦写偏就是「列表错乱」的规则：
 *  - 按 id 去重追加（SSE 重连回放会重发已有事件）；
 *  - 回放（`meta.replay`）里比本地窗口首条还早的事件丢弃，不接到末尾乱序（评审 N5）；
 *  - 回退标记事件先截断本地被删的后半段；本地窗口对不齐（只加载了尾部分页等）时**不猜**、
 *    完整重新拉取并整体替换本地（此时 appendTaskEvent 不追加该事件；拉回的快照自带它）；
 *  - ephemeral 直播帧（shell 输出增量）不进持久 rows。
 * 抽成 hook 之后，规则本身（appendTaskEvent / rewindNeedsResync）在 tests/task-store-*.test.ts 覆盖，
 * 「这个回调怎么把它们接起来」在 tests/use-stream-event-append.test.ts 覆盖。
 */

import { useCallback, type Dispatch, type SetStateAction } from "react";

import {
  appendTaskEvent,
  rewindNeedsResync,
  type TaskEventMeta,
} from "@/lib/task-store";
import { isEphemeralToolOutputDelta } from "@/lib/tool-display";
import type { Task, TaskEvent } from "@/lib/types";

export interface UseStreamEventAppendOptions {
  /**
   * 当前 task 的最新快照。用 ref 而不是 state：回调身份要稳定（它被当成 SSE sink / 传给 ChatView，
   * 随每条事件重建会让订阅层反复重绑），读它只是为了「这条回退标记本地对不对得齐」的判断。
   */
  taskRef: { readonly current: Task | null };
  setTask: Dispatch<SetStateAction<Task | null>>;
  /** 完整重新拉取事件并整体替换本地（本地窗口对不齐回退标记时用） */
  resyncEvents: () => void | Promise<void>;
}

export const useStreamEventAppend = ({
  taskRef,
  setTask,
  resyncEvents,
}: UseStreamEventAppendOptions): ((ev: TaskEvent, meta?: TaskEventMeta) => void) =>
  useCallback(
    (ev: TaskEvent, meta?: TaskEventMeta) => {
      // 双保险：共享层已滤 ephemeral 直播帧，这里再挡一次防漏进持久 rows
      if (isEphemeralToolOutputDelta(ev)) return;
      const cur = taskRef.current;
      if (cur && rewindNeedsResync(cur, ev)) void resyncEvents();
      setTask((prev) =>
        prev ? appendTaskEvent(prev, ev, { replay: meta?.replay === true }) : prev,
      );
    },
    [taskRef, setTask, resyncEvents],
  );
