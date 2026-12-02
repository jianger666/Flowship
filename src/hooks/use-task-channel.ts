"use client";

/**
 * useTaskChannel：task 会话的发送通道（{@link ConversationChannel} 的 task 实现）。
 *
 * task 的「把话交给服务端」是 submitTaskQuestion：统一的 [USER_MESSAGE] 通道、AI 自主二分类（疑问就答 / 要改就改），
 * run 在跑、或前面已经有人排着时 202 入 task 待送达队列（新消息不越过已排队的）；发送幂等键（clientItemId）让「POST 已入队但响应丢了、用户原样再按回车」不会排两遍。
 * 这是跟 chat（sendChatReply + operation ledger）真不同的链路，所以是一个独立的适配器——
 * 但输入框怎么清 / 失败怎么恢复 / 停止怎么兑现这些共享逻辑都在 useConversationComposer / useStopControl，这里一概不碰。
 *
 * 另外两件 task 独有的事也收在这里：
 *  - 乐观占位气泡（HTTP 回来前事件流先出半透明气泡；已知在跑时不放，送达时才由 user_reply 事件出现；
 *    空闲时放了、服务端最终判成排队（202）的，占位随落定撤掉）；
 *  - 跨挂载认领：顶栏「工作台 / 对话」切换会卸载输入条、但 fetch 还在飞，回来后认领那条在飞的发送，
 *    显示 submitting、落定后收尾，不让用户看到「草稿还在、像被取消了」再按一次重复发送。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { toast } from "sonner";

import {
  DANGLING_TASK_PROVIDER_MESSAGE,
  isTaskProviderDangling,
} from "@/lib/agent-provider";
import { findPendingAskEvent } from "@/lib/ask-pending";
import type { ComposerApi } from "@/lib/composer-api";
import type { ConversationChannel } from "@/lib/conversation-channel";
import { getSettings, isSettingsLoaded } from "@/lib/local-store";
import { allocPendingNonce } from "@/lib/optimistic-submit";
import { modelSelectionKey } from "@/lib/task-model";
import { getPendingQuestionSend, submitTaskQuestion } from "@/lib/task-store";
import {
  claimTalkClientItemId,
  settleTalkClientItemId,
} from "@/lib/talk-send-attempt";
import type { ModelSelection, Task } from "@/lib/types";

/** 事件流画的乐观占位（只用来「先让用户看到自己的话」，真气泡随后经 SSE 接替） */
export interface TaskPendingReply {
  id: string;
  text: string;
  displayText: string;
  /** 恒 false：task 是单飞行 POST，失败本就有 toast + 恢复，不画「发送状态未知」那套（那是 chat 的 202 排队语义） */
  uncertain: false;
  /**
   * 恒 inflight（lib/chat-pending-display 的展示分类）：只有「run 没在跑、直发」才会放占位——排队发送（202）不放，
   * 排队态由输入条上方的排队条自己表达。所以 task 的占位和 chat 的 inflight 是同一件事：
   * 正式用户气泡（占位 → 落盘的真气泡无视觉跳变）+ 列表末尾「准备环境…」进度行说明在等什么。
   * 此前 task 缺省这个分类、画成虚线「发送中…」，同一件事两边两种说法。
   */
  mode: "inflight";
  /** 都是本窗口刚提交的：显式标本地（缺省不算，见 stream-pending）→ 提交即到底 */
  local: true;
}

interface PendingRow {
  taskId: string;
  nonce: string;
  text: string;
  displayText: string;
}

export interface UseTaskChannelOptions {
  /** 页面 task 可能还没加载（容器的 hooks 要在早返回之前）；null 时通道拒绝一切发送 */
  task: Task | null;
  /** 把服务端返回的最新 task 并进页面 */
  onTaskUpdate: (next: Task) => void;
  /** 主 run 此刻在不在跑（决定这条是排队还是直发；发送那一刻读最新值） */
  isRunning: boolean;
  /** 此刻要强制的模型（粘住的手动覆盖；跟会话一致 = undefined） */
  getForceModel: () => ModelSelection | undefined;
  /** 输入条的命令式入口（认领在飞发送落定后清输入框用） */
  apiRef: MutableRefObject<ComposerApi | null>;
  /** 提交飞行锁镜像：给 useStopControl.isSubmitting 同步读（state 晚一帧、读不到「刚点发送」的瞬间） */
  submittingRef: MutableRefObject<boolean>;
  /** 每次发送落定后调（兑现 / 作废受理前点过的停止，见 useStopControl.settleAfterSend） */
  onSettled: (accepted: boolean) => Promise<void>;
}

export type TaskChannelCore = Pick<
  ConversationChannel,
  "precheck" | "send" | "submitting"
> & {
  /** 乐观占位气泡（只含当前任务的行） */
  pendingLocalReplies: TaskPendingReply[];
};

const isTerminalRepo = (task: Task): boolean =>
  task.repoStatus === "merged" || task.repoStatus === "abandoned";

