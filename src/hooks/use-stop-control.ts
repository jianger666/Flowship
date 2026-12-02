"use client";

/**
 * useStopControl：停止键的控制层（chat / task 共用）。
 *
 * 停止键有一个容易踩的时序坑（原先只有 chat 处理了，task 干脆没在这段时间显示停止键）：
 * 回车 → 服务端把消息交给 SDK 受理，中间有 1.3–6.7s 的窗口（热路径要先打发送前快照、冷路径还要 resume）。
 * 这段时间气泡已是正式消息、输入框也画成了运行态——用户自然会点停止。但此刻服务端还没受理：
 * 直接 stop 会撞「stop 把会话关了 → 随后 send 发现无会话、起新会话重新领 lease」的竞态——
 * 用户点了停止，AI 却被重新拉起来、消息还被重放（详见 lib/chat-pending-display 的 decideChatStop）。
 *
 * 所以停止键分两条路（判据与结算都是 chat-pending-display 里的纯函数，这里只做 React 接线）：
 *  - 现在就停：run 已在跑 / 根本没有提交在飞；
 *  - 受理前点的：只登记意图、停止键立刻转圈（「停止中」），等这次提交落地（任何发送入口落定后调 settleAfterSend）再兑现——
 *    消息被接住就停；没发出去（被拒 / 状态不明）或任务已没了就只收掉转圈、不落一条多余的「用户停止了对话」。
 *
 * 各会话形态自己的差异只有两个注入点：
 *  - stopCore：真正去停（chat：stopTask + 清实时态 + 对账 ledger；task：stopTask + 吸收快照）；
 *  - confirmStop：点停止前的确认（task 的「停止当前 action？排着的消息会被清掉」；chat 没有）。
 * 确认只在「有 run 可停」时问：提交窗口里 run 还没起来，没有什么可确认的。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { decideChatStop, settleStopIntent } from "@/lib/chat-pending-display";

export interface UseStopControlOptions {
  /** 切任务时重置（登记的「受理后再停」不能带到新任务，否则新任务的第一条消息一落地就被停掉） */
  taskId: string;
  /**
   * 真正去停。返回是否成功（失败由实现自己 toast）。
   * 不用管「停止中」状态——由本 hook 包在外面；也不要在这里弹确认（见 confirmStop）。
   */
  stopCore: () => Promise<boolean>;
  /** 点停止键、真有 run 可停时的确认；返回 false = 用户取消。缺省 = 不确认（chat） */
  confirmStop?: () => Promise<boolean>;
  /** 提交是否还在飞——读 ref，要与提交锁同步更新、不能读到上一帧 */
  isSubmitting: () => boolean;
  /** run 进行中 latch——读 ref（服务端已受理的信号） */
  isRunActive: () => boolean;
  /** 任务还在（没被删 / 没被切走）；缺省恒真 */
  isAlive?: () => boolean;
}

export interface StopControl {
  /** 停止请求飞行中（含「受理前登记、等落地再停」的等待期）：停止键转圈 + 禁用 */
  stopping: boolean;
  /** 停止键 */
  handleStop: () => Promise<void>;
  /** 立刻停（不确认、不延迟）：「编辑回退」这类先停再做别的内部流程用 */
  stopNow: () => Promise<boolean>;
  /** 每次发送落定后（任何发送入口：输入框 / 重发 / 重试）调一次：兑现或作废「受理前点过的停止」 */
  settleAfterSend: (accepted: boolean) => Promise<void>;
}

export const useStopControl = (options: UseStopControlOptions): StopControl => {
  const [stopping, setStopping] = useState(false);
  // 受理前点过停止：登记在这里、提交一落地再兑现（读 ref 不读 state，回调保持稳定）
  const stopAfterSubmitRef = useRef(false);
  // 选项走 ref：回调稳定，调用方每次 render 传新闭包也不会让下游依赖抖动
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const taskId = options.taskId;
  useEffect(() => {
    stopAfterSubmitRef.current = false;
    setStopping(false);
  }, [taskId]);

  const stopNow = useCallback(async (): Promise<boolean> => {
    setStopping(true);
    try {
      return await optionsRef.current.stopCore();
    } finally {
      setStopping(false);
    }
  }, []);

  const handleStop = useCallback(async (): Promise<void> => {
    // 已经登记过、在等提交落地：再点无意义（按钮此时本来就禁用，这里兜同帧连点）
    if (stopAfterSubmitRef.current) return;
    const decide = () =>
      decideChatStop({
        submitting: optionsRef.current.isSubmitting(),
        runActive: optionsRef.current.isRunActive(),
      });
    /** 提交在飞且服务端未受理：登记意图、等落地再停；返回是否已登记 */
    const deferIfSubmitting = (): boolean => {
      if (decide() !== "after_submit") return false;
      stopAfterSubmitRef.current = true;
      setStopping(true);
      return true;
    };
    // 先判再确认：提交窗口里 run 还没起来，没有「当前 action」可确认
    if (deferIfSubmitting()) return;
    const confirmStop = optionsRef.current.confirmStop;
    if (confirmStop && !(await confirmStop())) return;
    // 确认框开着的这段时间状态可能变了（有人发了新消息、提交刚落地）：重判一次
    if (deferIfSubmitting()) return;
    await stopNow();
  }, [stopNow]);

  const settleAfterSend = useCallback(
    async (accepted: boolean): Promise<void> => {
      const settlement = settleStopIntent({
        pending: stopAfterSubmitRef.current,
        accepted,
        alive: optionsRef.current.isAlive?.() ?? true,
      });
      if (settlement === "none") return;
      stopAfterSubmitRef.current = false;
      if (settlement === "stop") await stopNow();
      else setStopping(false);
    },
    [stopNow],
  );

  return { stopping, handleStop, stopNow, settleAfterSend };
};
