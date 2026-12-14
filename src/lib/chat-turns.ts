/**
 * chat 工作过程分组纯函数（CHAT-REDESIGN Batch A、2026-07-21 用户验收修正语义）
 *
 * 把 mergeToolDisplayEvents 产出的 StreamRenderItem[] 里连续的过程项
 * （thinking / 工具块 / verb-group）收成「工作过程组」；
 * assistant_message 一律独立平铺——AI 中间插话天然分隔前后两个组，
 * 不把「插话前后的两批工具」整合进同一组（用户拍板）。
 * error 同样独立平铺（2026-07-28）——见下方 MEMBER_KINDS 注释。
 * 粘性状态行文案也在此派生。不碰 events.jsonl、不碰组件。
 */

import {
  COMPACTION_RUNNING_LABEL,
  isCompactionInfo,
  isCompactionRunning,
} from "@/lib/compaction-display";
import { isScheduleUserReply } from "@/lib/chat-stream-display";
import { formatDurationCoarse } from "@/lib/duration-display";
import { isHiddenFromEventStream } from "@/lib/event-stream-hidden";
import { liveOutputTailLine } from "@/lib/live-output-cap";
import { THINKING_LIVE_LABEL, type LiveThinking } from "@/lib/thinking-live";
import { sliceHeadSafe } from "@/lib/text-slice";
import type { TaskEvent } from "@/lib/types";
import {
  parseTaskToolArgs,
  toolBlockSummary,
  type StreamRenderItem,
  type ToolBlock,
  type ToolVerbGroup,
  isInTurnToolErrorEvent,
  streamItemStableId,
} from "@/lib/tool-display";
import { LOOP_WAIT_DETAIL, LOOP_WAIT_STATUS_LABEL, LOOP_WAIT_TOOL_NAME, WAIT_TOOL_NAME, waitToolSummary } from "@/lib/wait-display";

// ---------- 类型 ----------

export type WorkGroupItem = {
  kind: "__work_group__";
  /**
   * 组内第一个成员的**稳定身份**（`streamItemStableId`：工具块 `tool:${callId}`、verb 组取首成员、其余事件 id），
   * 用作 React key 与折叠 state key。不是「首成员的 id」：读类工具连续完成时单块会并成 verb 组、
   * 连续待办会合并成取最新 call 的块，首成员的 id 因此会变；稳定身份不变（R4-01）。
   * 追加成员不变；分页补页若让组向前长出更早的成员，首成员换了、组 id 会随之换（已知限制，见 tests/row-id-stability.test.ts）。
   */
  id: string;
  members: StreamRenderItem[];
  /** 组内含 error 事件或 error 状态工具块 */
  hasError: boolean;
  /** 组内含 running 状态工具块（或末尾有进行中的思考——见 attachLiveThinking） */
  hasRunning: boolean;
  /**
   * 组内有「调用已返回、但活还在后台干」的工具块（shell 转后台 / 后台子代理，见 ToolBlock.backgroundRunning）。
   * 只管折叠组头要不要继续转圈——**不**参与 hasRunning（不触发自动展开、不影响「处理中…」占位）：
   * 后台的活可能跑很久（dev server 一类），不能让组一直弹开。缺省 = false。
   */
  hasBackground?: boolean;
  /** 首成员 ts */
  startTs: number;
  /** 末成员 ts */
  endTs: number;
  /** 步数 = members.length（verb-group 算 1 步） */
  stepCount: number;
};

export type ChatRenderItem = StreamRenderItem | WorkGroupItem;

export type ActiveStatus = {
  /**
   * 主文案：当前工具「正在执行 shell」/「思考中」/
   * 工具刚跑完等模型下一步「正在分析 read 的结果」（说不清是哪个工具时退回「处理中…」）/「正在回复…」
   */
  label: string;
  /**
   * 可选细节：工具摘要 / liveOutput 尾行（单行截断 ~80 字）。
   * 思考没有 detail——思考原文在工作过程组的思考行里展示，这里再带一遍就是上下各一行同样的字。
   */
  detail?: string;
  /**
   * 这一步从何时开始（毫秒时间戳）。有值 = 状态行等了一会儿后显示「· 12s」并逐秒走字，
   * 让人随时能回答「已经等了多久、是不是卡住了」。
   *
   * 给四类有这个需要的空窗：工具执行中 / 子代理 / 工具跑完等模型下一步 / 思考中
   * （思考的起点是收到首帧的时刻；一段思考可长达一分多钟，原文又不在这里展示，计时是唯一的进度感）。
   * 刚发消息的启动阶段由列表里的 PendingRow 计时（「已等待 Ns」）、
   * 正文有流式文字——这些都不在这里重复计时。
   */
  sinceTs?: number;
  /**
   * 静默兜底的锚（毫秒时间戳 = 上一次活动的时间）。只有「空等」类状态、且调用方传了 lastActivityTs 才有。
   * 有值 = 状态行可以在静默够久（STATUS_STALL_AFTER_MS）后把文案换成「仍在等待 · 已 Ns」。
   * 兜的是 SDK 里对我们不可见的等待（如 Cursor 原生 await 的 sleep）：事件流一片空白，
   * 状态行要么静态说「思考中」、要么对着睡觉的模型说「正在分析 X 的结果」。
   */
  stallSinceTs?: number;
  /**
   * 这一步是个可以被用户跳过的等待（`wait` 工具在跑）：状态行据此挂「跳过等待」按钮。
   * 只在 chat 状态行有；跳过 = 叫醒那个在睡的 `wait`，模型收到 [WAIT_SKIPPED] 后继续。
   */
  skippable?: boolean;
  /**
   * 跳过按钮的文案（缺省「跳过等待」）：保活（答完保持连接）挂的是「等人说话」，
   * 点它等于结束本轮保持连接，叫「结束保持」才不把人饶进去。
   */
  skipLabel?: string;
  /**
   * 「答完保持连接」的等待：状态行会换成一整条保活栏（带底色 / 左边框 / 呼吸点）。
   * 它不是「在干活」的进度，而是「会话还挂着、你可以直接说话」的状态——
   * 跟其它状态行长一样只是一行灰字，会让人误以为卡住了。
   */
  keepAlive?: boolean;
  /**
   * 「让位」标记：这一状态的信息，在列表末尾已经有一行进度行（PendingRow / BootStageRow）
   * 在说的时候，状态行就不再画，免得上下各说一遍「在启动」。
   *
   * 只是**可以**让位，不是一定让位：调用方（event-stream）看到流尾确有进度行才让；
   * 没有（比如启动链 info 已收进折叠的「启动过程」组、流里没有任何动态指示）时状态行是唯一的
   * 「还在跑」信号，必须照常画。判定放在调用方、不放在这里，是因为这里看不到渲染出来的流尾。
   */
  yieldToTail?: boolean;
};

