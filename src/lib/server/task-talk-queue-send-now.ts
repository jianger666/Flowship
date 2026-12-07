/**
 * task 模式排队消息「立即发送」server 编排（对齐 chat 的 chat-queue-send-now：能插话就插话，不能才打断重发）
 *
 * 两条路径：
 * - **插话（steer，不停止）**：属主自己输入条的消息（`app` 来源）、action 正在跑、这一轮是 Cursor 本地 run、
 *   没有未答提问、不在等审阅窗口 → 把消息直接塞进当前这一轮（`run.steer`），不停止、不起新 run。
 *   判定都在注入链里（task-question-inject 的 `steerIfBusy`），这里只是「带上插话的意愿」；
 * - **打断重发**：其余情况（群属主的消息、pi 等没有 steer 的后端、问一问 run、有未答提问……）仍是旧路径：
 *   先注入、注入回 busy 才停当前这一轮再发。
 * 群属主（`group_owner`）的消息不插话：它的回答要按「这一轮的回群登记」投到群里，塞进别人那一轮的话回不了群。
 *
 * 流程：
 * 1. 同步取出目标条 + 把 stop 会清掉的来源（app）的**其余排队救出来**（进暂存区、快照里仍显示并标 held，
 *    条数不跳变），并占住该任务的 drain 锁（{@link beginTalkQueueSendNow}）。必须在 stop 之前取：
 *    stop 的清队会把 app 来源整队清掉；
 * 2. **先直接注入**（与 drain 重放同一套选项；app 来源额外带 `steerIfBusy`）。任务空闲 / 在等收尾 / 有未答提问 /
 *    action 运行中能插话时这一步就成功，**不用停任何东西**；
 * 3. 注入回「agent 还在跑」（task_busy）才 stopTaskAgent，再注入一次（与用户手动「停止 → 再发一句」同一条链路：
 *    action 被标 cancelled、会话关闭，注入端走唤醒续跑）。这一次不再带插话意愿；
 * 4. 无论成败，finally 里把没送出去的（目标条放回队首）+ 救出来的其余条放回队列（{@link endTalkQueueSendNow}）。
 *
 * 插话是**异步落定**的：steer 要等这一轮真正收下才结束（主 AI 卡在长工具里能挂很久），HTTP 在 steer 发出、
 * 气泡落盘后就回 200。之后由 {@link watchSteer} 在后台收尾——没送达（run 刚好结束 / SDK 要求当后续消息 / 被系统换掉）
 * 就排回队首重放（至少一次，宁可偶尔重复也不丢；重放不再写第二个气泡）；用户停了就作废（落「未送达」卡，
 * 气泡已经在对话里了、不能让它不明不白地悬着）；等满总期限没落定就向用户说明、不重发。
 *
 * 撞上**别人**发起的 stop（注入回 phase=stopping）：app 来源的条目按 stop 的清队语义处理——不放回、落「未送达」卡；
 * 群来源（group_owner）照常放回，stop 结束后送达。注入没来得及回 stopping、编排结束时才发现别人刚点过停止
 * （世代号变了 / 正处在 stop·删除·归档的收尾窗口，比如插话刚因用户停止而作废、HTTP 仍回 200）同样处理——
 * 暂存区里的 app 来源条目躲过了那次 stop 的清队，原样放回会在停止之后被重放成一次意外的新 run。
 * 归档（finalizing）按停止算（评审 r56 P3-1；此前按「重开」那样原样放回）：它的清队 `clearTalkQueue(taskId)`（task-runner）不带 onlySources——**整队清、群来源也在内**，
 * 而且是**静默**的、不落卡；从占住 finalizing 到 revokeTaskOps / 清队之间还隔着一次真正的 await（取消定时 `cancelSchedulesWithNotice`，要写盘；
 * 关浏览器会话 `closeBrowserSession` 是同步 void，不算），这段窗口比看上去长——窗口内放回的 app 条目不是随后被那次清队静默清掉（既没发出也没提示），
 * 就是清队已经跑完、残留到取消归档之后被重放。所以这里替它落那张「未送达」卡（卡上写「已停止」对归档不算贴切，但至少让用户知道有几条没发出去）。
 * 群来源条目照放回（stop 本来就不清它们，这里与别人的停止同口径）；它们在归档里同样会被整队静默清掉，那是归档清队本身的既有行为，这里不替它们落卡（评审 r57 P3-1）。
 * finalizing 只有归档（要清隔离工作区的任务）会占——`beginChatLifecycle(…, "finalizing")` 全仓只有 task-runner 一处；
 * 重开（reopening）既不 revoke 也不清队，放回的条目留在队里照常等下一轮。
 * 这类「别人的停止」另有两道前置复查：等 drain 锁的轮询结束、刚拿到暂存时（停止 / 删除 → 原样放回、不往下走，让它们自己的清队去处理并落它们的卡；
 * 归档 → 如上落卡；重开 → 原样放回），以及我们自己要调 stop 之前（别人已经停过了 / 在删除 / 在归档 → 不再自己调 stop，免得与那次合并后
 * 把「别人的停止」当成自己的吞掉、再把这条发出去；任务在重开收尾 → 同样不自己调 stop，但那不是停止：原样放回、回 409，不落「已停止」卡）。
 * 反过来，我们自己调的 stop（含它抛错）不算别人的停止：它之后（无论成败）世代号重取，抛错时条目全部放回。
 */

