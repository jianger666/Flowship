/**
 * `wait` 工具的展示逻辑（纯函数，客户端 / 服务端共用，不依赖 SDK）
 *
 * 工具本身在 `lib/server/flowship-tools.ts`、运行时在 `lib/server/session-wait.ts`；
 * 这里只放「事件流里怎么说它」：工具名常量、入参解析、一行摘要。
 * 工具名放这里而不是 flowship-tools，是因为 UI（状态行 / 工具块摘要）也要认它，
 * 而 flowship-tools 是服务端模块——与 `CURSOR_SUBAGENT_TOOL_NAME` 放在 `cursor-subagent-display.ts` 同理。
 */

import { formatDurationCoarse } from "@/lib/duration-display";
import { isTruncated } from "@/lib/text-truncate";

/** 工具名：事件流里按它认「等待」（状态行 / 摘要 / 跳过按钮）。改名要同步改 flowship-tools 的描述和提示词 */
export const WAIT_TOOL_NAME = "wait";

/**
 * 「答完保持连接」的伪工具名（UI 上要跟普通 `wait`、普通 shell 都区分开）。
 *
 * 真实调用是模型用 **shell 前台 curl** 我们自己的 `/api/tasks/<id>/loop-wait` 长连接
 * （见 lib/server/loop-wait.ts：Cursor 会掐断长挂的 customTool，所以载体换成 shell）。
 * 事件落盘前在 sdk-message-handler 里把它改名成这个（args 也换成 `{until_message:true}`）：
 *   - 不改名 → 界面摊出带 token 的 curl 命令，用户不知道那是什么；
 *   - 叫 `wait` → 状态行说「等待中 · 跳过等待」，读起来像在等外部条件，而不是「会话挂着等人说话」。
 */
export const LOOP_WAIT_TOOL_NAME = "loop_wait";

/** 保活栏的说明：主文案已是「会话保持中 · 12m」，这里只补「你能做什么」，不重复「没断开」 */
export const LOOP_WAIT_DETAIL = "直接发消息就能接着聊";

/** 状态行主文案（与普通 wait 的「等待中」区分开） */
export const LOOP_WAIT_STATUS_LABEL = "会话保持中";

/**
 * 这条 shell 命令是不是保活 curl？
 *
 * 只认命令本身（`command` / `cmd` 字段）里的本机等待路径，不认工具名——Cursor 与 pi 的 shell 工具名不同，
 * 而 curl 的地址是我们自己造的，写死特征（`?token=`）不会跟用户 / 模型的正常命令撞上
 * （`grep loop-wait` 这种不含 `?token=`，不算）。
 */
export const isLoopWaitCommand = (command: string): boolean =>
  /\/api\/tasks\/[^/\s"'`]+\/loop-wait\?token=/.test(command);

/**
 * 从工具入参里认出保活 curl 的命令原文（认不出 → null）。
 * 只看 `command` / `cmd` 两个字段：别的字段（write 的 content、grep 的 pattern）里出现同样的字符串
 * 不是「正在这条长连接上等」，不能改写。
 */
export const loopWaitCommandOf = (args: unknown): string | null => {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const o = args as Record<string, unknown>;
  for (const key of ["command", "cmd"] as const) {
    const v = o[key];
    if (typeof v === "string" && isLoopWaitCommand(v)) return v;
  }
  return null;
};

/** 这个工具块是不是「答完保持连接」的保活等待 */
export const isLoopWaitBlock = (block: { name: string }): boolean =>
  block.name.toLowerCase() === LOOP_WAIT_TOOL_NAME;

/**
 * 这个工具块是不是「正在睡的 wait」——工具块上挂「跳过等待」按钮的条件。
 *
 * 为什么按钮要放在工具块上：状态行上的按钮只在状态行有文案的那一帧才有，而模型在 task 里 `wait 1800` 时
 * 用户没有别的出路、只能「停止」，那会连整个 action 一起杀掉——工具块是常驻入口（两种会话都渲染），所以挂这里；
 * 状态行上的按钮保留（输入框上方更顺手）。
 * 结构类型而不是 `ToolBlock`：本文件是纯函数层，不反向依赖 tool-display。
 */
export const isSkippableWaitBlock = (block: {
  name: string;
  status: string;
}): boolean =>
  block.status === "running" && block.name.toLowerCase() === WAIT_TOOL_NAME;

/**
 * 事件流里此刻是不是正挂着「答完保持连接」的等待（唯一未完成的 tool_call 就是它）。
 *
 * 两种形态都认：旧 / 兜底的 `wait(until_message=true)` customTool，以及现在的保活（shell 前台 curl 我们自己的
 * loop-wait 接口，落盘前已改名成 `loop_wait`）。为什么不直接用 shell 名：改名之后就只靠名字判，不用解析命令。
 *
 * 为什么要这个判定：保活挂住时 run 还活着、`runStatus` 仍是 running，但这时点「推进」是安全的
 * （advance 的串行受理段会接管 / 取消当前轮）。不区分的话 task 页会把「推进」「继续上次 Action」整块藏掉，
 * 用户只能先点停止——而每说一句话又把空闲上限重新计时（2026 评审 P1-A）。
 *
 * 只看结构不看文案：未配对的 tool_call 里最后一个是 wait 且参数带 until_message=true。
 */
export const isKeepAliveWaitPending = (
  events: readonly {
    kind: string;
    meta?: { callId?: unknown; name?: unknown; args?: unknown } | null;
  }[],
): boolean => {
  if (events.length === 0) return false;
  const callIdOf = (ev: {
    meta?: { callId?: unknown } | null;
  }): string => (typeof ev.meta?.callId === "string" ? ev.meta.callId : "");
  // 误判方向是 fail-open（把「真在干活」当成保活挂着 → 放开推进 / 切换 → 接管并 cancel 正在跑的那一轮），
  // 所以遇到配对不可判定的残缺事件一律返回 false。
  const done = new Set<string>();
  for (const ev of events) {
    if (ev.kind !== "tool_result") continue;
    const cid = callIdOf(ev);
    if (!cid) return false;
    done.add(cid);
  }
  // 从后往前找最后一个未完成的 tool_call：它必须是 wait(until_message=true)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind !== "tool_call") continue;
    const cid = callIdOf(ev);
    if (!cid) return false;
    if (done.has(cid)) continue;
    const name = typeof ev.meta?.name === "string" ? ev.meta.name : "";
    // 连续对话的保活（shell 前台 curl，落盘前已改名）本身就是「等人说话」，不看入参
    if (name.toLowerCase() === LOOP_WAIT_TOOL_NAME) return true;
    if (name.toLowerCase() !== WAIT_TOOL_NAME) return false;
    const args = typeof ev.meta?.args === "string" ? ev.meta.args : undefined;
    return parseWaitToolArgs(args)?.untilMessage === true;
  }
  return false;
};

