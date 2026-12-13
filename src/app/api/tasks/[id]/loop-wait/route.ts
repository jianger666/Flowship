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
 *   `[LOOP_END]`             通道已失效 / 本轮已停止 / 用户关掉了开关 → 结束本回合
 *
 * 心跳：curl 长时间无输出会被 agent shell 的 idle-timeout 杀掉，所以每 45 秒写一行
 * `# loop-wait idle <ts>` 注释（与 ask-wait 同一套做法）。
 *
 * 断开：curl 被杀（run 取消 / 用户点停止）时 req.signal abort → 挂着的等待一起收尾，
 * 不会替一个已经没人读的客户端领走消息。
 */
import { getTask } from "@/lib/server/task-fs";
import { keepAliveSettingNow } from "@/lib/server/keep-alive";
import {
  LOOP_END_MARK,
  LOOP_MESSAGES_MARK,
  LOOP_REPLY_REMINDER,
  LOOP_TIMEOUT_MARK,
  LOOP_WAIT_CAP_MS,
  LOOP_WAIT_HEARTBEAT_MS,
  getLoopWaitToken,
} from "@/lib/server/loop-wait";
import { runWait } from "@/lib/server/session-wait";

/** 开关是否已被**明确**关掉（快照没读过 → null，不要据此提前断掉活着的会话） */
const keepAliveExplicitlyOff = (): boolean => keepAliveSettingNow() === false;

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

      void runWait({
        key: id,
        plannedMs: LOOP_WAIT_CAP_MS,
        untilMessage: true,
        // ⚠️ untilMessage 模式下 plannedMs 是被忽略的（见 session-wait）：单次上限只能走 keepAliveCapMs，
        // 少了这一项，“10 分钟到点回 [LOOP_TIMEOUT] 让模型重跑”就不成立（只会在 30 分钟空闲上限收尾，
        // 而 shell 侧 11 分钟就把 curl 杀了）——评审 P1。
        keepAliveCapMs: LOOP_WAIT_CAP_MS,
        signal: conn.signal,
      })
        .then((outcome) => {
          switch (outcome.status) {
            case "message": {
              // 开关可能在挂着的时候被关掉：那时不要再叫它“回复完继续挂”（否则用户关了也永不收尾）
              const tail = keepAliveExplicitlyOff()
                ? "（「答完保持连接」已关：回复完就正常结束本轮，不要再去跑这条命令。）"
                : LOOP_REPLY_REMINDER;
              write(
                `${LOOP_MESSAGES_MARK}\n${outcome.message ?? "（消息正文见会话）"}\n\n${tail}\n`,
              );
              break;
            }
            case "done":
              // 单次到点：不是结束，让模型立刻重跑同一条命令。
              // 开关已关则是真的该收尾（同理：不能让一个已关掉保活的会话无限重挂）。
              write(
                keepAliveExplicitlyOff()
                  ? `${LOOP_END_MARK}\n「答完保持连接」已关。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`
                  : `${LOOP_TIMEOUT_MARK}\n暂时没有新消息。不要输出任何文字，立即再运行同一条等待命令。\n`,
              );
              break;
            case "skip":
              write(
                `${LOOP_END_MARK}\n用户点了「结束保持」（或本轮被提前收尾）。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
              );
              break;
            case "cancel":
              write(
                `${LOOP_END_MARK}\n本轮已停止 / 会话结束。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
              );
              break;
            case "steer":
              // 插话通道把正文写进了会话，让模型去读上下文
              write(
                `${LOOP_END_MARK}\n有新消息插进了这一轮（见会话里的用户消息）。处理完再决定是否继续等待。\n`,
              );
              break;
          }
          close();
        })
        .catch(() => {
          write(
            `${LOOP_END_MARK}\n等待出错。不要再运行任何命令，也不要输出任何文字，直接结束本回合。\n`,
          );
          close();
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