/**
 * 状态行让位的判定（event-stream 与测试共用同一个函数，不各写一份）：
 * 状态行标了 `yieldToTail`、且流尾确有进度行（PendingRow / BootStageRow / `__loading__`）→ 不画；其余原样。
 */
export const yieldStatusToTail = (
  status: ActiveStatus | null,
  tailHasProgressRow: boolean,
): ActiveStatus | null => (status?.yieldToTail && tailHasProgressRow ? null : status);

/** 工具都跑完、下一句还没出来：空等挂在这一句，不挂在 write 上（也是说不清上一个工具时的兜底文案） */
export const PROCESSING_PLACEHOLDER_LABEL = "处理中…";

/** `wait` 工具在跑时的状态行文案 */
export const WAIT_STATUS_LABEL = "等待中";

/**
 * AI 在等用户回答（有未答的 ask_user 提问）时的状态行文案（V16-01）。
 * 此刻事件流不动是因为在等人，不是在分析 / 卡住——不能说「正在分析 ask_user 的结果」（内部工具名外露、
 * 还逐秒走字）。计时起点取提问事件的 ts，表达的是「已经等了多久」。
 */
export const AWAITING_ASK_LABEL = "等你回答";

/**
 * 工具跑完、模型还没给出下一步时的状态行文案：「正在分析 read 的结果」。
 * 只描述「在消化上一个工具的结果」，不断言更细的阶段（推理 / 排队 / SDK 重试从这里分不出来）。
 */
export const analyzingToolLabel = (toolName: string): string =>
  `正在分析 ${toolName} 的结果`;

/** 状态行等够这么久才显示秒数：瞬时工具（读个文件）一闪而过时，别跟着闪一下数字 */
export const STATUS_ELAPSED_SHOW_AFTER_MS = 3000;

/**
 * 已等待毫秒 → 状态行里的「12s」/「2m14s」；不到显示门槛返回 null（不渲染）。
 * 口径与工作过程组头一致（formatDurationCoarse，秒级）。
 */
export const formatStatusElapsed = (elapsedMs: number): string | null =>
  elapsedMs < STATUS_ELAPSED_SHOW_AFTER_MS
    ? null
    : formatDurationCoarse(elapsedMs);

/**
 * 「静默兜底」：agent 在跑、但已经这么久没有任何新事件 / 输出时，状态行改口「仍在等待」。
 *
 * 为什么需要它：SDK 里有些工具调用对我们完全不可见（实测 Cursor 原生 `await`——
 * 模型睡 12s、SDK 流里 0 条 tool_call），事件流停在「思考中」/「正在分析 X 的结果」，
 * 前者静态不动、后者在说一句错话（它其实在睡觉，没在分析）。
 *
 * 阈值 20s：正常活跃间隙实测最长 ~40s（模型生成一整个大文件的工具参数），
 * 20s 起改口不会误导——文案只陈述「暂无新输出」，不断言原因。
 * （曾经另有一条 5 分钟级的「疑似卡住」提示条，已移除——长 `wait` / 长 shell 本来就会长时间没有新事件。）
 */
export const STATUS_STALL_AFTER_MS = 20_000;

/** 事件流末条 ts（没有事件 = 0）。新事件 append 在末尾；上拉历史 prepend 在头部、更旧。静默兜底的锚。 */
export const latestEventTs = (events: readonly { ts: number }[]): number =>
  events.length === 0 ? 0 : events[events.length - 1]!.ts;
export const STATUS_STALL_LABEL = "仍在等待";
export const STATUS_STALL_DETAIL = "暂无新输出";

/** 距「静默够久、该改口」还差多少毫秒；≤ 0 = 已经够久了。 */
export const msUntilStall = (stallSinceTs: number, now: number): number =>
  stallSinceTs + STATUS_STALL_AFTER_MS - now;

/**
 * 静默够久后的状态：「仍在等待 · 已 Ns」。
 * sinceTs = 上一次活动的时间，所以 Ns 是「已经多久没动静」，不是「这一步跑了多久」。
 */
export const stallFallbackStatus = (stallSinceTs: number): ActiveStatus => ({
  label: STATUS_STALL_LABEL,
  detail: STATUS_STALL_DETAIL,
  sinceTs: stallSinceTs,
});

/**
 * 工作过程组末尾要不要挂「处理中…」。
 * 本组已是流尾、没有还在跑的工具、正文还没开始流；末成员是 thinking 时思考行本身就是进度，不再叠一行。
 *
 * `statusLineVisible`：输入框上方的粘性状态行这一帧确实会画出来（chat / task 同一条状态行、有状态文案）。
 * 此时它已经在说「正在分析 X 的结果 · 12s」，组尾再转一圈「处理中…」就是同一句废话说两遍
 * （Bug 记录 #5 的现象描述：工作过程组末尾和输入框上方各有一遍「处理中…」）——让位给状态行。
 * 状态行没有文案的那一帧（false），仍由组尾这一行兜底。
 */
export const shouldShowProcessingPlaceholder = (input: {
  isRunning: boolean;
  isLastItem: boolean;
  hasRunning: boolean;
  hasStreamingText: boolean;
  lastMemberKind?: string;
  statusLineVisible?: boolean;
}): boolean => {
  if (!input.isRunning || !input.isLastItem) return false;
  if (input.hasRunning || input.hasStreamingText) return false;
  if (input.lastMemberKind === "thinking") return false;
  if (input.statusLineVisible) return false;
  return true;
};

export const isWorkGroup = (it: ChatRenderItem): it is WorkGroupItem =>
  it.kind === "__work_group__";

/**
 * 进行中思考的合成 meta：`live` 标记这条 thinking 是前端合成的（不落盘、不在 task.events 里），
 * ProcessEventRow 据此多画一个转圈、默认展开成实时文本区（落盘后回到默认折叠）、不显示耗时
 * （耗时落盘后才有）。
 */
const LIVE_THINKING_META: Readonly<Record<string, unknown>> = { live: true };

/**
 * 这条事件是不是「进行中的思考」（attachLiveThinking 合成的那条）。
 * 普通布尔判定：传入类型本来就是 TaskEvent 的调用方（ProcessEventRow）用它，
 * 不会因类型守卫把 else 分支窄化成 never。
 */
export const isLiveThinkingMeta = (
  ev: Pick<TaskEvent, "kind" | "meta">,
): boolean => ev.kind === "thinking" && ev.meta?.live === true;

/** 同上，但入参是渲染项、带类型守卫（折叠组头判断末成员是不是进行中的思考用） */
export const isLiveThinkingEvent = (
  it: ChatRenderItem | undefined,
): it is TaskEvent =>
  !!it && it.kind === "thinking" && isLiveThinkingMeta(it as TaskEvent);

