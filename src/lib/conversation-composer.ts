/**
 * 对话输入条（chat / task 共用的 ConversationDock）的纯判定与文案。
 *
 * 为什么抽出来：此前 chat 的输入岛（住在 EventStream 里）和 task 的「跟 AI 说」条（TaskTalkComposer）
 * 各自推一遍「现在该画成什么样」——运行态 / 停止键 / 占位文案 / 草稿存哪——两份推导各改各的，
 * 于是出现过 chat 提交窗口有停止键、task 没有，chat 占位文案不提排队、task 提……
 * 现在两边都经 {@link deriveComposerView} / {@link composerPlaceholder}，差异只剩下面的「文案表」
 * 与「草稿 scope 表」（有差异的地方一眼能看到、也只此一处）。
 *
 * 纯函数、无 React，行为测试见 tests/conversation-composer.test.ts。
 */

import {
  shouldShowComposerRunning,
  shouldShowComposerStopOnly,
} from "./chat-pending-display";
import type { ConversationKind } from "./conversation-capabilities";
import { getRunningQueuePlaceholder, getSubmitShortcutHint } from "./submit-shortcut";
import type { SubmitShortcut, Task } from "./types";
import type { DraftScope } from "./view-memory";

/**
 * 草稿 / 附件快照的存储 scope。**不要合并成同一个**：用户已有的草稿按这两个 key 存在 sessionStorage 里
 * （reply = chat、talk = task），合并会让升级后已存的草稿读不到。
 */
export const COMPOSER_DRAFT_SCOPE: Readonly<Record<ConversationKind, DraftScope>> = {
  chat: "reply",
  task: "talk",
};

/** 输入条里随会话形态不同的文案（只此一处，其余文案两边共用） */
interface ComposerCopy {
  /** 输入框的可访问名称（N2-06：同屏互不重名） */
  ariaLabel: string;
  /** 空闲时的 placeholder */
  idle: (ctx: { submitHint: string; focusKeyLabel: string }) => string;
}

export const COMPOSER_COPY: Readonly<Record<ConversationKind, ComposerCopy>> = {
  chat: {
    ariaLabel: "发消息",
    idle: ({ submitHint }) => `随便聊、贴图、拖文件、/ 唤起 skill（${submitHint}）`,
  },
  task: {
    ariaLabel: "跟 AI 说",
    idle: ({ focusKeyLabel }) =>
      `想改、想问、贴图、/ 唤起 skill、@ 引用文件（${focusKeyLabel}）`,
  },
};

/** 有待答提问时的 placeholder（两边同一句：指路答题卡，但输入条仍可发、回车 = 隐式跳过那张卡） */
export const AWAITING_ANSWER_PLACEHOLDER = "可先答上方提问，也可在此继续说";

/**
 * 提问已经没人接：run 出错，或当前 action 停摆（error / cancelled）。
 * 此时 placeholder 不再指路答题卡（24h 超时 / 会话死后答题卡变 isStale，引导「用底部输入条唤醒」）。
 * chat 没有 action，等价于只看 runStatus。
 */
export const isConversationHalted = (
  task: Pick<Task, "runStatus" | "actions" | "currentActionId">,
): boolean =>
  task.runStatus === "error" ||
  (task.actions ?? []).some(
    (a) =>
      a.id === task.currentActionId &&
      (a.status === "error" || a.status === "cancelled"),
  );

export interface ComposerViewInput {
  /** 属主主 run 在跑（live.mainRunActive；不含旁路群答疑） */
  isRunning: boolean;
  /** 本地提交飞行中（HTTP 还没返回） */
  submitting: boolean;
  /** 有没有待答提问（有 = 回车隐式跳过那张卡，输入条保持常态、不画运行态） */
  awaitingAsk: boolean;
  /** 此刻还在后台跑的子代理个数 */
  backgroundSubagentCount: number;
  /**
   * 「答完保持连接」正挂着等用户说话（客户端用 isKeepAliveWaitPending(events) 算）。
   * 这时 runStatus 也是 running，但本轮没在干活：发出去的消息会被直接交给那个等待（同一轮、同一会话），
   * 不是排队。所以输入条不能画成「运行中」：发送键说「发送」而不是「排队发送」，但保留停止键。
   */
  keepAliveIdle?: boolean;
}

