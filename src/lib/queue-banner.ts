/**
 * chat 排队条的判定逻辑（纯函数、无 React；第三轮 review R6-01 / D7-02 / V14-05）
 *
 * 组件的 effect / 事件在 node 测试环境跑不起来，决策抽到这里写行为级单测，
 * 组件只负责接线（tests/queue-banner.test.ts）。
 */
import { shouldHideLocalPlaceholder } from "./chat-pending-reconcile";
import { isImeComposing, type ImeEventLike } from "./ime";
import { isCursorProvider } from "./types";

/**
 * 排队「从无到有」：上一拍没有、这一拍有。
 * 队内 1→2 不重复弹（不打断用户正在做的编辑），N→0 更不弹。
 */
export const shouldAutoOpenQueue = (prev: number, next: number): boolean =>
  prev <= 0 && next > 0;

/**
 * 一次 ledger 投影要不要触发排队条「自动弹开」。
 *
 * - `live`：订阅到的实时 dispatch（用户刚发了一条排队消息 / SSE 推来的占位）——看「从无到有」；
 * - `restore`：进入 / 切回会话时从模块级 ledger 恢复。这里的 0→N 只是「我刚挂上来、读到了本来就有的排队」，
 *   不是用户此刻的动作，弹开会抢走 composer 的自动聚焦（第二轮 review N1），永不弹。
 *
 * 为什么不能靠挂载时机区分：排队条要常驻挂载（0 条返回 null，R6-01）——条件挂载时「挂上来就是 N」天然规避了
 * restore，却也让「从无到有」永远不可达（prev 初值 = 挂载时条数）。常驻挂载后必须由调用方显式说清来源。
 */
export const queueAutoOpenOnProjection = (args: {
  source: "live" | "restore";
  prev: number;
  next: number;
}): boolean => args.source === "live" && shouldAutoOpenQueue(args.prev, args.next);

/**
 * 订阅到的实时 dispatch 之后的 autoOpenTick（chat-view 的 onLedgerLive 调它）：
 * prev / next = 这次 dispatch 前后「未落盘的本地占位数」；「从无到有」才 +1，组件只认 tick 的变化。
 * 抽成纯函数是为了能在 node 里连真实 ledger 一起测（组件的 effect 跑不起来）。
 */
export const nextQueueAutoOpenTick = (tick: number, prev: number, next: number): number =>
  queueAutoOpenOnProjection({ source: "live", prev, next }) ? tick + 1 : tick;

/**
 * 服务端重建的占位（Q6-01）：刷新 / 新窗口 / 重启后，bootstrap 的 `queue_state` + `operationSnapshot`
 * 在空 ledger 里重建「别处已排上的队」，占位没有 payload 指纹（`payloadFingerprint:""`——服务端快照不带指纹）；
 * 本窗口真实发出的排队消息（`register`）恒有指纹。重建不是用户此刻的动作，不能当「从无到有」弹开面板。
 */
export const isServerRebuiltPlaceholder = (p: { payloadFingerprint?: string }): boolean =>
  !p.payloadFingerprint;

/**
 * 订阅到的实时 dispatch 前后各一份 pending 占位列表 → 新的 autoOpenTick（chat-view 的 onLedgerLive 调它）。
 *
 * - `prev` 数**所有**未落盘占位（含重建的）：队里本来就有排队（哪怕是重建来的）时，用户再发一条不算「从无到有」，不重复弹；
 * - `next` 只数**本窗口实时登记**的占位（排除服务端重建的）：首次从服务端同步 / 回放账本得到的 N>0 不弹——
 *   只有本窗口实时 dispatch 出来的 0→N 才弹（HANDOFF「只在实时 0→N 才弹开」的真实含义）。
 */
export const nextQueueAutoOpenTickForPending = (
  tick: number,
  prevPending: readonly ({ payloadFingerprint?: string } & Parameters<
    typeof shouldHideLocalPlaceholder
  >[0])[],
  nextPending: readonly ({ payloadFingerprint?: string } & Parameters<
    typeof shouldHideLocalPlaceholder
  >[0])[],
): number => {
  const prevCount = prevPending.filter((p) => !shouldHideLocalPlaceholder(p)).length;
  const nextLive = nextPending.filter(
    (p) => !shouldHideLocalPlaceholder(p) && !isServerRebuiltPlaceholder(p),
  ).length;
  return nextQueueAutoOpenTick(tick, prevCount, nextLive);
};

/**
 * 条上显示的排队条数。run 没在跑 = 0（占位只是刚发出的在途，不是排队）；
 * ledger 没有占位（null）= 0。条数为 0 时组件返回 null。
 */
export const effectiveQueueCount = (args: {
  runActive: boolean;
  queuedCount: number | null;
}): number =>
  args.runActive && args.queuedCount != null && args.queuedCount > 0
    ? args.queuedCount
    : 0;

// ───────────── 立即发送：会不会打断 ─────────────