/**
 * 事件行没被用户动过时的折叠态：进行中的思考自动展开成实时文本区，其余用首次渲染时锁定的默认值。
 *
 * 为什么进行中的思考要自动展开：它存在的意义就是让人看到「正在想什么」。折叠成一行摘要的话，
 * 摘要只能取最新一行，每来一个字整行左滑一格，没法跟读（2026-10-12 用户反馈「思考吐字很机械」）。
 * 为什么其余的用「首次渲染时锁定」的默认值：落盘后同 id 的思考行是同一个节点——
 * live 标记一没，这里自然回到默认折叠；而 isDefaultVisible 之后怎么变都不该把用户的阅读状态刷掉。
 */
export const autoEventCollapsed = (
  isLive: boolean,
  initialCollapsed: boolean,
): boolean => (isLive ? false : initialCollapsed);

/**
 * 用户点一下折叠箭头后的手动态：基于「他当前看到的」翻转——有手动态按手动态，否则按自动态。
 * 手动态一旦有了就一直优先于自动态（live 落盘、默认值变化都不会把用户的选择刷掉）。
 */
export const toggleEventCollapsed = (
  manual: boolean | null,
  auto: boolean,
): boolean => !(manual ?? auto);

/**
 * 把「正在进行的思考」画进流程——作为一条真正的 thinking 成员，由已有的思考行渲染。
 *
 * 为什么是合成事件、而不是另做一个组件：思考本来就是流程里的一步（落盘后就是一条 thinking 行），
 * 只是它要整段结束才落盘——期间流程里缺这一步，用户看到的是「等待模型响应… 已等待 62s」。
 * 现在它一开始想就是流程里的一行，外观、折叠 / 展开和落盘后的思考行是同一个组件。
 *
 * 三种落点，都与「落盘后 buildStreamItems 会产出的结果」同构（行数、组 id、行 id 一致）：
 *  - 流尾是工作过程组、末成员不是思考 → 追加为新成员（stepCount + 1）；
 *  - 末成员已是思考 → 并进去（文本拼接，沿用它的 id 与 ts，stepCount 不变）：落盘后
 *    coalesceAdjacentThinking 也会把相邻 thinking 收成一条（保留第一条的 id），这里提前对齐，
 *    省得落盘那一刻「两行变一行」；
 *  - 流尾不是组（回车后第一段思考 / AI 插话之后又开始想）→ 新建只含这一步的组，
 *    组 id = 思考 id（落盘后它就是新组的第一个成员，而 buildWorkGroup 的组 id = 首成员 id）。
 *
 * 另：
 *  - 事件 id = live.id（服务端预定的落盘 id）——落盘前后是同一个 React 节点，用户点开着读的
 *    内容不会被收起。尾组里已经有这个 id（落盘事件先于「清实时态」那次更新到达；
 *    同批渲染下不会出现，这里兜底）→ 原样返回，不叠一份。
 *  - `hasRunning: true`：组头转圈、自动展开，也让「处理中…」占位让位。
 *  - 不改入参；前面的项原样保留（引用不变）：只有流尾一项会变。
 */
export const attachLiveThinking = (
  items: readonly ChatRenderItem[],
  live: LiveThinking,
): readonly ChatRenderItem[] => {
  const last = items[items.length - 1];
  const meta = { ...LIVE_THINKING_META };
  const step: TaskEvent = {
    id: live.id,
    ts: live.since,
    kind: "thinking",
    text: live.text,
    meta,
  };

  // 流尾不是组：新建一个只含这一步的组
  if (!last || !isWorkGroup(last)) {
    return [
      ...items,
      {
        kind: "__work_group__",
        id: live.id,
        members: [step],
        hasError: false,
        hasRunning: true,
        startTs: live.since,
        endTs: live.since,
        stepCount: 1,
      },
    ];
  }

  // 已落盘（见上）：不叠第二份
  if (last.members.some((m) => m.id === live.id)) return items;

  const tail = last.members[last.members.length - 1];
  if (
    tail &&
    tail.kind === "thinking" &&
    (tail as TaskEvent).actionId === undefined
  ) {
    // 与 coalesceAdjacentThinking 同规则（chat 的 thinking 都没有 actionId）：并进末成员
    const prev = tail as TaskEvent;
    const merged: TaskEvent = {
      ...prev,
      text: `${prev.text}${live.text}`,
      meta: { ...(prev.meta ?? {}), ...meta },
    };
    return [
      ...items.slice(0, -1),
      {
        ...last,
        members: [...last.members.slice(0, -1), merged],
        hasRunning: true,
        endTs: Math.max(last.endTs, live.since),
      },
    ];
  }

  return [
    ...items.slice(0, -1),
    {
      ...last,
      members: [...last.members, step],
      hasRunning: true,
      stepCount: last.stepCount + 1,
      endTs: Math.max(last.endTs, live.since),
    },
  ];
};

// ---------- 组成员判定 ----------

/**
 * 进组的 kind——纯过程项。两类东西**不**进组、独立平铺并隔断前后组：
 *   - assistant_message：AI 说的每段话（含中间插话）都是正文
 *   - error（2026-07-28）：run 挂了是这一轮最重要的信息、不能被组的
 *     「run 结束自动收起」吃掉（用户正在读的错误会啪一下消失、还得点两次找回来）
 */
const MEMBER_KINDS = new Set<string>([
  "thinking",
  "__tool_block__",
  "__tool_verb_group__",
]);

/**
 * 启动链 info 进组（2026-09-23、用户嫌每次发消息刷 6 行）：
 * 唤醒 / 已唤醒 / 准备工作区 / 启动 agent / MCP 跳过——纯过程噪音、与 thinking 同档，
 * 收进工作过程组（跑着展开、完事收起）。后端事件不动，只收前端展示。
 * 「用户停止了…」「已回复」等操作反馈不在此列、继续独立平铺。
 *
 * 约定（2026-09-24，review 立约）：新增过程类 info 必须带 `meta.subkind` 机器字段、
 * 前端只认字段；中文前缀匹配仅兼容无字段的历史事件，别再加新前缀。
 */
const BOOT_INFO_PREFIXES: readonly string[] = [
  "正在唤醒当前阶段",
  "已唤醒当前",
  "正在准备工作区",
  "正在启动 agent",
];

export const isBootInfoText = (text: unknown): boolean => {
  if (typeof text !== "string" || text.length === 0) return false;
  if (BOOT_INFO_PREFIXES.some((p) => text.startsWith(p))) return true;
  return text.includes("不可用的 MCP");
};

export const isBootInfoItem = (it: StreamRenderItem): boolean => {
  if (it.kind !== "info") return false;
  const ev = it as TaskEvent;
  // 首选机器字段；历史事件无字段，回退中文匹配
  if (ev.meta?.subkind === "boot") return true;
  return isBootInfoText(ev.text);
};