import { getChatLifecycle } from "@/lib/server/chat-gate";
import { errorResponse } from "@/lib/server/route-helpers";
import { STEER_TOTAL_TIMEOUT_MS } from "@/lib/server/steer-race";
import { stopTaskAgent } from "@/lib/server/stop-task";
import {
  TASK_INJECT_BUSY_CODE,
} from "@/lib/server/task-inject-shared";
import { getTaskOpGeneration } from "@/lib/server/task-op";
import { getTask } from "@/lib/server/task-fs";
import {
  forgetTaskQuestionDelivered,
  handleTaskQuestionInject,
  lifecycleBlockedResponse,
  type SteerSettleInfo,
  type TaskQuestionInjectOptions,
} from "@/lib/server/task-question-inject";
import type { SteerTaskResult } from "@/lib/server/task-steer";
import { writeEventAndPublish } from "@/lib/server/task-stream";
import {
  beginTalkQueueSendNow,
  buildReplayOptions,
  classifyReplayConflict,
  endTalkQueueSendNow,
  isStopClearedTalkSource,
  noticeTalkQueueSendNowDropped,
  requeueSteeredTalkItem,
  type TalkQueueStoredItem,
} from "@/lib/server/task-talk-queue";
import {
  bodyHasForceModel,
  canSteerTalkQueueItem,
  TALK_QUEUE_GONE_CODE,
} from "@/lib/talk-queue";
import type { ChatLifecyclePhase } from "@/lib/server/chat-gate";
import type { Task } from "@/lib/types";

/** drain 锁被占（定时 drain 正在重放另一条）时，最多等多久再放弃；一次 drain 在忙时只占几十毫秒的读盘 */
export const TALK_SEND_NOW_LOCK_WAIT_MS = 3000;
const LOCK_POLL_MS = 50;

export interface TalkSendNowDeps {
  getTask: (id: string) => Promise<Task | null>;
  inject: (
    id: string,
    rawBody: unknown,
    options: TaskQuestionInjectOptions,
  ) => Promise<Response>;
  stop: (task: Task) => Promise<unknown>;
  getLifecycle: (id: string) => ChatLifecyclePhase | null;
  sleep: (ms: number) => Promise<void>;
  /** 撤销「已送达」登记（插话没送达要排回队首重放，见 forgetTaskQuestionDelivered）；缺省用真实实现 */
  forgetDelivered?: (taskId: string, rawBody: unknown) => void;
  /** 把没送达的插话排回队首（见 requeueSteeredTalkItem）；`opts.browserNote` = 注入时取走的浏览器摘要，随条目重放；缺省用真实实现 */
  requeueSteered?: (
    taskId: string,
    item: TalkQueueStoredItem,
    opts?: { browserNote?: string | null },
  ) => boolean;
  /** 插话等满总期限仍没落定：向用户说明（info 事件）；缺省写进事件流 */
  noteSteerTimeout?: (taskId: string) => Promise<void>;
  /** 插话没送达、用户又停了：这条作废，向用户说明（「未送达」卡，同 stop 清队）；缺省落 noticeTalkQueueSendNowDropped */
  noteSteerCancelled?: (taskId: string, item: TalkQueueStoredItem) => Promise<void>;
  /**
   * 任务的 stop / DELETE 世代号（stop 的第一步 revokeTaskOps 会 bump）；缺省读真实的 getTaskOpGeneration。
   * 用来发现「编排期间别人点了停止」：暂存区里的 app 来源条目躲过了那次 stop 的清队，收尾时不能原样放回（见 finally）
   */
  getOpGen?: (id: string) => number;
}

