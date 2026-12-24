/**
 * GET /api/tasks/[id]/loop-wait?token=…
 *
 * 「连续对话」（答完保持连接）的长连接：模型用 shell 前台 curl 挂着这里领下一条用户消息。
 *
 * 为什么走 HTTP 而不是 customTool：Cursor 会把长挂的 customTool 调用掐断/重投（实测 ≈256s），
 * 之后整轮卡死；shell 前台命令没有这个问题（见 lib/server/loop-wait.ts 头注释）。
 *
 * 输出协议（首行标记，模型据此分流）：
 *   `[LOOP_MESSAGES]` + 正文   用户新消息到了 → 处理并回复，回复完再跑同一条命令
 *   `[LOOP_TIMEOUT]`          单次到点（10 分钟）没有新消息 → 不要输出文字，立刻再跑
 *   `[LOOP_END]`             通道已失效 / 本轮已停止 / 开关已关 / **整段保活空闲超 30 分钟** → 结束本回合
 *
 * 空闲上限（v1.10.7 评审 P1）：单次上限每 10 分钟重计，没有累计判据的话「人走、开关开着」就是无上限循环
 * （实测 5.6 小时、≈34 次心跳、一次自然收尾都没有），还会把 chat-reclaim 的 run-active 拦永远堵死。
 * 所以单次上限取 `min(10 分钟, 距 30 分钟空闲还剩多少)`，到点回 `[LOOP_END]`；
 * 用户回来（`ensureLoopWaitCurl` / 领到消息）就刷新活动时间。
 *
 * 心跳：curl 长时间无输出会被 agent shell 的 idle-timeout 杀掉，所以每 45 秒写一行
 * `# loop-wait idle <ts>` 注释（与 ask-wait 同一套做法）。
 *
 * 断开：curl 被杀（run 取消 / 用户点停止）时 req.signal abort → 挂着的等待一起收尾，
 * 不会替一个已经没人读的客户端领走消息。
 */
import { getTask } from "@/lib/server/task-fs";
import { sanitizeId } from "@/lib/server/task-fs-core";
import { keepAliveSettingNow } from "@/lib/server/keep-alive";
import {
  LOOP_END_MARK,
  LOOP_MESSAGES_MARK,
  LOOP_REPLY_REMINDER,
  LOOP_TIMEOUT_MARK,
  LOOP_WAIT_CAP_MS,
  LOOP_WAIT_HEARTBEAT_MS,
  LOOP_WAIT_IDLE_MAX_MS,
  endLoopWaitActive,
  getLoopWaitToken,
  loopWaitIdleMs,
  markLoopWaitActivity,
} from "@/lib/server/loop-wait";
import { interruptWaits, runWait } from "@/lib/server/session-wait";

/** 开关是否已被**明确**关掉（快照没读过 → null，不要据此提前断掉活着的会话） */
const keepAliveExplicitlyOff = (): boolean => keepAliveSettingNow() === false;

/**
 * 保活等待刚挂上：把「模型还在回答 / 两次心跳之间」按忙入队的队首消息直接喂给这条等待。
 *
 * 那段时间没有 waiter 可认领，消息走的是普通「忙 → 入队（202）」；而队列只在本轮收尾后 drain，
 * 保活下本轮不会自己收尾——不在这里取，这条消息就永远到不了模型面前
 * （飞书群 / 输入条都可能是这个症状；尤其群消息回复得快、前一条回答还在跑时就发出去了）。
 *
 * 只动服务端队列：队首是别人的内容（不能绕过中途标记）时结束保活，让本轮收尾后的常规 flush / drain 按序送出。
 */
const drainQueuedForKeepAlive = async (
  taskId: string,
  mode: string | undefined,
): Promise<void> => {
  if (mode === "chat") {
    const { takeQueuedTextForKeepAlive } = await import(
      "@/lib/server/chat-runner"
    );
    const queued = await takeQueuedTextForKeepAlive(taskId);
    if (!queued) return;
    if (queued.kind === "defer_to_flush") {
      interruptWaits(taskId, "skip");
      return;
    }
    // steer 原因对 until-message 等待 = 「用户下一条消息到了」：runWait 以 message 收尾并带回正文
    const woken = interruptWaits(taskId, "steer", { message: queued.text });
    if (woken > 0) queued.commitDelivered?.();
    else queued.abortDelivered?.();
    return;
  }
  if (mode !== "task") return;
  const { pumpTalkQueueForKeepAlive } = await import(
    "@/lib/server/task-talk-queue"
  );
  const outcome = await pumpTalkQueueForKeepAlive(taskId);
  if (outcome === "defer_to_flush") interruptWaits(taskId, "skip");
};

interface Ctx {
  params: Promise<{ id: string }>;
}

export const runtime = "nodejs";
/** 单次最长挂 10 分钟；给足余量，别让框架先掐 */
export const maxDuration = 900;