/**
 * 这一项是不是「只有启动链提示」的工作过程组（成员全是启动链 info：准备工作区 / 启动 agent / MCP 跳过…）。
 *
 * 用途：判断 agent 是不是还没干任何实际的事。流尾是这种组 = 启动提示已经落盘、但模型还没开口，
 * 此时「还在等」的进度行不能因为末项不再是 user_reply 就消失——启动阶段的 ephemeral 进度行（BootStageRow）
 * 只在内存里、切走再切回就没了（见 server/boot-progress.ts），列表里不补一行就什么「在转」的东西都不剩。
 * 空组不算（没有成员说明不了任何事）。
 */
export const isBootOnlyWorkGroup = (
  it: { kind: string } | null | undefined,
): boolean => {
  if (!it || it.kind !== "__work_group__") return false;
  const members = (it as WorkGroupItem).members;
  return members.length > 0 && members.every((m) => isBootInfoItem(m));
};

/** 组内含 ⚠️ 警告行（MCP 跳过等）——组头挂标，折叠也不吞提示 */
export const groupHasBootWarn = (
  members: readonly StreamRenderItem[],
): boolean =>
  members.some(
    (m) =>
      m.kind === "info" &&
      typeof (m as TaskEvent).text === "string" &&
      (m as TaskEvent).text.includes("⚠️"),
  );

// error 事件已不进组（见 MEMBER_KINDS）、组内只可能剩「工具执行失败」这一种错
const memberHasError = (it: StreamRenderItem): boolean => {
  if (it.kind === "__tool_block__") {
    return (it as ToolBlock).status === "error";
  }
  if (it.kind === "__tool_verb_group__") {
    return (it as ToolVerbGroup).members.some((m) => m.status === "error");
  }
  return false;
};

const memberHasRunning = (it: StreamRenderItem): boolean => {
  if (it.kind === "__tool_block__") {
    return (it as ToolBlock).status === "running";
  }
  if (it.kind === "__tool_verb_group__") {
    return (it as ToolVerbGroup).members.some((m) => m.status === "running");
  }
  return false;
};

/** 工具块已返回、但后台还在跑（verb-group 只装读 / 列 / 搜类，不会有） */
const memberHasBackground = (it: StreamRenderItem): boolean =>
  it.kind === "__tool_block__" && (it as ToolBlock).backgroundRunning === true;

/**
 * 组对象缓存（D5-01）：成员（按引用）逐个相同 → 复用上一次的组对象，`memo(WorkGroupRow)` 才命得中。
 * 键 = 组首成员（对象）。成员引用的稳定性由 mergeToolDisplayEvents 的块缓存 / 事件本身保证；
 * 组的派生字段（hasError / hasRunning / ts …）只由成员决定，所以「成员一样 = 组一样」。
 */
const WORK_GROUP_CACHE = new WeakMap<StreamRenderItem, WorkGroupItem>();
const sameMembers = (
  a: readonly StreamRenderItem[],
  b: readonly StreamRenderItem[],
): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const buildWorkGroup = (members: StreamRenderItem[]): WorkGroupItem => {
  const first = members[0]!;
  const hit = WORK_GROUP_CACHE.get(first);
  if (hit && sameMembers(hit.members, members)) return hit;
  const group = buildWorkGroupFresh(members);
  WORK_GROUP_CACHE.set(first, group);
  return group;
};

const buildWorkGroupFresh = (members: StreamRenderItem[]): WorkGroupItem => {
  const first = members[0]!;
  const last = members[members.length - 1]!;
  return {
    kind: "__work_group__",
    id: streamItemStableId(first),
    members,
    hasError: members.some(memberHasError),
    hasRunning: members.some(memberHasRunning),
    hasBackground: members.some(memberHasBackground),
    startTs: first.ts,
    endTs: last.ts,
    stepCount: members.length,
  };
};

/**
 * 线性扫产组：连续过程项（thinking / 工具 / 启动链 info）收进同一组；
 * 任何非过程项（user_reply / assistant_message / error / ask_* / 非启动类 info / 未知）
 * 独立输出并隔断组。单成员也成组（统一渲染路径）。O(n)。
 */
export const groupChatRenderItems = (
  items: StreamRenderItem[],
): ChatRenderItem[] => {
  if (items.length === 0) return [];

  const out: ChatRenderItem[] = [];
  let buf: StreamRenderItem[] = [];

  const flush = () => {
    if (buf.length === 0) return;
    out.push(buildWorkGroup(buf));
    buf = [];
  };

  for (const it of items) {
    if (MEMBER_KINDS.has(it.kind) || isBootInfoItem(it)) {
      buf.push(it);
      continue;
    }
    flush();
    out.push(it);
  }
  flush();
  return out;
};

// ---------- 错误可重试判定 ----------

/**
 * 这条 error 是不是「当轮失败」——只有它该给恢复入口（重试 / 重新推进，见 {@link resolveErrorRecovery}）。
 *
 * 重试的语义是「把触发这一轮的用户消息原样再发」。翻历史时点旧错误上的重试、
 * 发出去的是今天最后那条消息、完全不是用户预期。所以要求两件事同时成立：
 *   1. 它是最后一条 error（之后没有更新的失败）
 *   2. 其后没有新的 user_reply / action_start（用户已经继续说话、或已重新推进 = 这一轮翻篇了）
 * 对主流不可见的事件（非属主群问答 / 旁路 run 的过程与错误等，见 isHiddenFromEventStream）
 * 不参与翻篇判定——别人在群里问了一句，不能让属主自己的这条错误"过期"。
 */
export const isLatestErrorEvent = (
  events: readonly TaskEvent[],
  eventId: string,
): boolean => {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    // 回合内工具失败不算「当轮崩溃」——不能挡真正的 run 错误，也不能自己带重试
    if (isInTurnToolErrorEvent(ev)) continue;
    if (ev.id === eventId) return ev.kind === "error";
    if (isHiddenFromEventStream(ev)) continue;
    if (
      ev.kind === "error" ||
      ev.kind === "user_reply" ||
      ev.kind === "action_start"
    ) {
      return false;
    }
  }
  return false;
};

/**
 * 错误卡是不是「当轮」样式 / 能不能给恢复入口：属主主 run 没在跑 + 是最新一条错误。
 *
 * `mainRunActive` 必须是**属主主 run** 的在跑态，不能是 task 页并入了旁路群答疑 run 的 isRunning——
 * 否则主任务失败后群里来一个提问，错误卡整张翻篇（恢复入口消失、样式变灰），旁路结束又弹回来（D6-02）。
 */
export const isCurrentErrorCard = (
  events: readonly TaskEvent[],
  errorId: string,
  mainRunActive: boolean,
): boolean => !mainRunActive && isLatestErrorEvent(events, errorId);