const STEER_TIMEOUT_NOTICE = (): string =>
  `一条插话等了 ${Math.max(1, Math.round(STEER_TOTAL_TIMEOUT_MS / 60_000))} 分钟仍没被这一轮收下，按失败处理（没有重发）；` +
  "若 AI 稍后仍读到它，会按这条插话继续，不想要可以停止本轮";

const defaultDeps: TalkSendNowDeps = {
  getTask: (id) => getTask(id),
  inject: (id, rawBody, options) => handleTaskQuestionInject(id, rawBody, options),
  stop: (task) => stopTaskAgent(task),
  getLifecycle: (id) => getChatLifecycle(id),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // 这几个都包成箭头函数（调用时才读 import）：不少测试用工厂 mock 掉 task-question-inject / task-stream，
  // 模块求值阶段就去读没给的导出会直接抛
  forgetDelivered: (taskId, rawBody) => forgetTaskQuestionDelivered(taskId, rawBody),
  requeueSteered: (taskId, item, opts) => requeueSteeredTalkItem(taskId, item, opts),
  noteSteerTimeout: async (taskId) => {
    await writeEventAndPublish(taskId, { kind: "info", text: STEER_TIMEOUT_NOTICE() });
  },
  noteSteerCancelled: (taskId, item) => noticeTalkQueueSendNowDropped(taskId, [item]),
  getOpGen: (id) => getTaskOpGeneration(id),
};

/**
 * 「别人的停止」类的收尾相位：停止 / 删除 / 归档（评审 r56 P3-1）。重开（reopening）不在此列——它既不 revoke 也不清队。
 * 归档的清队静默、不落卡，所以由这里（而不是等它的清队）替暂存区里躲过清队的 app 条目落「未送达」卡。
 */
const isStopLikePhase = (phase: ChatLifecyclePhase | null): boolean =>
  phase === "stopping" || phase === "deleting" || phase === "finalizing";

const goneResponse = (): Response =>
  errorResponse("这条消息已经送出或被移除", 409, { code: TALK_QUEUE_GONE_CODE });

/**
 * 「未送达」卡落盘：尽力而为。调用时队列已经放回 / 消息已经送达，卡片写失败（正常实现内部已吞错，这里是兜底）
 * 不能让整个请求抛出去——已经成功的 200 会被调用方当成没发出去、放回队里重复送。
 */
const noticeDroppedBestEffort = async (
  taskId: string,
  items: readonly TalkQueueStoredItem[],
): Promise<void> => {
  try {
    await noticeTalkQueueSendNowDropped(taskId, items);
  } catch (err) {
    console.warn(`[task-talk-queue-send-now] 「未送达」卡落盘失败 task=${taskId}:`, err);
  }
};

