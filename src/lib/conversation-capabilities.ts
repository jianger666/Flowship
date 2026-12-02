/**
 * 对话能力登记表：chat / task 两种会话形态「功能有没有」的**唯一来源**。
 *
 * 为什么存在（2026-12-01 用户拍板「task 和 chat 的事件流有太多不一致了…每次 chat 加了功能结果 task 没有，
 * 我希望他们保持一致」）：此前一个对话功能有没有，取决于容器（chat-view / task 页）接没接 prop、
 * 事件流里有没有一句 `isChat &&`——chat 每加一个功能，task 要再手动接一遍，漏了就漂。
 * 现在共享层（use-conversation-live / EventStream / 对话输入控制层）只认这张表，
 * 容器不再各自决定「这个功能我要不要」。
 *
 * 规则（**类型层强制**，新增一项却不表态过不了 tsc）：
 *  - `{ both: v }`：两边一样——**这是默认，也是绝大多数**；
 *  - `{ chat, task, why }`：有差异，必须写理由。理由只接受两类：
 *      ① 由 task 的 action 体系决定（action / ack / advance / 隔离 worktree / 旁路群答疑）；
 *      ② 服务端当前只为一边实现、且有明确的工程 / 语义原因（写清楚卡在哪、什么条件下可以补）。
 *    「历史上只给 chat 接了 / 忘了接」不是理由——那是要补的洞，不是要登记的差异。
 *
 * 不登记什么：
 *  - 视觉密度（字号 / 间距 / 栏宽）：随容器宽度走，见 `.cursor/rules/ui-conventions.mdc`
 *    「字号随容器宽度走、节奏 / 外观才需要两边一致」——那是布局语义，不是功能；
 *  - 页面级布局（task 的 ActionTimeline / ArtifactPanel / 分栏、chat 的单列）：容器自己的事。
 *  这张表只管「对话里用户能用到的功能」。
 *
 * 只登记**已经被共享层消费**的能力：随各阶段把功能收进共享层再逐项加入，不在这里预先写一份
 * 没人读的愿望清单（登记了却没人消费 = 又一处会和现实对不上的声明）。
 */

export type ConversationKind = "chat" | "task";

/**
 * 任务的会话形态：只有 `mode === "chat"` 才是 chat，其余（含缺省 / 老任务没写 mode）都是 task——
 * 与全仓 `task.mode === "chat"` 的判法一致。共享层要「按形态取表」时都从这里换算，不再各写一遍三元。
 */
export const conversationKindOf = (t: { mode?: string }): ConversationKind =>
  t.mode === "chat" ? "chat" : "task";

export type CapabilitySpec<T> =
  | { readonly both: T }
  | { readonly chat: T; readonly task: T; readonly why: string };

export const CAPABILITY_SPECS = {
  /**
   * 思考实时态：`thinking_delta` 帧累积出「进行中的思考」，并进工作过程流程、让状态行说「思考中」，
   * 而不是让用户对着「等待模型响应…」干等整段思考。
   * 服务端两种模式共用 `sdk-message-handler` 的思考节流、`watch-task` 无条件下发，没有任何理由只给 chat 画
   * （此前 task 页没接回调、事件流里还有一句 `isChat &&` 挡着——典型的「忘了接」）。
   */
  thinkingLive: { both: true },
  /**
   * 回退到某条用户消息（含「原地编辑」= 先回退、再把编辑后的内容当新消息发出）。
   * 回退靠 chat 每条用户消息前打的 git tree 文件检查点 + 服务端 /rewind 路由（只接 chat）；
   * task 有 action 链与隔离 worktree，「回到某条消息」该回到哪个 action、已交卷 / 已提交的产物怎么处理，语义没定。
   * 补齐的前提：先定义 task 的检查点语义，再让 rewind 路由接 task——然后把这里改成 { both: true }。
   * 消费方：事件流的「回退到这里」按钮、useReplyActions 的 editInPlace（两处都先过这张表，容器传了回调也不会越权出现）。
   */
  rewind: {
    chat: true,
    task: false,
    why: "回退依赖 chat 的 git tree 文件检查点与 /rewind 路由（服务端只接 chat）；task 有 action 链和隔离 worktree，「回到某条消息」回到哪个 action、已交卷的产物怎么办，语义没定",
  },
  /**
   * 排队消息的「立即发送」能不能走「插话」（不中断、把这条插进正在跑的那一轮）。
   * chat（Cursor 本地 run）有 `run.steer` 登记表、收下回执与失败回退，所以能插话（不支持的 provider 退回打断重发）；
   * task 的 agent 跑在 task-runner 的 run 里，没有这套基础设施，且 action 状态机（running / awaiting_ack / ackContext）
   * 与 steer 的交互没有现成语义（插话算不算「用户在审阅中改需求」）——task 只有「打断重发」一条路，见 task-talk-queue-send-now。
   * 消费方：排队条的「立即发送」文案与确认框（lib/queue-banner.sendNowCopyFor）。
   */
  sendNowSteer: {
    chat: true,
    task: false,
    why: "task-runner 没有 run.steer 的登记表与收下回执，且 action 状态机与插话的交互没有现成语义；task 的立即发送只有「打断重发」",
  },
} satisfies Record<string, CapabilitySpec<unknown>>;

type SpecValue<S> = S extends { both: infer T }
  ? T
  : S extends { chat: infer C; task: infer K }
    ? C | K
    : never;

export type ConversationCapabilities = {
  readonly [K in keyof typeof CAPABILITY_SPECS]: SpecValue<
    (typeof CAPABILITY_SPECS)[K]
  >;
};

const resolve = (kind: ConversationKind): ConversationCapabilities => {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(CAPABILITY_SPECS) as Array<
    [string, CapabilitySpec<unknown>]
  >) {
    out[key] = "both" in spec ? spec.both : spec[kind];
  }
  return Object.freeze(out) as unknown as ConversationCapabilities;
};

const BY_KIND: Readonly<Record<ConversationKind, ConversationCapabilities>> = {
  chat: resolve("chat"),
  task: resolve("task"),
};

/** 某种会话形态下的能力集合（模块级常量、引用稳定，可直接放进 memo 组件的 props / 依赖） */
export const capabilitiesOf = (
  kind: ConversationKind,
): ConversationCapabilities => BY_KIND[kind];

export interface CapabilityDiff {
  key: string;
  chat: unknown;
  task: unknown;
  why: string;
}

/** 登记了差异的项（给对账测试 / 文档用）：每一项都带理由 */
export const listCapabilityDiffs = (): CapabilityDiff[] =>
  (
    Object.entries(CAPABILITY_SPECS) as Array<[string, CapabilitySpec<unknown>]>
  ).flatMap(([key, spec]) =>
    "both" in spec
      ? []
      : [{ key, chat: spec.chat, task: spec.task, why: spec.why }],
  );