/**
 * 错误卡能给什么恢复入口：
 *  - `retry`：把 `source` 这条用户消息原样再发（图 / 附件 / skill 引用由调用方回读）
 *  - `readvance`：这轮是「推进」触发的（action 跑挂 / 推进前置步骤失败）——重放用户消息没有意义，
 *    回到推进弹窗重新推进
 *  - `none`：没有安全的入口（历史错误 / 定时 / 后台唤醒 / 答题回执触发 / 找不到触发源）
 */
export type ErrorRecovery =
  | { kind: "retry"; source: TaskEvent }
  | { kind: "readvance" }
  | { kind: "none" };

const NO_RECOVERY: ErrorRecovery = { kind: "none" };

/** 定时到点的样板正文开头（meta.source 缺失的老事件靠它兜底） */
const SCHEDULE_FIRED_PREFIX = "[SCHEDULE_FIRED";

/** 这条 user_reply 是不是定时样板（不是用户说的话，原样重发 = 冒充用户） */
const isScheduleBoilerplate = (ev: TaskEvent): boolean =>
  isScheduleUserReply(ev) ||
  (typeof ev.text === "string" && ev.text.startsWith(SCHEDULE_FIRED_PREFIX));

/**
 * 「触发一轮 agent run」的事件——错误卡要认的是「这一轮是被谁叫起来的」，不是「最后一条 user_reply」：
 *  - user_reply：用户消息（含定时样板，定时样板由调用方另判）
 *  - ask_user_reply：答题回执（run 因它继续）
 *  - action_start：推进了新 action
 *  - 后台子代理结果到达（info + `meta.subkind="background_result"`，chat-runner 写）：
 *    主 AI 被后台结果唤醒、没有任何用户话——此时失败不能重放一小时前的用户话
 */
const isRunTriggerEvent = (ev: TaskEvent): boolean =>
  ev.kind === "user_reply" ||
  ev.kind === "ask_user_reply" ||
  ev.kind === "action_start" ||
  (ev.kind === "info" && ev.meta?.subkind === "background_result");

/**
 * 错误卡恢复入口的**单点判定**（第二轮 review F4-01 / V3-02 / V3-04 / V9-01 / V12-03 同一根因）。
 *
 * 旧口径只看「是不是最新的 error」，推进失败 / action 失败 / 定时失败 / 后台唤醒失败的红卡
 * 都带「重试」，点了把事件流里最后一条 user_reply 重放进问答通道。新口径：
 *   - 必须是当轮失败（{@link isLatestErrorEvent}）；
 *   - `meta.subkind="advance_failed"`（推进前置步骤失败，路由补写）→ `readvance`；
 *   - 否则往前找最近的「触发源」：用户亲手发的 user_reply（非定时样板）→ `retry`；
 *     action_start → `readvance`；其余（答题回执 / 后台唤醒 / 定时样板 / 没找到）→ `none`。
 * 对主流不可见的事件（非属主群问答等）不当触发源。
 *
 * 300 条窗口（第三轮 review D8-02）：task 页首屏 / watch-task bootstrap 只带最近一段事件，
 * 一轮长 run 崩了、重开页面后触发源可能在窗口外（服务端已尽量把窗口补到含最近一条 user_reply /
 * action_start，补不到才会走到这里）。`opts.truncated`（= task.eventsTruncated）告诉本函数「回扫到数组头
 * 找不到触发源 ≠ 没有触发源」：
 *   - task 形态降级为 `readvance`——「重新推进」要经推进弹窗由用户确认，不会替用户重放任何消息；
 *   - chat 形态（默认同）仍 none——触发源可能是用户消息 / 定时样板 / 后台唤醒，猜错就是重放旧话。
 * 只有「回扫到头一个触发源都没撞到」才降级；撞到了（哪怕是答题回执 / 定时样板）照旧按它判。
 */
export const resolveErrorRecovery = (
  events: readonly TaskEvent[],
  errorId: string,
  opts?: { truncated?: boolean; mode?: "chat" | "task" },
): ErrorRecovery => {
  if (!isLatestErrorEvent(events, errorId)) return NO_RECOVERY;
  let errIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.id === errorId) {
      errIdx = i;
      break;
    }
  }
  if (errIdx < 0) return NO_RECOVERY;
  const err = events[errIdx]!;
  // 历史遗留：MR「有冲突」曾被写成 kind=error（带 meta.mrUrl）。它是成功的事、不是哪一轮崩了，
  // 老数据里的这类红卡不给任何入口（新写的已改成 info + notice，见 task-event-text）
  if (typeof err.meta?.mrUrl === "string") return NO_RECOVERY;
  if (err.meta?.subkind === "advance_failed") return { kind: "readvance" };
  for (let i = errIdx - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (!isRunTriggerEvent(ev) || isHiddenFromEventStream(ev)) continue;
    if (ev.kind === "user_reply") {
      return isScheduleBoilerplate(ev)
        ? NO_RECOVERY
        : { kind: "retry", source: ev };
    }
    if (ev.kind === "action_start") return { kind: "readvance" };
    return NO_RECOVERY;
  }
  // 回扫到头没撞到任何触发源：窗口被截过的 task 形态退到「重新推进」，其余没有安全入口
  if (opts?.truncated && opts.mode === "task") return { kind: "readvance" };
  return NO_RECOVERY;
};

// ---------- deriveActiveStatus ----------

/**
 * 粘性状态行的输入切片：只留「最近一条 user_reply / action_start 起」的本轮事件。
 *
 * 为什么要切（2026-07-28 性能修，见 docs/HANDOFF.md）：deriveActiveStatus 的第一步是 O(全部事件) 地收
 * doneCallIds，而 shell 直播每来一个 delta 就是一个新的 liveToolOutputs 对象、状态行 memo 必然重算——
 * events 攒到几千条时主线程就在持续重扫全量。切到本轮后扫描量从「全量」降到「本轮」。
 *
 * 为什么切了等价：deriveActiveStatusBase 从尾部回扫、**撞到 user_reply / action_start 必定收尾**，
 * 走不到最近一条起点之前；而 tool_result 永远晚于自己的 tool_call，本轮里的 tool_call 要配的 result
 * 也一定在本轮内。起点之前没回结果的孤儿 tool_call 不再混进「还在跑的工具」——这是有意的
 * （它属于上一轮 / 上一个 action）。
 *
 * action_start 是 task 形态的起点（chat 里不会出现）：task 一个 action 的 run 动辄上千条事件，
 * 不切的话接上状态行就等于给 task 事件流引入「每个 shell delta 重扫全量」的老毛病（V16-05）。
 * 没有任何起点（刚建的 chat / 纯日志）时退回全量，那会儿本来也没几条。
 *
 * 起点必须是**对主流可见**的（第三轮 review R3-01）：需求群里非属主的提问会写成对主流隐藏的 user_reply
 * （source:feishu_group + restrictedRunTag）。把它当切点，切片从这条起、调用方随后又滤掉隐藏事件，
 * 切片为空 → 状态行消失（shell 明明在跑）、「等你回答」也一并消失。与 resolveErrorRecovery /
 * isLatestErrorEvent 同一个口径：隐藏事件不参与「这一轮从哪开始」的判定。
 */
