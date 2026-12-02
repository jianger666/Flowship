"use client";

/**
 * useReplyActions：事件流行内「回复类」动作（重发 / 重新生成 / 错误卡重试 / 引用追问 / 放回输入框 / 原地编辑）。
 * chat 与 task 两个容器同一份实现。
 *
 * 此前这些住在 EventStream 里（只有 chat 的输入岛在那儿、`isChat &&` 一刀切），task 页要么没有（重发 / 重新生成 / 引用 /
 * 放回输入框）、要么另写一份（错误卡重试：page.tsx 里一份缩水的内联实现，没有幂等键、没有排队、没有停止结算）。
 * 现在动作的「实现」收在这里、「发送」一律经 {@link ConversationChannel}、「碰输入框」一律经 {@link ComposerApi}：
 * 事件流只决定哪一行挂哪个动作，两种会话形态不可能再各写各的。
 *
 * 唯一的形态差异是原地编辑（要先回退对话，登记表 `rewind` 能力：服务端 rewind 路由当前只接 chat）：
 * 会话形态没有这项能力、或容器没给 `editRewind`，就没有 `editInPlace`，
 * 事件流退回「只能编辑最后一条、编辑后追加」的旧语义。
 */

import { useCallback, useMemo, useRef, type MutableRefObject } from "react";
import { toast } from "sonner";

import {
  buildResendPayload,
  findLastUserReply,
  type ResendPayload,
} from "@/components/tasks/event-stream/resend-payload";
import type { ReplyActions } from "@/components/tasks/event-stream/stream-actions";
import { isScheduleUserReply } from "@/lib/chat-stream-display";
import type { ComposerApi } from "@/lib/composer-api";
import {
  capabilitiesOf,
  type ConversationKind,
} from "@/lib/conversation-capabilities";
import type { ConversationChannel } from "@/lib/conversation-channel";
import type { ImagePayload } from "@/lib/task-store";
import type { TaskEvent } from "@/lib/types";

export type EditRewindResult = "ok" | "cancelled" | "failed";

export interface UseReplyActionsOptions {
  /** 会话形态：能力登记表（`rewind`）据此决定有没有原地编辑——必填，不给默认值（不让「忘了传」悄悄走成 task） */
  kind: ConversationKind;
  taskId: string;
  /** 事件窗口（错误卡重试没传 source 时退回「最后一条用户消息」；读最新值、不进依赖） */
  events: readonly TaskEvent[];
  /** 容器说「输入条在、可以发」（task 终态隐藏输入条时为 false）；再叠加通道没在提交 */
  available: boolean;
  channel: ConversationChannel;
  /** 输入条挂载时填的命令式入口（见 hooks/use-conversation-composer） */
  apiRef: MutableRefObject<ComposerApi | null>;
  /**
   * 原地编辑的「回退」那一半：确认 → 停当前回复 → 回退到这条消息之前。
   * 返回 ok 后本 hook 把编辑后的内容作为新消息发出——被编辑的消息及之后的对话就这样被替换。
   * cancelled = 用户在确认框取消、failed = 容器已弹错误提示，两者都保持编辑态。
   * 不传 = 没有原地编辑；传了但登记表里该形态没有 `rewind` 能力，同样没有（容器误传也不越权）。
   */
  editRewind?: (ev: TaskEvent) => Promise<EditRewindResult>;
}