/**
 * 「立即发送」的两种落地方式（服务端 sendQueuedChatMessageNow / sendQueuedTalkMessageNow 同口径）：
 * - steer：插进正在跑的这一轮，AI 当前步骤结束后读到，不中断；
 * - interrupt：先停止正在进行的回复，再用这条消息重新开始（其余排队消息服务端会放回队列）。
 */
export type SendNowMode = "steer" | "interrupt";

/**
 * 按会话绑定的 provider 预判。服务端 `canSteerChatRun` / `canSteerTaskRun`：有会话、run 在消费、拿得到本轮 run 句柄
 * 且它带 steer——只有 Cursor 本地 run 带；自定义 HTTP provider（pi 自研后端）没有，一律打断重发。
 * 「冷启动占位 / 刚收尾的空窗 / task 自动重连的退避期」这类瞬时情形客户端看不到，预判不了——偏差只会是「说会插话、实际打断」，
 * 窗口是秒级（重连退避期最长约 30 秒，详见 {@link sendNowCopyFor}），且此时排队条本来就在 run 进行中才出现。
 */
export const predictSendNowMode = (providerId: string | undefined): SendNowMode =>
  isCursorProvider(providerId) ? "steer" : "interrupt";

export interface SendNowCopy {
  /** 按钮 hover 提示 */
  tooltip: string;
  /** 需要确认时的对话框文案；null = 直接发 */
  confirm: { title: string; description: string; confirmLabel: string } | null;
}

export const sendNowCopy = (mode: SendNowMode): SendNowCopy =>
  mode === "steer"
    ? {
        tooltip: "立即发送（插话给正在工作的 AI，不中断它）",
        confirm: null,
      }
    : {
        tooltip: "立即发送（会先停止 AI 正在进行的回复，再用这条重新开始）",
        confirm: {
          title: "立即发送这条？",
          description:
            "当前模型不支持中途插话：会先停止 AI 正在进行的这一轮回复，再用这条消息重新开始。其余排队消息会保留、之后依次发送。",
          confirmLabel: "停止并发送",
        },
      };

/** agent 没在跑时的文案：这条本来就会在 1 秒内被送出，「立即发送」只是不等那一拍，没有插话也没有打断、不用确认 */
const IDLE_SEND_NOW_COPY: SendNowCopy = { tooltip: "立即发送", confirm: null };

/**
 * 「打断重发」落在 task 的 action 上时的文案（chat 的 {@link sendNowCopy}("interrupt") 说的是「一轮回复」）：
 * - `runActive`（agent 正在跑）：服务端会先中断这一轮再发这条，要先确认、如实说明后果——
 *   task 比 chat 多一层 action 容器，打断的是当前 action 的运行，agent 正在改代码 / 写产物时可能留下半成品
 *   （与「停止当前 action？」确认框同一口径、同一句话，见 lib/stop-copy 的 stopConfirmDescription）；
 *   中断后用这条消息继续本步（注入端走唤醒续跑）。不写「当前模型不支持中途插话」：task 里会走到这里的
 *   不只是 provider 不支持（群属主的话也只能打断重发），不能把原因说死；
 * - 没在跑：同 {@link IDLE_SEND_NOW_COPY}。
 * 其余排队消息两种情形下都会保留、之后依次发送（服务端在 stop 之前把它们救出来再放回）。
 */
export const taskSendNowCopy = (runActive: boolean): SendNowCopy =>
  runActive
    ? {
        tooltip: "立即发送（会先中断 AI 正在进行的这一轮，再用这条继续）",
        confirm: {
          title: "立即发送这条？",
          description:
            "会先中断正在跑的 agent（如果它正在改代码、可能留下半成品），再用这条消息继续本步。其余排队消息会保留、之后依次发送。",
          confirmLabel: "停止并发送",
        },
      }
    : IDLE_SEND_NOW_COPY;

/**
 * 某条排队消息「立即发送」的文案——排队条两个适配器（chat / task）的统一入口。
 *
 * 两种形态走同一套判法，差异只由入参表达（共享层不按形态分叉）：
 * 1. agent 没在跑（`runActive` 为假）：这条本来就会在一拍内送出，既不插话也不打断——「立即发送」，不用确认；
 * 2. 能插话：这条消息本身能插话（`steerable` 缺省 = 能）、且按 provider 预判走 steer（只有 Cursor 本地 run 带 run.steer）——
 *    「插话、不中断」，不用确认；
 * 3. 其余 = 打断重发，先确认。打断的是什么由 `interrupts` 说清：chat 是「一轮回复」，task 是「action 的运行」
 *    （正在改代码 / 写产物时会留半成品，见 {@link taskSendNowCopy}）。
 *
 * 预判与服务端实际不一致的窗口：客户端看不到「问一问 run / 等收尾窗口 / 自动重连的退避期 / 刚收尾的空窗」这类瞬时情形——
 * 偏差只会是「说会插话、实际没插话」。多数是服务端等它收尾再发、或此刻没有在改代码的 run 可打断（问一问 run）；
 * 另有两个瞬间走的是「回 busy → 停止 → 再发」，**确实会停止**：task 自动重连的退避期（约 2–30 秒：旧 record 还在、
 * action 仍是 running，但那条 run 已死、没法 steer），和 run 刚收尾的空窗（流已结束、句柄已摘，action 还没落终态）——
 * 停掉重连 / 把还没落终态的 action 标成已取消，再用这条消息起新 run，而按钮预告的是「插话、不中断」且免确认。
 * 这两个瞬间都没有活着的 run 可打断（打断不到正在改代码的 agent），只是文案说轻了。
 * （显式选了模型的消息不在此列：快照带 `hasForceModel`，预判与服务端同源。）
 */
