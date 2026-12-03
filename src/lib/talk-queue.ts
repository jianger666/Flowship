/**
 * 「待送达」队列的客户端 / 服务端共用类型（纯类型 + 无副作用小工具）。
 *
 * task 模式下 agent 正在跑时，新来的消息不再 409 拒收，而是排队：
 * - `app`：用户在任务输入条里发的（运行中也能打字、回车即排队）
 * - `group_owner`：属主本人在需求群里说的话
 * - `group_reply`：群里「托办事项」的回执（后端同事 / 后端机器人的回复），当数据喂回会话
 * - `group_question`：非属主同事的答疑提问（只读答疑旁路，一次只答一个，其余排队）
 * - `group_other`：非属主同事的消息**并入属主的同一个活会话**时，agent 正忙而排的队（逐条重放，不合批；
 *   与 group_question 的区别：它走 task 待送达队列、重放进活会话，而不是只读旁路）
 *
 * 服务端经 SSE `talk_queue` 帧下发整份快照（纯内存、不落盘；bootstrap 时补发一帧当前值）。
 */

export type TalkQueueSource =
  | "app"
  | "group_owner"
  | "group_reply"
  | "group_other"
  | "group_question";

export interface TalkQueueItem {
  /** 队内唯一 id（app / group_owner / group_reply = 服务端发号；group_question = 飞书 message_id） */
  id: string;
  source: TalkQueueSource;
  /** 群来源：发话人展示名（app 来源缺省） */
  senderName?: string;
  /** 群来源：发话人是不是机器人 */
  senderIsBot?: boolean;
  /** 正文预览（已压空白、已截断，≤120 字） */
  preview: string;
  /** 入队时间（ms） */
  createdAt: number;
  /** 这条带图片 / 文件（编辑时允许把文字清空——只剩附件也能发；快照只带这个布尔、不带附件本体） */
  hasAttachments?: true;
  /**
   * 这条在输入条里显式选了模型（请求体带 `forceModel.id`）。会话的模型锁死换不了，送达要另起 run，所以不能插话——
   * 快照带这个布尔，排队条才能把「立即发送」说对（见 {@link canSteerTalkQueueItem}）。
   */
  hasForceModel?: true;
  /**
   * 正在为「立即发送」让位：这条被暂存起来（stop 清不到它），窗口结束后放回队列。
   * 列表里照常显示（条数不跳变），但暂时不可编辑 / 立即发送 / 删除（服务端同样拒：409 queue_item_gone）。
   */
  held?: true;
}

export const TALK_QUEUE_SOURCE_LABEL: Record<TalkQueueSource, string> = {
  app: "我",
  group_owner: "我（群里）",
  group_reply: "群回执",
  group_other: "群成员",
  group_question: "群提问",
};

/**
 * 排队条目能做什么（客户端按钮显隐与服务端校验**共用这一份**，别两边各写一套来源判断）：
 * - 编辑：只有 `app`——用户自己在输入条里打的话。群属主（group_owner）的话带着飞书侧的来源标记、
 *   回执（group_reply）是外部机器人的数据、群提问（group_question）走只读答疑旁路，都不是「用户自己的话」；
 * - 立即发送：`app` + `group_owner`（都是属主本人的话，语义同「我现在就要说」）。
 *   group_reply 是当数据喂回会话的，不能插队；group_other 是别人的话、不能替别人「立即说」；
 *   group_question 走群模块自己的队列；
 * - 删除：所有来源（原有行为）。
 */
export const TALK_QUEUE_EDITABLE_SOURCES: readonly TalkQueueSource[] = ["app"];
export const TALK_QUEUE_SEND_NOW_SOURCES: readonly TalkQueueSource[] = [
  "app",
  "group_owner",
];

/**
 * 立即发送时能走「插话」（不停止、把这条塞进正在跑的那一轮）的来源：只有 `app`。
 * `group_owner` 虽然也能立即发送，但只能打断重发——它的回答要按「这一轮的回群登记」投到群里，
 * 塞进别人那一轮回不了群。服务端的插话判定（task-talk-queue-send-now）与客户端排队条的文案预判共用这一份。
 */
export const TALK_QUEUE_STEER_SOURCES: readonly TalkQueueSource[] = ["app"];

export const canEditTalkQueueItem = (it: Pick<TalkQueueItem, "source">): boolean =>
  TALK_QUEUE_EDITABLE_SOURCES.includes(it.source);

export const canSendNowTalkQueueItem = (
  it: Pick<TalkQueueItem, "source">,
): boolean => TALK_QUEUE_SEND_NOW_SOURCES.includes(it.source);

/**
 * 请求体显式选了模型（`forceModel.id` 是字符串）？注入链的插话闸、注入链取 `forceModel` 本身、排队快照的 `hasForceModel`
 * 都认这一个判据——客户端预判「不中断」而服务端因为换模型打断了正在改代码的 action（还没弹确认），就是两边各写一份漂出来的。
 * 写成类型守卫：判据成立后调用方可以直接读 `body.forceModel.id`，不必再手写一遍 `typeof ... === "string"`。
 * 泛型（`T & …`）是为了让窄化保留调用方原有的类型——否则对已有明确类型的请求体（注入链的 `TaskQuestionBody`）
 * 调一次，守卫之后的 `body` 会被收窄成只剩 `{ forceModel }` 的并集类型、别的字段读不了。
 */
export const bodyHasForceModel = <T>(rawBody: T): rawBody is T & { forceModel: { id: string } } => {
  const fm = (rawBody as { forceModel?: { id?: unknown } } | null | undefined)?.forceModel;
  return !!fm && typeof fm.id === "string";
};

/**
 * 这一条「立即发送」能不能走插话：来源要对（{@link TALK_QUEUE_STEER_SOURCES}），且没有显式换模型
 * （换模型要另起 run，注入链不会插话——客户端据此预判才不会说「不中断」却把 action 停了）。
 */
export const canSteerTalkQueueItem = (
  it: Pick<TalkQueueItem, "source" | "hasForceModel">,
): boolean => TALK_QUEUE_STEER_SOURCES.includes(it.source) && it.hasForceModel !== true;

/** 编辑后正文的字数上限（与 chat 排队编辑同值；task 的普通发送路径没有单独的字数上限、只受请求体大小限制） */
export const TALK_QUEUE_EDIT_MAX_CHARS = 20000;

/**
 * 「这条已经不在队里了」（已送出 / 正在送出 / 已被删）的稳定错误码：编辑、立即发送都用它回 409，
 * 客户端据此静默对齐列表、不弹错（和 chat 排队条「已发出删不到只对齐列表」同口径）。
 */
export const TALK_QUEUE_GONE_CODE = "queue_item_gone";