export const useTaskChannel = (options: UseTaskChannelOptions): TaskChannelCore => {
  const { task, apiRef, submittingRef } = options;
  const taskId = task?.id ?? "";

  const [submitting, setSubmittingState] = useState(false);
  const setSubmitting = useCallback(
    (next: boolean) => {
      submittingRef.current = next;
      setSubmittingState(next);
    },
    [submittingRef],
  );
  // 选项 / 最新 task 走 ref：send 是稳定回调，读的永远是发送那一刻最新的值
  const taskRef = useRef(task);
  taskRef.current = task;
  const optsRef = useRef(options);
  optsRef.current = options;

  const [pendingRows, setPendingRows] = useState<PendingRow[]>([]);
  const addPending = useCallback((p: PendingRow) => {
    setPendingRows((prev) => {
      // 同 nonce 幂等（跨挂载认领重加不叠行）；顺手清掉别的任务的残留
      const rest = prev.filter((r) => r.taskId !== p.taskId || r.nonce !== p.nonce);
      return [...rest, p];
    });
  }, []);
  const removePending = useCallback((p: { taskId: string; nonce: string }) => {
    setPendingRows((prev) =>
      prev.filter((r) => r.taskId !== p.taskId || r.nonce !== p.nonce),
    );
  }, []);
  // 认领用的加行：同一任务里同一句话已经有一行（本实例自己 send 时放的占位、或上一次认领留下的）就不再叠第二行。
  // 认领每次都分配新 nonce，addPending 的「同 nonce 幂等」管不到它——
  // 本实例自己发的消息还在飞时切走又切回、或开发期 StrictMode 的「装 → 拆 → 再装」，都会让同一句话出现两条「发送中」气泡
  const claimPending = useCallback((p: PendingRow) => {
    setPendingRows((prev) =>
      prev.some((r) => r.taskId === p.taskId && r.text === p.text) ? prev : [...prev, p],
    );
  }, []);

  const precheck = useCallback((): boolean => {
    const t = taskRef.current;
    if (!t) return false;
    if (isTerminalRepo(t)) {
      toast.error("任务已终态，不能再发送");
      return false;
    }
    // 绑定的自定义提供方已被删除：拒发并说明原因，别让 bootArgsForTask 落回 Cursor 凭据把对话送出域
    // （第四轮 Q2-02；与 prepareRunArgs 同口径——配置没加载成功时 customProviders 只是默认空值，不据此判「已删除」）。
    // 输入框内容保持原样，用户在底栏重选提供方后可直接再发
    if (isSettingsLoaded() && isTaskProviderDangling(t, getSettings())) {
      toast.error(DANGLING_TASK_PROVIDER_MESSAGE);
      return false;
    }
    // 跨挂载去重：上一条还在飞时拒掉（submitTaskQuestion 内有同款前置兜底、这里先给轻提示）
    if (getPendingQuestionSend(t.id)) {
      toast.error("上一条消息还在发送中、稍等它发完再发");
      return false;
    }
    return true;
  }, []);

  const send = useCallback<ConversationChannel["send"]>(
    async (msg) => {
      const t = taskRef.current;
      if (!t) return false;
      const { onTaskUpdate, getForceModel, isRunning, onSettled } = optsRef.current;
      const sendTaskId = t.id;
      // 有待答提问时回车是「隐式跳过那张卡」：不排队、照常占位直发。其余情况一律向服务端声明「忙就排队」（requestQueue）——
      // 服务端判得比客户端准：客户端以为空闲、服务端其实刚开跑（SSE 滞后）→ 202 入队，不再 409 让用户重发；
      // 前面已经有人排着（run 刚结束、1 秒一跳的 drain 还没放行队首）→ 排在他们后面，不越过去直送（与 chat 同口径，见 task-question-inject 的公平性判定）。
      const pendingAsk = !!findPendingAskEvent(t.events);
      const requestQueue = !pendingAsk;
      // 运行中发送 = 排队：不做乐观气泡（送达时才由 user_reply 事件出现）。空闲时先画占位；若服务端最终判了排队（202），占位在 finally 里撤掉
      const queueMode = isRunning && !pendingAsk;
      const forceModel = getForceModel();
      // 发送幂等键：服务端待送达队列按它去重。POST 已入队但响应丢了时，用户原样再按回车
      // 要复用同一个 id（否则同一句话排两遍）；改了内容 / 上一条成功后则换新 id（见 talk-send-attempt）。
      const clientItemId = claimTalkClientItemId(sendTaskId, {
        text: msg.text,
        images: msg.images,
        attachments: msg.attachments,
        skills: msg.skillRefs,
        modelKey: modelSelectionKey(forceModel),
      });
      const placeholder = queueMode
        ? null
        : {
            taskId: sendTaskId,
            nonce: allocPendingNonce(),
            text: msg.text,
            displayText: msg.text,
          };
      let accepted = false;
      setSubmitting(true);
      if (placeholder) addPending(placeholder);
      try {
        // V0.13.x 统一消息通道（用户拍板「别这么多分支」）：全部走 question route、AI 自主二分类
        // （疑问就答 / 要改就改）；产出在等审阅时服务端自动附「重新交卷」上下文。
        // skill 指引不拼进 text——独立字段传服务端，气泡只显示用户原文
        const result = await submitTaskQuestion(
          t,
          msg.text,
          msg.images,
          forceModel,
          msg.attachments,
          msg.skillRefs,
          { queueIfBusy: requestQueue, clientItemId },
        );
        // 失败不 settle：保留 id，同一条的重试要复用它；成功（含 202 入队）：下一条换新 id
        settleTalkClientItemId(sendTaskId, clientItemId);
        accepted = true;
        // 入队（202）：不弹成功 toast、也没有新 task 可并——排队条（TalkQueueBanner）自己就是反馈，
        // 并会在「从无到有」时自动弹开（与 chat 的排队一致）
        if (result.queued) return true;
        // send 后落盘失败——不可忽略提示
        if (result.persistWarning) {
          toast.error(`消息已送达但记录保存失败：${result.persistWarning}`);
        }
        onTaskUpdate(result.task);
        // 粘住语义：one-shot 问答不改 actions，模型覆盖留着下条继续用（见 use-talk-model）
        return true;
      } finally {
        if (placeholder) removePending(placeholder);
        // 提交锁与「受理后再停」的登记都是页面当前这个任务的状态（上提到页面后只有一份）：
        // 发送途中切走了任务，这条的落定不能去释放新任务的提交锁、更不能把新任务提交窗口里登记的停止提前兑现——
        // 那会在它的消息被受理前就 stop，正是 decideChatStop 要避开的竞态。（旧输入条按任务重挂，天然隔离）
        if (taskRef.current?.id === sendTaskId) {
          setSubmitting(false);
          // 成功 / 失败 / 202 排队三条路径都经过这里：兑现或作废受理前点过的停止。
          // 有意 await：登记过停止意图时要等 stopTask 往返，期间 send 不 resolve——输入框提交闩不放、补焦晚一拍，
          // 免得用户这时再发一条撞上进行中的 stop（与 chat 的 makeChatSend 同一取舍）；没登记过时立刻返回
          await onSettled(accepted);
        }
      }
    },
    [addPending, removePending, setSubmitting],
  );

  // 跨挂载认领：在飞的发送不随卸载取消（fetch 继续跑、回调闭包留在旧实例）。
  // 回来后重新挂上回调：显示 submitting + 落 onTaskUpdate；草稿里还是原文
  // （用户没写新东西）才清输入框，否则留着用户新敲的字。
  useEffect(() => {
    if (!taskId) return;
    const pending = getPendingQuestionSend(taskId);
    if (!pending) return;
    setSubmitting(true);
    // 在飞的发送占位行一起认回来（新 nonce 行），落定再撤
    const claim = {
      taskId,
      nonce: allocPendingNonce(),
      text: pending.text,
      displayText: pending.text,
    };
    claimPending(claim);
    let alive = true;
    // 服务端受理了没有（含 202 入队）：落定时要告诉停止控制，它据此兑现 / 作废认领期间点过的停止
    let accepted = false;
    void pending.promise
      .then(
        (result) => {
          accepted = true;
          if (!alive) return;
          if (result.queued) {
            // 入队不弹成功 toast：输入条上方的排队条（TalkQueueBanner）自己就是反馈
            apiRef.current?.clearIfDraftEquals(pending.text);
            return;
          }
          if (result.persistWarning) {
            toast.error(`消息已送达但记录保存失败：${result.persistWarning}`);
          }
          optsRef.current.onTaskUpdate(result.task);
          apiRef.current?.clearIfDraftEquals(pending.text);
          // 粘住语义：不重置覆盖。action 链变了 use-talk-model 的 actionSig effect 会自己跟上。
        },
        (err: unknown) => {
          if (!alive) return;
          toast.error(err instanceof Error ? err.message : String(err));
        },
      )
      .finally(async () => {
        removePending(claim);
        if (!alive) return;
        setSubmitting(false);
        // 与 send 的 finally 同款：认领期间 submittingRef 为真，此时点的停止会被登记成「受理后再停」+ 停止键转圈，
        // 这里不结算就没人收（停止键一直转圈到切任务；残留的登记还会让下一条消息一被受理就被停掉）
        await optsRef.current.onSettled(accepted);
      });
    return () => {
      alive = false;
    };
    // 只在挂载 / 切任务时认领一次：在飞 promise 同一班次内引用稳定
  }, [taskId, claimPending, removePending, setSubmitting, apiRef]);

  // 切任务：本地提交态归零（认领 effect 会在新任务有在飞发送时再置位）
  useEffect(() => {
    return () => {
      setSubmitting(false);
    };
  }, [taskId, setSubmitting]);

  const pendingLocalReplies = useMemo<TaskPendingReply[]>(
    () =>
      pendingRows
        .filter((r) => r.taskId === taskId)
        .map((r) => ({
          id: r.nonce,
          text: r.text,
          displayText: r.displayText,
          uncertain: false,
          mode: "inflight",
          local: true,
        })),
    [pendingRows, taskId],
  );

  return { precheck, send, submitting, pendingLocalReplies };
};