export interface WaitToolArgs {
  seconds?: number;
  reason?: string;
  /** 「答完保持连接」：不设时长上限，等用户下一条消息 */
  untilMessage?: boolean;
}

/**
 * 落盘时的截断尾巴：生成与识别共用 `@/lib/text-truncate`（不靠字符串约定跨模块耦合）。
 * 长 reason 可能把 args 截断 → JSON.parse 必失败；但关键字段已被前置到开头，仍然可探。
 */

/**
 * 解析事件里存成字符串的工具入参。不是对象 / 解析失败 → null；
 * 字段类型不对（seconds 不是有限正数、reason 不是字符串）就当没有，不抛。
 *
 * 截断容错：落盘端对超长 args 会截断并追加尾巴（`…(truncated N chars)`），这时整串不是合法 JSON。
 * 以前直接返 null → `isKeepAliveWaitPending` 判 false → 保活挂着时「推进」按钮又消失（评审 P3）。
 * 现在对截断串用正则探关键字段（`until_message` 已由落盘端前置，一定在头部）；
 * 只探 `until_message: true`——宁可把「没探到」当 false（安全方向），也不猜别的字段。
 */
export const parseWaitToolArgs = (
  args: string | undefined,
): WaitToolArgs | null => {
  if (!args) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(args);
  } catch {
    if (!isTruncated(args)) return null;
    return /"until_message"\s*:\s*true/.test(args) ? { untilMessage: true } : {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const out: WaitToolArgs = {};
  if (typeof o.seconds === "number" && Number.isFinite(o.seconds) && o.seconds > 0) {
    out.seconds = o.seconds;
  }
  if (typeof o.reason === "string" && o.reason.trim()) {
    out.reason = o.reason.trim();
  }
  if (o.until_message === true) out.untilMessage = true;
  return out;
};

/**
 * 一行摘要：`共 1m0s · 等 CI 跑完` / `保持连接 · 等用户下一条消息`。两项都没有 → 空串（调用方回落到通用摘要）。
 * 「共」是计划时长——实际等了多久由状态行的走字（已等 Ns）说；keepalive 没有计划时长，改说「保持连接」。
 */
export const waitToolSummary = (args: string | undefined): string => {
  const parsed = parseWaitToolArgs(args);
  if (!parsed) return "";
  const bits: string[] = [];
  if (parsed.untilMessage) {
    bits.push("保持连接");
  } else if (parsed.seconds !== undefined) {
    const planned = formatDurationCoarse(parsed.seconds * 1000);
    if (planned) bits.push(`共 ${planned}`);
  }
  if (parsed.reason) bits.push(parsed.reason);
  return bits.join(" · ");
};