const okResponse = (itemId: string, steered: boolean): Response =>
  new Response(JSON.stringify({ ok: true, itemId, ...(steered ? { steered: true } : {}) }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/**
 * 插话落定后的后台收尾（HTTP 早已回了 200，所以这里不能抛、也不能让人等）：
 * - `delivered`：这一轮收下了，没别的事；
 * - `followup`：没送达、用户也没停——排回队首重放。**先撤销「已送达」登记**：重放带同一个 clientItemId，
 *   不撤销会被已送达表当成重复挡掉、这条消息就丢了。注入时取走的浏览器活动摘要（取走即标记已读）随条目带回，
 *   免得 agent 永远看不到它；排回前再判一次用户是不是在「落定 → 这里」之间点了停止（`info.isStale`），
 *   点了就按作废处理，不能在停止之后把消息又重放出来；
 * - `cancelled`：用户停了 / 任务被删，作废（与 stop 的清队语义一致：app 来源的不再送）。气泡早已在对话里了，
 *   所以落一张「未送达」卡（可「放回输入框」），不能让用户看着一条发出去的消息既没回应也没提示；
 * - `timeout`：等满总期限仍没落定——既没确认送达也没确认失败，不重发（稍后仍可能被收下，重发会变两条），向用户说明。
 */
const watchSteer = (
  taskId: string,
  item: TalkQueueStoredItem,
  settled: Promise<SteerTaskResult>,
  deps: TalkSendNowDeps,
  info?: SteerSettleInfo,
): void => {
  const forget = deps.forgetDelivered ?? defaultDeps.forgetDelivered!;
  const requeue = deps.requeueSteered ?? defaultDeps.requeueSteered!;
  const noteTimeout = deps.noteSteerTimeout ?? defaultDeps.noteSteerTimeout!;
  const noteCancelled = deps.noteSteerCancelled ?? defaultDeps.noteSteerCancelled!;
  void settled
    .then(async (result) => {
      if (result === "followup" && !info?.isStale()) {
        forget(taskId, item.rawBody);
        if (!requeue(taskId, item, { browserNote: info?.browserNote })) {
          // 任务正在收尾（lifecycle 非空）排不回去：气泡已经在对话里了，不能悄悄丢——与作废同样落一张「未送达」卡。
          // （上面 isStale 已含 lifecycle 判断，生产里基本走不到这里；留着是让「排不回去」这条路径不会静默）
          console.warn(
            `[task-talk-queue-send-now] 插话没送达、但任务正在收尾，不再排回 task=${taskId} item=${item.itemId}`,
          );
          await noteCancelled(taskId, item);
        }
      } else if (result === "cancelled" || result === "followup") {
        // followup 走到这里 = 落定后用户又停了（见上），与 cancelled 同样处理
        await noteCancelled(taskId, item);
      } else if (result === "timeout") {
        await noteTimeout(taskId);
      }
    })
    .catch((err: unknown) => {
      console.warn(
        `[task-talk-queue-send-now] 插话收尾失败 task=${taskId} item=${item.itemId}:`,
        err,
      );
    });
};

/**
 * 「立即发送」完整编排。返回：
 * - 200 `{ ok, itemId }`：已送出（可能没停任何东西）；插话（`steered: true`）时是「已发出、气泡已落盘」，是否被这一轮收下在后台落定；
 * - 409 `code: queue_item_gone`：这条已不在队里（已被 drain 送出 / 被删 / 正在送出）——客户端静默对齐列表；
 * - 其余：注入端的原样错误（目标条已放回队首，其余已放回），客户端弹出原因。
 */
export const sendQueuedTalkMessageNow = async (
  taskId: string,
  itemId: string,
  deps: TalkSendNowDeps = defaultDeps,
): Promise<Response> => {
  const trimmedId = typeof itemId === "string" ? itemId.trim() : "";
  if (!trimmedId) return errorResponse("itemId 必须是非空字符串");

  const task = await deps.getTask(taskId);
  if (!task) return errorResponse("not_found", 404);
  if (task.mode === "chat") {
    return errorResponse("chat 任务的排队走 chat-queue、本路由仅服务 task 模式", 409);
  }
  // 收尾窗口里别动队列：begin 会改队列、finally 再放回，纯属无谓的快照抖动
  const life = deps.getLifecycle(taskId);
  if (life !== null) return lifecycleBlockedResponse(life);

  // 拿 drain 锁：定时 drain 在任务忙时每秒读一次 meta、占锁几十毫秒；撞上了就短等，别让用户为这点巧合重点
  const deadline = Date.now() + TALK_SEND_NOW_LOCK_WAIT_MS;
  let begun = beginTalkQueueSendNow(taskId, trimmedId);
  while (!begun.ok && begun.reason === "drain_busy" && Date.now() < deadline) {
    await deps.sleep(LOCK_POLL_MS);
    begun = beginTalkQueueSendNow(taskId, trimmedId);
  }
  if (!begun.ok) {
    if (begun.reason === "gone") return goneResponse();
    if (begun.reason === "not_allowed") {
      return errorResponse("这类排队消息不支持立即发送", 400);
    }
    return errorResponse("上一条排队消息正在送出、请稍后再点", 409, {
      code: TASK_INJECT_BUSY_CODE,
    });
  }

  const { item, rest } = begun;
  // 开头那次 lifecycle 检查在上面等 drain 锁的轮询（最久 3 秒）之前：期间别人可能刚点了停止 / 删除 / 归档。
  // begin 若恰好夹在那次 stop 的 revoke 与清队之间，刚救进暂存区的 app 来源条目就躲过了它的清队（暂存区不在 queues 里）。
  // 所以成功拿到之后再复查一次：不往下注入。停止 / 删除：原样放回、让对方的清队去处理（app 来源的由它清 + 落「已停止，N 条未送达」卡，群来源它本就保留）；
  // 归档：它的清队整队静默清（不分来源、不落卡），放回去的 app 条目要么被它静默清掉、要么清队已跑完而残留——所以这里替它落「未送达」卡；群来源照放回
  // （与别人的停止同口径；它们随归档整队清掉是归档自己的既有行为，不替它们落卡，评审 r56 P3-1 / r57 P3-1）；
  // 重开：原样放回。此刻放回是安全的：lifecycle 非空时入队被同一道闸挡着，暂存区里的一定是它之前就排着的条目
  const lifeAfterBegin = deps.getLifecycle(taskId);
  if (lifeAfterBegin !== null) {
    if (lifeAfterBegin === "finalizing") {
      const dropped = [item, ...rest].filter((e) => isStopClearedTalkSource(e.source));
      endTalkQueueSendNow(taskId, {
        putBack: isStopClearedTalkSource(item.source) ? undefined : item,
        rest: rest.filter((e) => !isStopClearedTalkSource(e.source)),
      });
      if (dropped.length > 0) await noticeDroppedBestEffort(taskId, dropped);
      return lifecycleBlockedResponse(lifeAfterBegin);
    }
    endTalkQueueSendNow(taskId, { putBack: item, rest });
    return lifecycleBlockedResponse(lifeAfterBegin);
  }
  const getOpGen = deps.getOpGen ?? defaultDeps.getOpGen!;
  // stop / DELETE 世代号：在「暂存之后」才取——只覆盖暂存之后发生的停止（暂存之前的停止，清队已经把当时队里的 app 条目清掉了）。
  // 我们自己为打断重发调的那次 stop 也会 bump，所以它之后要重取（见下）；收尾时据此发现「别人点了停止」（见 finally）
  let opGen = getOpGen(taskId);
  // 放回名单：默认全放回；确认送出 / 被 stop 语义清掉的从这里摘
  let putBack: TalkQueueStoredItem | undefined = item;
  let restToPutBack: readonly TalkQueueStoredItem[] = rest;
  try {
    // 注入链真的走了插话分支才会把落定的 promise（和收尾要用的信息）交过来（用盒子装：闭包里赋值，流分析看不到）
    const steerBox: { settled?: Promise<SteerTaskResult>; info?: SteerSettleInfo } = {};
    const attempt = (steer: boolean): Promise<Response> =>
      deps.inject(taskId, item.rawBody, {
        ...buildReplayOptions(item),
        ...(steer
          ? {
              steerIfBusy: {
                onSettled: (settled: Promise<SteerTaskResult>, info?: SteerSettleInfo) => {
                  steerBox.settled = settled;
                  steerBox.info = info;
                },
              },
            }
          : {}),
      });
    // 能不能插话：来源 + 有没有显式换模型。口径与客户端排队条的文案预判同源（lib/talk-queue 的 canSteerTalkQueueItem，
    // 快照里的 hasForceModel 就是这里算的同一个判据）
    const steerable = canSteerTalkQueueItem({
      source: item.source,
      ...(bodyHasForceModel(item.rawBody) ? { hasForceModel: true as const } : {}),
    });

    let res = await attempt(steerable);
    if (res.ok) {
      putBack = undefined;
      if (steerBox.settled) watchSteer(taskId, item, steerBox.settled, deps, steerBox.info);
      return okResponse(item.itemId, steerBox.settled !== undefined);
    }

    let conflict = await classifyReplayConflict(res);
    if (conflict === "busy") {
      // 不能插话（或插话条件不满足）而 agent 真在跑：停掉它再发（与手动「停止 → 再发一句」同链路）
      const fresh = await deps.getTask(taskId);
      if (!fresh) return errorResponse("not_found", 404);
      // 调 stop 之前先看一眼：从暂存到现在（注入 + 读任务，可能几百毫秒）别人若已经点了停止（世代号变了）或任务正处在
      // 停止 / 删除的收尾，就不再自己调 stop——stop 会与那次合并，随后我们把世代号重取成新值，
      // 「别人点了停止」就被吞掉，紧接着的再注入还会在停止之后把这条当新消息发出去。按「撞上别人的停止」处理（下面同一个分支）。
      // 归档（finalizing）按停止算（评审 r56 P3-1）：它的清队是静默的、不落卡，而占住 finalizing 到 revokeTaskOps / 清队之间隔着一次取消定时的写盘 await——
      // 放回去的 app 条目要么被它静默清掉、要么清队已跑完而残留到取消归档之后被重放，所以与别人的停止同判：不自己调 stop、app 条目不放回、落卡。
      // 重开（reopening）不是停止（评审 r46 P3-1）：同样不自己调 stop（会与那次收尾撞车），但不丢条目、不落「已停止」卡——重开不 revoke 也不清队，
      // 原样放回、留在队里（与开头那次 lifecycle 检查同口径）
      const lifeBeforeStop = deps.getLifecycle(taskId);
      const stoppedByOthers = isStopLikePhase(lifeBeforeStop) || getOpGen(taskId) !== opGen;
      if (stoppedByOthers) {
        res = lifecycleBlockedResponse(lifeBeforeStop ?? "stopping");
        conflict = "stopping";
      } else if (lifeBeforeStop !== null) {
        res = lifecycleBlockedResponse(lifeBeforeStop);
      } else {
        try {
          await deps.stop(fresh);
        } finally {
          // 这次 stop 是我们自己调的（暂存区里的其余条目正是为躲它才救出来的），不算「别人点了停止」：世代号重取。
          // 抛错时也要重取——stopTaskAgent 的第一步 revokeTaskOps 在所有可能抛错的 await 之前，世代号早已 bump；
          // 不重取的话收尾会把「我们自己的 stop 失败」误判成「别人点了停止」，没送出去的 app 条目被当清队丢掉（本该全部放回）
          opGen = getOpGen(taskId);
        }
        res = await attempt(false);
        if (res.ok) {
          putBack = undefined;
          return okResponse(item.itemId, false);
        }
        conflict = await classifyReplayConflict(res);
      }
    }

    if (conflict === "stopping") {
      // 别人（用户点了停止）正在收尾：app 来源的按 stop 清队语义落「未送达」，不放回
      const dropped: TalkQueueStoredItem[] = [
        ...(isStopClearedTalkSource(item.source) ? [item] : []),
        ...rest.filter((e) => isStopClearedTalkSource(e.source)),
      ];
      if (isStopClearedTalkSource(item.source)) putBack = undefined;
      restToPutBack = rest.filter((e) => !isStopClearedTalkSource(e.source));
      if (dropped.length > 0) await noticeDroppedBestEffort(taskId, dropped);
    }
    return res;
  } finally {
    // 编排期间别人（用户点停止 / 任务被删）动过这个任务：stop 的清队只清得到 `queues`、清不到暂存区——
    // 暂存区里 app 来源的条目（本是为躲「我们自己」那次 stop 救出来的）也就躲掉了别人的这次 stop，原样放回的话，
    // 会在停止之后被 drain 重放成一次意外的新 run。按停止语义处理：app 来源的不放回、落「未送达」卡；群来源的照放回。
    // 最容易撞上的窗口：插话分支里 steer 因用户停止而作废（注入仍回 200、气泡已落盘），这里紧接着就跑。
    // 判据：世代号变了（stop / DELETE / 归档的第一步 revokeTaskOps），或此刻正处在 stop / 删除 / 归档的收尾窗口（那次清队还没跑到 / 刚跑完；
    // 归档占住 finalizing 到 revoke 之间还有一次取消定时的写盘 await，只比世代号会漏掉这一段，见头注释）
    const phase = deps.getLifecycle(taskId);
    const stoppedMeanwhile = getOpGen(taskId) !== opGen || isStopLikePhase(phase);
    const droppedByStop: TalkQueueStoredItem[] = [];
    if (stoppedMeanwhile) {
      if (putBack && isStopClearedTalkSource(putBack.source)) {
        droppedByStop.push(putBack);
        putBack = undefined;
      }
      droppedByStop.push(...restToPutBack.filter((e) => isStopClearedTalkSource(e.source)));
      restToPutBack = restToPutBack.filter((e) => !isStopClearedTalkSource(e.source));
    }
    endTalkQueueSendNow(taskId, { putBack, rest: restToPutBack });
    if (droppedByStop.length > 0) await noticeDroppedBestEffort(taskId, droppedByStop);
  }
};