export interface ComposerView {
  /** 右侧动作组按「运行态」画（转圈 + 停止键 + 排队发送）：run 在跑、或回车后提交还在飞 */
  running: boolean;
  /** 只多一个停止键（后台子代理还在跑、主 AI 空闲） */
  stopOnly: boolean;
  /** 停止键 tooltip：有后台子代理时点名「含 N 个」；没有 = undefined（沿用 composer 默认文案） */
  stopLabel: string | undefined;
  /** 运行中仍可排队发送：有待答提问时回车是「顶掉提问」、不排队 */
  allowQueueWhileRunning: boolean;
  /**
   * AI 在忙、或本地提交飞行中：会话级配置（换提供方 / 模型）此刻不该动。
   * 跟 running 的区别：有待答提问时 AI 虽挂着 run、其实在等人，不算忙；但提交飞行中永远算忙。
   */
  busy: boolean;
  /**
   * 本地提交飞行中（HTTP 还没返回）。单独暴露是为了「运行态下按条件放开一部分配置」的调用方：
   * 例如保活挂着时允许换模型（靠下一条消息懒重启生效），但**提交飞行中**换模型仍没意义、要继续禁。
   */
  submitting: boolean;
}

/**
 * 输入条这一刻的运行态外观（chat / task 同一份判定）。
 * 之前 task 的 running 只看 run、不含提交窗口（HTTP 在飞但服务端还没受理）——
 * 那段 1.3–6.7s 里 task 输入条只有一个转圈的发送键、停不了，而 chat 早就覆盖了（见 chat-pending-display）。
 */
export const deriveComposerView = (i: ComposerViewInput): ComposerView => {
  // 保活挂着：主 AI 空着、没有任何一活在跑，发出去的消息直接续进同一轮。
  // 按「运行中」画就会把发送键写成「排队发送」（其实不排队）、还得叠一个「AI 在跑」的转圈（其实没跑）。
  // 但停止键要留着（用户可能就是想把这一轮结束掉）。
  const keepAliveIdle = i.keepAliveIdle === true && !i.awaitingAsk;
  const running = keepAliveIdle
    ? false
    : shouldShowComposerRunning({
        isRunning: i.isRunning,
        submitting: i.submitting,
        awaitingAsk: i.awaitingAsk,
      });
  const stopOnly = keepAliveIdle
    ? true
    : shouldShowComposerStopOnly({
        isRunning: i.isRunning,
        submitting: i.submitting,
        awaitingAsk: i.awaitingAsk,
        backgroundSubagentCount: i.backgroundSubagentCount,
      });
  return {
    running,
    stopOnly,
    // 停止 = 关整个会话、会连带取消后台子代理——别让用户以为只停主 AI
    stopLabel:
      i.backgroundSubagentCount > 0
        ? `停止（含 ${i.backgroundSubagentCount} 个后台子代理）`
        : undefined,
    allowQueueWhileRunning: !i.awaitingAsk && !keepAliveIdle,
    busy: i.submitting || (i.isRunning && !i.awaitingAsk && !keepAliveIdle),
    submitting: i.submitting,
  };
};

export interface ComposerPlaceholderInput {
  kind: ConversationKind;
  /** 有待答提问且没停摆（见 isConversationHalted）：指路答题卡 */
  awaitingAnswer: boolean;
  /** 主 run 真在跑（不含「提交飞行中」的窗口：那时输入框刚被清空，仍说空闲文案） */
  runActive: boolean;
  submitShortcut: SubmitShortcut;
  /** 聚焦输入条的快捷键文案（如 ⌘J；SSR / 首帧平台未知时由调用方给个稳定值） */
  focusKeyLabel: string;
  /** 「答完保持连接」挂着等用户说话：提示「直接说就行、会话没断」，而不是「排队发送」 */
  keepAliveIdle?: boolean;
}

/**
 * 「答完保持连接」挂着时的 placeholder。
 * 说两件事就够：会话没断（不然用户以为得等）、直接发就行（而不是排队）。
 */
export const KEEP_ALIVE_PLACEHOLDER =
  "会话保持中，直接发消息就接着聊（不会断开）";

/**
 * 输入框 placeholder。优先级：待答提问 > 运行中（提示排队键位，跟个人提交快捷键走）> 空闲（按会话形态）。
 * 运行中的排队提示原先只有 task 有——chat 同样能排队，没理由不告诉用户（现在两边一致）。
 */
export const composerPlaceholder = (i: ComposerPlaceholderInput): string => {
  if (i.awaitingAnswer) return AWAITING_ANSWER_PLACEHOLDER;
  if (i.keepAliveIdle) return KEEP_ALIVE_PLACEHOLDER;
  if (i.runActive) return getRunningQueuePlaceholder(i.submitShortcut);
  return COMPOSER_COPY[i.kind].idle({
    submitHint: getSubmitShortcutHint(i.submitShortcut),
    focusKeyLabel: i.focusKeyLabel,
  });
};