const errorJson = (message: string, status: number) =>
  new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export const GET = async (req: Request, { params }: Ctx) => {
  const { id } = await params;
  const token = new URL(req.url).searchParams.get("token")?.trim() ?? "";
  if (!token) return errorJson("缺少 token", 400);

  try {
    sanitizeId(id);
  } catch {
    return errorJson("任务不存在", 404);
  }
  const task = await getTask(id);
  if (!task) return errorJson("任务不存在", 404);

  const expected = getLoopWaitToken(id);
  if (!expected || expected !== token) {
    // 通道已换 / 已关：按协议回一句 `[LOOP_END]`（HTTP 200），模型读到就不再重试
    return new Response(
      `${LOOP_END_MARK}\n等待通道已失效（本轮已结束或口令已更新）。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
      {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      },
    );
  }

  /** 本次连接对应的通道仍是当前通道时，把保活标记为非进行中（LOOP_END 的所有出口都调） */
  const markEndedIfOurs = (): void => {
    if (getLoopWaitToken(id) === token) endLoopWaitActive(id);
  };

  const encoder = new TextEncoder();
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  /**
   * 这一条连接自己的取消信号：`req.signal`（客户端 / 框架断开）+ 下面 `cancel()`（读完 / 流被取消）
   * 两路都汇到这里，再交给 runWait。
   *
   * 为什么必须有 cancel 这一路：ReadableStream 的 cancel 回调是客户端断开时框架能保证调到的地方，
   * 而 `req.signal` 是否跟着 abort 取决于运行时。只靠它的话，curl 一死 waiter 就变成无人读的孤儿，
   * 而 `claimMessageWaiter` 会把下一条用户消息摘给它 → 消息静默丢掉（评审 P2）。
   */
  const conn = new AbortController();
  const onReqAbort = () => conn.abort();
  if (req.signal.aborted) conn.abort();
  else req.signal.addEventListener("abort", onReqAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        req.signal.removeEventListener("abort", onReqAbort);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      write(`# loop-wait connected ${new Date().toISOString()}\n`);
      heartbeat = setInterval(() => {
        write(`# loop-wait idle ${new Date().toISOString()}\n`);
      }, LOOP_WAIT_HEARTBEAT_MS);
      heartbeat.unref?.();

      // 客户端断开（curl 被杀 / run 被取消）→ 让挂着的等待一起收尾
      const onAbort = () => {
        close();
      };
      if (conn.signal.aborted) {
        onAbort();
        return;
      }
      conn.signal.addEventListener("abort", onAbort, { once: true });

      const idleAtStart = loopWaitIdleMs(id) ?? 0;
      void runWait({
        key: id,
        plannedMs: LOOP_WAIT_CAP_MS,
        untilMessage: true,
        // ⚠️ untilMessage 模式下 plannedMs 是被忽略的（见 session-wait）：单次上限只能走 keepAliveCapMs。
        // 取「单次上限」与「距空闲上限还剩多少」的较小值——这样整段保活一共只能挂到 30 分钟，
        // 而不是每 10 分钟重新计一次、永远不算完。
        keepAliveCapMs: Math.min(
          LOOP_WAIT_CAP_MS,
          Math.max(1_000, LOOP_WAIT_IDLE_MAX_MS - idleAtStart),
        ),
        signal: conn.signal,
      })
        .then((outcome) => {
          switch (outcome.status) {
            case "message": {
              // 用户回来了：整段保活的空闲计时从零开始（否则有人说话也会按上次的空闲被收尾）
              markLoopWaitActivity(id);
              const turnedOff = keepAliveExplicitlyOff();
              if (turnedOff) {
                markEndedIfOurs();
              }
              const tail = turnedOff
                ? "（「答完保持连接」已关：回复完就正常结束本轮，不要再去跑这条命令。）"
                : LOOP_REPLY_REMINDER;
              write(
                `${LOOP_MESSAGES_MARK}\n${outcome.message ?? "（消息正文见会话）"}\n\n${tail}\n`,
              );
              break;
            }
            case "done": {
              // 单次到点。三种收尾，剩下才是继续重挂：
              //   ① 开关被关掉；② 整段保活空闲超上限（否则每 10 分钟一条新等待，空闲永远从零开始 = 无上限）；
              //   ③ 以上都不成立 → `[LOOP_TIMEOUT]` 让模型立刻重跑同一条命令。
              const idleMs = loopWaitIdleMs(id) ?? 0;
              if (keepAliveExplicitlyOff()) {
                markEndedIfOurs();
                write(
                  `${LOOP_END_MARK}\n「答完保持连接」已关。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
                );
              } else if (idleMs >= LOOP_WAIT_IDLE_MAX_MS) {
                markEndedIfOurs();
                write(
                  `${LOOP_END_MARK}\n已经 ${Math.round(idleMs / 60_000)} 分钟没有新消息，保持连接到此结束。不要再运行任何命令，也不要输出任何文字；用户再发消息会开新的一轮。\n`,
                );
              } else {
                write(
                  `${LOOP_TIMEOUT_MARK}\n暂时没有新消息。不要输出任何文字，立即再运行同一条等待命令。\n`,
                );
              }
              break;
            }
            case "skip":
              markEndedIfOurs();
              write(
                `${LOOP_END_MARK}\n用户点了「结束保持」（或本轮被提前收尾）。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
              );
              break;
            case "cancel":
              markEndedIfOurs();
              write(
                `${LOOP_END_MARK}\n本轮已停止 / 会话结束。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
              );
              break;
            case "steer":
              // 插话通道把正文写进了会话，让模型去读上下文
              markEndedIfOurs();
              write(
                `${LOOP_END_MARK}\n有新消息插进了这一轮（见会话里的用户消息）。处理完再决定是否继续等待。\n`,
              );
              break;
          }
          close();
        })
        .catch(() => {
          markEndedIfOurs();
          write(
            `${LOOP_END_MARK}\n等待出错。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
          );
          close();
        });
      // 等待已同步登记（runWait 的 Promise executor 同步把 waiter 放进表），紧接着把排队中的队首消息取出来。
      // 放在 runWait 之后：取队列期间的 await 里新到达的消息能直接认领这条等待，不会反向丢掉。
      void drainQueuedForKeepAlive(id, task.mode).catch((err) => {
        console.warn(`[loop-wait] 取排队消息失败（忽略） task=${id}:`, err);
      });
    },
    cancel() {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      // 客户端不再读了：把这条连接的等待一起取消（否则它变成孤儿、抢走用户消息——评审 P2）
      req.signal.removeEventListener("abort", onReqAbort);
      conn.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
};