export const sliceCurrentRunEvents = (
  events: readonly TaskEvent[],
): readonly TaskEvent[] => {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (
      (ev.kind === "user_reply" || ev.kind === "action_start") &&
      !isHiddenFromEventStream(ev)
    ) {
      return events.slice(i);
    }
  }
  return events;
};

const DETAIL_MAX = 80;

/** 单行截断（状态行 detail 用） */
const clipDetail = (s: string, max = DETAIL_MAX): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${sliceHeadSafe(flat, max)}…`;
};

/** liveOutput 取末行再截断 */
const lastLineClipped = (text: string): string =>
  // `\r` 刷新（进度条）取最后一次刷新的内容（R7-02）
  clipDetail(liveOutputTailLine(text) || text.trim());

const getCallId = (ev: TaskEvent): string =>
  typeof ev.meta?.callId === "string" ? ev.meta.callId : "";

const getToolName = (ev: TaskEvent): string =>
  typeof ev.meta?.name === "string" ? ev.meta.name : "tool";

const getArgs = (ev: TaskEvent): string | undefined =>
  typeof ev.meta?.args === "string" ? ev.meta.args : undefined;

/** 用 toolBlockSummary 思路从 tool_call 事件抽一行摘要（不经组件层） */
const summarizeToolCallArgs = (ev: TaskEvent): string | undefined => {
  const name = getToolName(ev);
  const block: ToolBlock = {
    kind: "__tool_block__",
    id: ev.id,
    callId: getCallId(ev) || ev.id,
    name,
    status: "running",
    text: ev.text,
    args: getArgs(ev),
    ts: ev.ts,
  };
  const summary = toolBlockSummary(block);
  if (!summary || summary === ev.text) {
    // text 常是「调用 shell」、不如 args 摘要；无摘要则不给 detail
    if (!getArgs(ev)) return undefined;
  }
  return clipDetail(summary);
};

/**
 * 基础状态 + 它是不是「空等」类。
 * 空等类（刚发消息等启动 / 工具跑完等模型 / 已落盘的思考刚结束 / 正文还没开始）会被思考实时态盖掉；
 * 其余（工具在跑 / 子代理 / 压缩）有更具体的信息，不能盖。
 * 用显式标记而不是按 label 文案判等——文案现在带工具名、不再是一个固定集合。
 */
type StatusBase = { status: ActiveStatus; idle: boolean };

const idleBase = (status: ActiveStatus): StatusBase => ({ status, idle: true });
const busyBase = (status: ActiveStatus): StatusBase => ({ status, idle: false });

/** 事件 ts → 状态的起点时间戳（缺省 / 脏值 → 不带 sinceTs，状态行就不走字） */
const sinceOf = (ev: TaskEvent): Pick<ActiveStatus, "sinceTs"> =>
  Number.isFinite(ev.ts) ? { sinceTs: ev.ts } : {};

/** 状态行里工具名的最大长度（MCP 工具名可以很长，别把整行顶满） */
const ANALYZING_NAME_MAX = 28;

/**
 * 粘性状态行文案：从尾部回扫最近的 agent 活动。
 * 调用方只在 isRunning 时调用；本函数不判断 running。
 * `streaming`：正文已经在流，工具刚跑完也改口「正在回复…」，别停在「处理中…」。
 *
 * 只看已落盘事件——思考实时态由外层 deriveActiveStatus 叠加（见下方）。
 */
const deriveActiveStatusBase = (
  events: readonly TaskEvent[],
  liveToolOutputs?: Record<string, string>,
  opts?: { streaming?: boolean },
): StatusBase | null => {
  if (events.length === 0) return null;

  // 先收集：已完成的 callId（有对应 tool_result）、各 callId 的工具名、出现过的 tool_call 事件
  const doneCallIds = new Set<string>();
  const toolNameByCallId = new Map<string, string>();
  const calledEvents: TaskEvent[] = [];
  for (const ev of events) {
    const cid = getCallId(ev);
    if (!cid) continue;
    if (ev.kind === "tool_result") {
      doneCallIds.add(cid);
    } else if (ev.kind === "tool_call") {
      calledEvents.push(ev);
      if (typeof ev.meta?.name === "string" && ev.meta.name) {
        toolNameByCallId.set(cid, ev.meta.name);
      }
    }
  }
  // 还没配上 tool_result 的 tool_call（按出现顺序）= 并行工具 / 子代理里还在跑的那些（V16-02）
  const openCalls = calledEvents.filter((e) => !doneCallIds.has(getCallId(e)));

  /**
   * 保活计时起点：**这段保活里第一条** `loop_wait` 调用的 ts，而不是当前那条的。
   *
   * 心跳每 10 分钟一条新调用（新 callId、新 ts），跟着当前那条走的话，屏上「会话保持中 · 9m58s」
   * 到点会跳回「· 2s」——看起来像刚连上。往回跳过所有 `loop_wait` 的 call / result，
   * 撞到第一个别的事件（上一条 user_reply / assistant_message / 工具）就停，那之后才是本次保活。
   */
  const keepAliveSince = (openEv: TaskEvent): number => {
    const openIdx = events.indexOf(openEv);
    let start = openEv.ts;
    for (let i = openIdx - 1; i >= 0; i -= 1) {
      const prev = events[i]!;
      const isLoopHeartbeat =
        (prev.kind === "tool_call" || prev.kind === "tool_result") &&
        getToolName(prev).toLowerCase() === LOOP_WAIT_TOOL_NAME;
      if (!isLoopHeartbeat) break;
      if (prev.kind === "tool_call" && Number.isFinite(prev.ts)) start = prev.ts;
    }
    return start;
  };

  /** 一个还没配上结果的 tool_call 此刻的状态行：子代理 / wait / 其它工具各有各的说法 */
  const runningToolStatus = (ev: TaskEvent): StatusBase => {
    const cid = getCallId(ev);
    const name = getToolName(ev);
    const since = sinceOf(ev);
    // task 子代理特殊文案
    if (name.toLowerCase() === "task") {
      const taskArgs = parseTaskToolArgs(getArgs(ev));
      const detail = taskArgs?.description
        ? clipDetail(taskArgs.description)
        : undefined;
      return busyBase({ label: "子代理工作中", detail, ...since });
    }
    // wait：我们自己的等待工具——不说「正在执行 wait」，直接说「等待中」，
    // 详情是「共 1m0s · 等 CI 跑完」（计划时长 + 原因），已等多久由状态行走字；
    // skippable 让状态行挂「跳过等待」按钮
    if (name.toLowerCase() === WAIT_TOOL_NAME) {
      const summary = waitToolSummary(getArgs(ev));
      return busyBase({
        label: WAIT_STATUS_LABEL,
        detail: summary ? clipDetail(summary) : undefined,
        skippable: true,
        ...since,
      });
    }
    // 连续对话的保活（模型 shell 前台 curl 我们自己的等待接口，落盘前已改名）：
    // 它不是「在等某件外部的事」，而是「会话挂着、等人说话」——说「等待中」会被读成卡住，
    // 所以单开一条文案，并把点它的后果（结束保持）写进按钮。
    if (name.toLowerCase() === LOOP_WAIT_TOOL_NAME) {
      const keepAliveStart = keepAliveSince(ev);
      return busyBase({
        label: LOOP_WAIT_STATUS_LABEL,
        detail: LOOP_WAIT_DETAIL,
        skippable: true,
        skipLabel: "结束保持",
        keepAlive: true,
        // 取这段保活的第一条心跳：否则每 10 分钟续期一次，已保持时长会归零
        ...(Number.isFinite(keepAliveStart) ? { sinceTs: keepAliveStart } : {}),
      });
    }
    const live = cid && liveToolOutputs ? liveToolOutputs[cid] : undefined;
    const detail = live?.trim()
      ? lastLineClipped(live)
      : summarizeToolCallArgs(ev);
    return busyBase({
      label: `正在执行 ${name}`,
      detail,
      ...since,
    });
  };

  /**
   * 还有工具没回来时的状态（没有 = null）。
   * 并行工具 / 子代理里先完成的那个 tool_result 落在尾部时，回扫第一个命中的就是它，
   * 却不代表没活干了——还在跑的那几个才是此刻的真相（V16-02：旧写法说「处理中…」、20s 后改口
   * 「仍在等待 · 260s 暂无新输出」，而另一个子代理明明在跑）。
   * 一个：沿用它自己的说法；多个：「N 个子代理工作中」（全是 task 时，否则「N 个工具并行执行中」）
   * + 最久的那个的起点。都是非 idle（busy）：不挂静默兜底锚、也不被思考实时态盖掉。
   */
  const openCallsStatus = (): StatusBase | null => {
    if (openCalls.length === 0) return null;
    if (openCalls.length === 1) return runningToolStatus(openCalls[0]!);
    const allSubagents = openCalls.every(
      (e) => getToolName(e).toLowerCase() === "task",
    );
    const starts = openCalls.map((e) => e.ts).filter(Number.isFinite);
    return busyBase({
      label: allSubagents
        ? `${openCalls.length} 个子代理工作中`
        : `${openCalls.length} 个工具并行执行中`,
      ...(starts.length > 0 ? { sinceTs: Math.min(...starts) } : {}),
    });
  };

  /** 工具跑完、下一句还没出来（ev = 触发这次判定的 tool_result / 已完成的 tool_call） */
  const waitingAfterTools = (ev: TaskEvent): StatusBase => {
    // 正文已经在流：改口「正在回复…」，别停在「处理中…」
    if (opts?.streaming) return idleBase({ label: "正在回复…" });
    // 前面还有没回来的工具 = 它们才是此刻在干的活（V16-02），不是「先回来的这个在等模型」
    const open = openCallsStatus();
    if (open) return open;
    const since = sinceOf(ev);
    const rawName =
      typeof ev.meta?.name === "string" && ev.meta.name
        ? ev.meta.name
        : toolNameByCallId.get(getCallId(ev));
    if (!rawName) {
      return idleBase({ label: PROCESSING_PLACEHOLDER_LABEL, ...since });
    }
    return idleBase({
      label: analyzingToolLabel(clipDetail(rawName, ANALYZING_NAME_MAX)),
      ...since,
    });
  };

  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;

    // 扫到 user_reply 还没撞上 agent 活动 → 刚发出、等启动。
    // 不带 sinceTs：这一段由列表里的 PendingRow 计时（「已等待 Ns」），状态行不再重复走一遍字。
    // 正文已经在流（assistant_message 要整段说完才落盘，期间事件尾还是 user_reply）：
    // 是在回复、不是在启动——不然正文在屏上一个字一个字出，输入框上方却写着「正在启动…」。
    // 流尾有进度行时可让位（yieldToTail，见 ActiveStatus）：PendingRow / BootStageRow 已经在说同一件事
    if (ev.kind === "user_reply") {
      return opts?.streaming
        ? idleBase({ label: "正在回复…" })
        : idleBase({ label: "正在启动…", yieldToTail: true });
    }

    // task 形态一轮 run 的起点（推进了新 action）：和 user_reply 同理是回扫的终点——
    // 不能越过它去读上一个 action 的尾巴（否则新 action 刚启动就说成「正在分析 shell 的结果」，
    // 上个 action 里没回结果的孤儿 tool_call 也会混进「还在跑的工具」）。
    // 与 user_reply 的区别：推进新 action（点按钮 / advance_next 登记）没有「用户发出去的那句话」可占位——
    // PendingRow 只跟着「发出去、还没落盘的消息」走（chat / task 一视同仁：在 task 里敲回车发消息同样有占位），
    // 推进不走消息通道，所以 action_start 落盘到启动提示落盘之间流尾什么在转的东西都没有——
    // 状态行是唯一的「还在跑」信号（V16-05：页面头部「停止」是唯一的活信号的那个窗口），
    // 所以这里自己带 action_start 的 ts 当起点、状态行走字。
    // 一旦启动提示落盘成纯启动组，流尾就会挂上「准备环境…已等待 Ns」进度行（`__loading__`，起点同样取最近的
    // action_start；两种会话同一条规则）——同一件事不能上下各说一遍，所以也 yieldToTail：
    // 让不让位由调用方看流尾有没有进度行决定（yieldStatusToTail），没有进度行时状态行照常画、照常走字。
    // chat 的事件里不会有 action_start，这条分支对 chat 零影响
    if (ev.kind === "action_start") {
      return opts?.streaming
        ? idleBase({ label: "正在回复…" })
        : idleBase({ label: "正在启动…", yieldToTail: true, ...sinceOf(ev) });
    }

    // 自定义 pi 压缩：字已经在屏上，但 agent_settled 还没到——别继续说「正在回复」
    if (isCompactionInfo(ev)) {
      if (isCompactionRunning(ev)) {
        return busyBase({ label: COMPACTION_RUNNING_LABEL });
      }
      continue;
    }

    // 未配对 tool_call = 当前在跑的工具
    if (ev.kind === "tool_call") {
      const cid = getCallId(ev);
      if (cid && doneCallIds.has(cid)) {
        // 已完成的 tool_call：等下一轮模型（交卷 / 结论 / 下一个工具）
        return waitingAfterTools(ev);
      }
      // 并行的多个还在跑：合并成一句（「N 个子代理工作中」+ 最久的起点），不只点最后一个的名
      if (openCalls.length > 1) return openCallsStatus()!;
      return runningToolStatus(ev);
    }

    // 已完成的 tool_result：等下一轮模型，不是已经在写回复
    if (ev.kind === "tool_result") {
      return waitingAfterTools(ev);
    }

    // ephemeral 增量不参与判定
    if (ev.kind === "tool_output_delta") continue;

    // 已落盘的 thinking = 这一段思考刚结束、下一个事件还没来（紧接着是工具调用 / 正文）。
    // 不带 detail：它的原文就在上面工作过程组的思考行里（折叠摘要），再摘一行放这里是同一句话说两遍。
    // 算「空等」类（idle）：紧跟着又开始新一段思考时，让实时态（带计时）盖掉它；
    // 正文已经在流则改口「正在回复…」——此时正文在屏上、思考早就结束了
    //
    // 但若前面还有没回来的工具（并行工具 / 子代理期间模型又落了一条 thinking / 正文），它们才是此刻在干的活
    // （R3-04，V16-02 同根）：不然返回的是「空等」类、外层挂静默兜底锚，30s 后改口「仍在等待 · N 秒暂无新输出」，
    // 而子代理 / 长 shell 明明在跑。正文在流（streaming）时仍是「正在回复…」——那是真在出字。
    if (ev.kind === "thinking") {
      if (!opts?.streaming) {
        const open = openCallsStatus();
        if (open) return open;
      }
      return idleBase({
        label: opts?.streaming ? "正在回复…" : THINKING_LIVE_LABEL,
      });
    }

    if (ev.kind === "assistant_message") {
      if (!opts?.streaming) {
        const open = openCallsStatus();
        if (open) return open;
      }
      return idleBase({ label: "正在回复…" });
    }

    // error 也算明确活动收尾 → 正在回复（调用方仍在 running 时少见）
    if (ev.kind === "error") {
      return idleBase({ label: "正在回复…" });
    }

    // info / ask_* / 其它 → 继续往前扫
  }

  // 全是 info 之类、没有任何 user/agent 信号
  return idleBase({ label: "正在回复…" });
};

/**
 * 粘性状态行文案（含思考实时态）。
 *
 * `thinkingSince`：这一段实时思考的起点（毫秒时间戳，收到首帧的时刻）——null / undefined = 没在思考。
 * 只要「在思考 + 从何时起」，不要原文：原文在工作过程组的思考行里展示，状态行再带就是上下重复。
 *
 * 为什么需要它：已落盘的 thinking 事件要等整段思考**结束**才有，deriveActiveStatusBase
 * 扫到它时思考已经完了；思考进行中（实测一段可长达 65s）事件流尾部还是 user_reply /
 * tool_result，状态行只能说「正在启动…」「处理中…」，用户以为卡死。
 * 带上起点是为了走字：原文不在这里展示后，「思考中 · 12s」就是状态行里唯一的进度感。
 */
export const deriveActiveStatus = (
  events: readonly TaskEvent[],
  liveToolOutputs?: Record<string, string>,
  opts?: {
    streaming?: boolean;
    thinkingSince?: number | null;
    /**
     * 整个任务最后一条事件的 ts（毫秒）。传了、且这一步有资格走静默兜底时，
     * 返回值多带 `stallSinceTs`（见 ActiveStatus.stallSinceTs）；不传 = 不兜底。
     */
    lastActivityTs?: number;
    /**
     * AI 正在等用户（有一条未答的 ask_user 提问）。是 = 状态行说「等你回答」（V16-01）、不走静默兜底：
     * 此刻事件流不动是因为在等人答，不是在分析、也不是 SDK 里有看不见的等待——
     * 「正在分析 ask_user 的结果」「仍在等待 · 暂无新输出」都会让人以为它卡住了。
     * 正文已经在流（streaming）时不适用，照旧「正在回复…」。
     */
    awaitingUser?: boolean;
  },
): ActiveStatus | null => {
  if (events.length === 0) return null;
  // 等你回答：以调用方传入的「有未答提问」为准（它按全量事件算、切片里不一定还留着提问事件本身）；
  // 起点取切片里最近一条提问的 ts，表达「已经等了多久」，找不到就只显示文案
  if (opts?.awaitingUser && !opts.streaming) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.kind === "ask_user_request") {
        return { label: AWAITING_ASK_LABEL, ...sinceOf(events[i]!) };
      }
    }
    return { label: AWAITING_ASK_LABEL };
  }
  const base = deriveActiveStatusBase(events, liveToolOutputs, opts);
  if (!base) return null;
  const since = opts?.thinkingSince;
  if (since == null) return withStallAnchor(base, opts);
  // 正文已经在流 = 在回复、不是在思考（实时态此时本应已被清掉，这里兜竞态）
  if (opts?.streaming) return base.status;
  // 只盖「空等」类；工具在跑 / 子代理 / 压缩有更具体的信息，不能盖
  if (!base.idle) return base.status;
  // 实时思考中：thinking-delta 在持续来，不算静默——这里不挂 stallSinceTs
  // 脏值（NaN 等）退化成不带计时的「思考中」，别让走字显示 NaNs
  return Number.isFinite(since)
    ? { label: THINKING_LIVE_LABEL, sinceTs: since }
    : { label: THINKING_LIVE_LABEL };
};

/**
 * 给「空等」类状态挂上静默兜底的锚（stallSinceTs）。
 *
 * 有资格 = 空等类（刚启动之外：思考刚结束 / 工具跑完等模型 / 回复刚结束），且没有实时活动在证明「还在动」：
 *   - 正文在流（streaming）：delta 持续来，不算静默；
 *   - 工具在跑 / 子代理 / 压缩（非 idle）：有更具体的信息，也有 liveOutput 自己的走字；
 *   - 「正在启动…」（yieldToTail）：启动阶段由列表里的 PendingRow 计时，不抢；
 *   - 在等用户答题（awaitingUser）：静默是因为等人，不是卡住。
 * 没传 lastActivityTs / 脏值 → 不挂（原样返回，既有断言不受影响）。
 */
const withStallAnchor = (
  base: StatusBase,
  opts?: { streaming?: boolean; lastActivityTs?: number; awaitingUser?: boolean },
): ActiveStatus => {
  const ts = opts?.lastActivityTs;
  const eligible =
    base.idle &&
    !opts?.streaming &&
    !opts?.awaitingUser &&
    !base.status.yieldToTail &&
    ts !== undefined &&
    Number.isFinite(ts) &&
    ts > 0;
  return eligible ? { ...base.status, stallSinceTs: ts } : base.status;
};