export const sendNowCopyFor = (p: {
  /** 会话绑定的 provider（预判能不能插话） */
  provider?: string;
  /** agent 当前是不是正在跑。chat 的排队条本来就只在 run 进行中才出现（effectiveQueueCount），传 true */
  runActive: boolean;
  /** 这一条消息本身能不能插话；缺省 = 能。task 里群属主的话、显式选了模型的话不能插话（见 lib/talk-queue 的 canSteerTalkQueueItem） */
  steerable?: boolean;
  /** 打断重发时停掉的是什么：`reply`（chat 的一轮回复，缺省）/ `action`（task 的 action 运行） */
  interrupts?: "reply" | "action";
}): SendNowCopy => {
  if (!p.runActive) return IDLE_SEND_NOW_COPY;
  if (p.steerable !== false && predictSendNowMode(p.provider) === "steer") {
    return sendNowCopy("steer");
  }
  return p.interrupts === "action" ? taskSendNowCopy(true) : sendNowCopy("interrupt");
};

// ───────────── 行内编辑的快捷键 ─────────────

/** 键盘事件的最小形状（React 合成事件 / 原生事件 / 测试最小对象都能直接传；IME 口径同 lib/ime） */
export interface QueueEditKeyInput extends ImeEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
}

export interface QueueEditKeyAction {
  type: "save" | "cancel";
  preventDefault: boolean;
  /** 拦住冒泡：Esc 只退出编辑，不能再冒到弹层的 Esc 关闭（先退出编辑、再按一次才关弹层，V14-05） */
  stopPropagation: boolean;
}

/**
 * 行内编辑保存前的校验：返回要提交的文本；null = 不提交（静默忽略）。
 * 纯文字条清空了不提交（空消息发不出去，chat 口径一直是静默忽略）；
 * 带图片 / 文件的条允许清空文字（只剩附件也能发，服务端同口径放行）。
 */
export const queueEditDraftToSave = (draft: string, allowEmpty: boolean): string | null => {
  const text = draft.trim();
  return text || allowEmpty ? text : null;
};

export const queueEditKeyAction = (e: QueueEditKeyInput): QueueEditKeyAction | null => {
  // 输入法组合输入中的 Enter / Esc（选词 / 取消候选）归输入法，不归编辑框
  if (isImeComposing(e)) return null;
  if (e.key === "Escape") {
    return { type: "cancel", preventDefault: true, stopPropagation: true };
  }
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    return { type: "save", preventDefault: true, stopPropagation: false };
  }
  return null;
};

/** 「等消息送进队列」的复拉间隔 / 最多复拉次数（共约 6.4 秒；超过就当它真的不在队里了） */
export const QUEUE_ARRIVAL_RETRY_MS = 800;
export const QUEUE_ARRIVAL_RETRY_MAX = 8;

/**
 * 面板拉到的服务端队列是空的，但条上的数（本地账）还大于 0：是「还没送进来」还是「已经没了」？
 *
 * 条上的数在发送的**一瞬间**就加上了（本地先登记「排队中」），而服务端要等这条的请求走完受理前的步骤
 * （存图 / 读浏览器操作摘要 / 等堆水位……）才入队。这几百毫秒到几秒里点开面板，拉到的就是空队——
 * 直接写「队列已空（可能刚被发出或删除）」会让人以为消息丢了。所以这种情形先说「正在送进队列」并短间隔复拉几次，
 * 复拉耗尽仍是空（真被发出 / 删除 / 是幽灵占位）才落回「队列已空」。
 *
 * 只在 fetch 模式（chat）：task 的面板条目就是实时快照，空了就是空了。
 */
export const shouldWaitForQueueArrival = (args: {
  fetchMode: boolean;
  open: boolean;
  /** 拉取失败是另一回事（有自己的文案） */
  loadError: boolean;
  /** 最近一次拉到的条数；null = 还没拉到 */
  fetchedCount: number | null;
  /** 条上显示的数（本地账） */
  queuedCount: number;
  /** 已经复拉了几次 */
  retries: number;
}): boolean =>
  args.fetchMode &&
  args.open &&
  !args.loadError &&
  args.fetchedCount === 0 &&
  args.queuedCount > 0 &&
  args.retries < QUEUE_ARRIVAL_RETRY_MAX;
