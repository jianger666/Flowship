/**
 * 会话通道：共享的对话输入层（ConversationDock / 行内「回复类」动作）与各会话形态自己的发送实现之间的唯一接口。
 *
 * 为什么存在：「把用户这句话交给服务端」在 chat 和 task 是两条真·不同的链路——
 *   - chat：sendChatReply + operation ledger（登记占位 → POST → 终态仲裁 / 重连对账），独立的内存队列；
 *   - task：submitTaskQuestion（统一 [USER_MESSAGE] 通道，AI 自主二分类）+ talk 待送达队列 + 发送幂等键。
 * 这是**本质差异**，不该抹平。但输入框怎么清、失败怎么恢复、同帧连按 Enter 怎么防、
 * 提交窗口里点停止怎么办、行内「重发 / 重新生成 / 引用」怎么发——这些跟通道无关，
 * 以前各写一遍就漂（chat 有的 task 没有）。现在共享层只认这个接口，两条链路各实现一份适配器：
 *   - chat：ChatView 里的 `channel`（包住 submitUserReply / handleStop）；
 *   - task：`useTaskChannel`（hooks/use-task-channel）。
 */

import type { RichInputPayload } from "./rich-input-payload";

/** 用户要发的一条消息（= 输入条的快照；重发 / 重新生成时由历史 user_reply 回读复建） */
export type OutgoingMessage = RichInputPayload;

export interface ConversationChannel {
  /**
   * 发送前的同步守门：返回 false = 拒绝（通道自己已 toast 说明原因），共享层**不清输入框、不发**。
   * 用于「配置不满足」这类一眼可知的拒绝（自定义提供方已删除 / 上一条还在发）——
   * 拒绝后用户的字原样留着，不会出现「清空 → 又恢复」的闪动。缺省 = 放行。
   */
  precheck?: () => boolean;
  /**
   * 发一条。共享层已经做完：快照 → 秒清输入框 → 同步闩防双发；本函数只管「交给服务端」。
   * - resolve true：服务端受理（含 202 入队）；
   * - resolve false：没发出去——共享层把快照与「发送期间新敲的」合并放回输入框；
   * - reject：同 false，且共享层补一条 toast（通道自己能说清原因的应在内部 toast、返回 false）。
   * 排队与否（run 是否已在跑）由通道自己在发送那一刻判定。
   */
  send: (msg: OutgoingMessage) => Promise<boolean>;
  /** 通道侧的提交飞行态（发送键转圈 / 提交窗口里输入条按运行态画）；task 含跨挂载认领的在飞发送 */
  submitting: boolean;
  /** 停止键（含「提交窗口里点停止」的延迟兑现与 task 的确认框，见 hooks/use-stop-control） */
  stop: () => Promise<void>;
  /** 停止请求飞行中（停止键转圈 + 禁用，防双击） */
  stopping: boolean;
}

/**
 * chat 通道的 `send`：提交本体 + 提交落地后兑现 / 作废「受理前点过的停止」（useStopControl.settleAfterSend）。
 *
 * 抽出来的原因（第三十六轮 review P2-5）：这三行原先写在 ChatView 的 `useMemo` 里，没人能测——
 * 而「落定后必须调 settleAfterSend、且要等它做完才 resolve」是停止键不卡死的前提：
 *  - 没调 / 没等：提交窗口里点过的停止永远不兑现，停止键一直转圈（stopping 只在 settle 里复位）；
 *  - 提交抛了（reject）也要 settle(false)：不然登记过的停止意图留着，下一条无关消息一落地就被误停。
 * task 那边的对应物在 useTaskChannel（认领的 finally 也调 onSettled，同一个原则）。
 *
 * 返回值 = 提交是否被受理（原样透传给共享层：false → 草稿放回输入框）。
 *
 * 有意 await settle：登记过停止意图时它要等 `stopTask` 往返，这段时间 send 不 resolve——输入框的提交闩不放、
 * 发送后补焦也跟着晚一拍（通常几百毫秒）。放开闩的话，用户这时再发一条会正好撞上进行中的 stop（被它打断或乱序），
 * 比补焦晚一拍代价大。没登记过停止意图（绝大多数情况）时 settle 立刻返回，没有这笔延迟。
 */
export const makeChatSend =
  ({
    submit,
    settleAfterSend,
  }: {
    submit: (
      text: string,
      images: OutgoingMessage["images"],
      attachments: OutgoingMessage["attachments"],
      skillRefs: OutgoingMessage["skillRefs"],
    ) => Promise<boolean>;
    settleAfterSend: (accepted: boolean) => Promise<void>;
  }): ConversationChannel["send"] =>
  async (msg) => {
    let accepted = false;
    try {
      accepted = await submit(msg.text, msg.images, msg.attachments, msg.skillRefs);
    } finally {
      await settleAfterSend(accepted);
    }
    return accepted;
  };