export interface UseReplyActionsReturn extends ReplyActions {
  /** 输入条在不在（放回输入框这类「不看通道忙闲、只要有输入框」的动作据此决定要不要提供） */
  available: boolean;
  /** 错误卡「重试」：source = 错误卡判定出的触发消息；不传退回最后一条用户消息 */
  retry: (source?: TaskEvent) => Promise<void>;
  /** 放回输入框（「未送达」卡）：前置到现有草稿前、聚焦 */
  restoreToInput: (text: string) => void;
}

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export const useReplyActions = (
  options: UseReplyActionsOptions,
): UseReplyActionsReturn => {
  const { taskId, available, channel, apiRef } = options;
  // 一律读 ref 里的最新值：这些动作常在 await 之后才发（回读图 / 回退要几秒），闭包里的 channel / events 早已陈旧
  const channelRef = useRef(channel);
  channelRef.current = channel;
  const eventsRef = useRef(options.events);
  eventsRef.current = options.events;
  const editRewindRef = useRef(options.editRewind);
  editRewindRef.current = options.editRewind;
  const hasEditRewind =
    capabilitiesOf(options.kind).rewind && !!options.editRewind;
  // 单飞锁：重发 / 重新生成 / 编辑 / 重试同一时刻只允许一个在飞（回读图、回退都是异步的，连点会发两条）
  const lockRef = useRef(false);

  const sendPayload = useCallback(async (p: ResendPayload): Promise<boolean> => {
    const ch = channelRef.current;
    // 与输入条提交同一道守门（配置不满足 / 任务终态 / 上一条还在发……）：拒绝时通道自己已 toast
    if (ch.precheck && !ch.precheck()) return false;
    return ch.send({
      text: p.text,
      images: p.images,
      attachments: p.attachments,
      skillRefs: p.skillRefs,
    });
  }, []);

  /** 发出去；通道 reject 的一律转成 toast + false（行内动作的调用方只认「发没发出去」） */
  const sendOrToast = useCallback(
    async (p: ResendPayload): Promise<boolean> => {
      try {
        return await sendPayload(p);
      } catch (err) {
        toast.error(errorText(err));
        return false;
      }
    },
    [sendPayload],
  );

  const resend = useCallback(
    async (
      text: string,
      sourceEv?: TaskEvent,
      imagesOverride?: ImagePayload[],
    ): Promise<boolean> => {
      if (lockRef.current) return false;
      lockRef.current = true;
      try {
        const payload = await buildResendPayload(
          taskId,
          { text, meta: sourceEv?.meta },
          imagesOverride !== undefined ? { images: imagesOverride } : undefined,
        );
        if (payload.imagesPartial) toast.warning("部分附图未能重发");
        return await sendOrToast(payload);
      } finally {
        lockRef.current = false;
      }
    },
    [taskId, sendOrToast],
  );

  const regenerate = useCallback(
    async (source: TaskEvent): Promise<void> => {
      // 定时到点发的不是用户说的话：原样再发 = 把系统样板 / AI 自己写的备忘当成用户的话发出去
      if (isScheduleUserReply(source)) return;
      await resend(source.text, source);
    },
    [resend],
  );

  const retry = useCallback(
    async (source?: TaskEvent): Promise<void> => {
      const last = source ?? findLastUserReply(eventsRef.current);
      if (!last) return;
      if (lockRef.current) return;
      lockRef.current = true;
      try {
        const payload = await buildResendPayload(taskId, last);
        if (payload.imagesPartial) toast.warning("部分附图未能重发");
        await sendOrToast(payload);
      } finally {
        lockRef.current = false;
      }
    },
    [taskId, sendOrToast],
  );

  const quote = useCallback(
    (text: string) => apiRef.current?.quote(text),
    [apiRef],
  );
  const restoreToInput = useCallback(
    (text: string) => apiRef.current?.restore(text),
    [apiRef],
  );

  const editInPlace = useMemo(() => {
    if (!hasEditRewind) return undefined;
    return async (
      text: string,
      sourceEv?: TaskEvent,
      images?: ImagePayload[],
    ): Promise<boolean> => {
      const rewind = editRewindRef.current;
      if (!sourceEv || !rewind || lockRef.current) return false;
      lockRef.current = true;
      try {
        // 先回读图 / 附件再回退：回退会删事件，图要在删之前取
        const payload = await buildResendPayload(
          taskId,
          { text, meta: sourceEv.meta },
          images !== undefined ? { images } : undefined,
        );
        if (payload.imagesPartial) toast.warning("部分附图未能带上");
        const rewound = await rewind(sourceEv);
        if (rewound !== "ok") return false;
        // 回退把 task 快照换掉了：让出一拍给 React 渲染出去，channelRef 才是新的那一份
        //（只影响「排队中 / 发送中」这类展示判断，不影响消息本身是否送达；用定时器不用 rAF——窗口在后台时 rAF 不触发）
        await new Promise<void>((r) => setTimeout(r, 50));
        const sent = await sendOrToast(payload);
        if (!sent) {
          // 回退成功但新消息没发出去：旧消息已经删了，把用户打的字和图放回输入框、别让它丢
          apiRef.current?.restoreEdit(text, payload.images ?? []);
          toast.warning(
            "已回到这条消息之前，但新消息没发出去；内容已放回输入框，可修改后重发",
          );
        }
        return true;
      } finally {
        lockRef.current = false;
      }
    };
  }, [hasEditRewind, taskId, sendOrToast, apiRef]);

  const enabled = available && !channel.submitting;

  return useMemo(
    () => ({
      available,
      enabled,
      resend,
      regenerate,
      retry,
      quote,
      restoreToInput,
      editInPlace,
    }),
    [available, enabled, resend, regenerate, retry, quote, restoreToInput, editInPlace],
  );
};
