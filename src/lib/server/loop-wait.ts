/**
 * 「连续对话」（答完保持连接）的本机等待通道：模型用 **shell 前台 curl** 来领下一条用户消息。
 *
 * # 为什么不用 customTool
 * 原来靠 `wait(until_message=true)` 这个 customTool 挂着等，pi 侧实测 9 分钟没问题；
 * 但 **Cursor 会把长挂且长时间没有任何流活动的 customTool 调用掐断/重投**（实测 ≈256s：日志里同一个 callId 出现两次
 * `perf-tool phase=start`、gap=256046ms，之后既没有 tool_result 也没有新 run，整轮卡死）。
 * lk-harness 用的是「模型 shell 前台 curl 本机接口」——shell 命令能挂很久（**他们**实测 25 分钟），
 * 我们自己在跑的 ask_user 那条 curl 也是同一形态，所以这里照抄这个载体。
 *
 * ⚠️ 已知未验证项（评审 P3）：**Cursor SDK 内置 shell 的单次阻塞上限**不归我们管
 * （`pi-coding-tools` 里的 11 分钟只对 pi 生效）。如果 Cursor 的 shell 在 2 分钟左右就回收，
 * 这条特性在 Cursor 上会变成「curl 提前结束、模型重跑」（提示词里已写了「没有标记就再跑一次」兑底），
 * 但就是无效心跳。需要真机验一次（Cursor provider + 开保活，看 10 分钟内有没有 `[LOOP_TIMEOUT]`）。
 *
 * # 服务端等待表完全复用
 * HTTP handler 里 await 的还是 `session-wait` 的 `runWait({ untilMessage: true })`，
 * 所以 `deliverToKeepAliveWait` / `claimMessageWaiter` / `interruptWaits` / 跳过 / 停止全都照旧生效 ——
 * 换的只是「谁在等」，不是「怎么等」。
 *
 * # 单次上限 10 分钟
 * 到点以 `[LOOP_TIMEOUT]` 返回、让模型立刻再跑同一条命令（等于心跳续期），
 * 这样任何一层的单次调用上限都踩不到；提示词里也写清了「这条命令要循环跑」。
 */

import { randomBytes } from "node:crypto";

import { WAIT_KEEPALIVE_MAX_MS } from "./session-wait";
import { detectAgentShellKind, type AgentShellKind } from "./agent-shell";

/** 单次等待上限：到点让模型重跑同一条命令（小于任何已知单次调用上限） */
export const LOOP_WAIT_CAP_MS = 10 * 60 * 1000;

/**
 * 整段保活的**空闲上限**（30 分钟，与旧载体 customTool 的 `WAIT_KEEPALIVE_MAX_MS` 同一个数）。
 *
 * 为什么必须有：心跳每 10 分钟一条新调用，单次上限永远从零计——没有累计判据的话，
 * 「用户离开、开关开着」就是一个**无上限**的循环（实测挂了 5.6 小时、≈34 次心跳、一次自然收尾都没有）。
 * 后果不只是烧模型回合：保活期间 `runActive` 恒 true，`chat-reclaim` 的 run-active 拦截永不放开，
 * 会话就永久热着（内存治理的直接漏洞）。
 *
 * 所以「要不要继续重挂」由**通道层**判：距最后一次活动（开通道 / 领到用户消息）超了就回 `[LOOP_END]`。
 */
export const LOOP_WAIT_IDLE_MAX_MS = WAIT_KEEPALIVE_MAX_MS;

/**
 * curl 长时间无输出会被 agent shell 的 idle-timeout 杀掉（ask-wait 实测 45s 就要发一次心跳），
 * 这里沿用同一个节奏：定期写一行 `# loop-wait idle <ts>` 注释。
 */
export const LOOP_WAIT_HEARTBEAT_MS = 45_000;

/** 命令输出第一行的标记（模型据此分流；也是识别「这次工具调用是不是等待」的依据） */
export const LOOP_MESSAGES_MARK = "[LOOP_MESSAGES]";
export const LOOP_TIMEOUT_MARK = "[LOOP_TIMEOUT]";
export const LOOP_END_MARK = "[LOOP_END]";

/** 每次投递末尾都要带的一句：上下文变长后模型会忘（实测漏挂过一次） */
export const LOOP_REPLY_REMINDER =
  "（提醒：回复完这条后立即再运行同一条等待命令，不要结束本回合。）";

const GLOBAL_KEY = "__flowshipLoopWaitV1__";

interface LoopWaitSlot {
  taskId: string;
  token: string;
  createdAt: number;
  /** 最后一次有活动的时刻：开通道 / 新一轮来拼 prompt（用户回来了）/ 尽头领到用户消息时刷新 */
  lastActivityAt: number;
  /**
   * 这条保活是否仍在进行：`ensureLoopWaitCurl`（给模型拼保活 prompt）时置 true，
   * loop-wait 输出 `[LOOP_END]`（空闲超限 / 开关关 / 停止）时置 false。
   * 注入链用它区分「保活中的 run 暂时没挂在等待上（模型在回答 / 心跳间隙）」与真正的忙碌 run：
   * 前者消息应入队等下一次 loop-wait 泵取，而不是当成假死 run 等 20s 后强杀。
   */
  active: boolean;
}

type LoopWaitState = {
  slots: Map<string, LoopWaitSlot>;
};

const state = (): LoopWaitState => {
  const g = globalThis as unknown as Record<string, LoopWaitState | undefined>;
  g[GLOBAL_KEY] ??= { slots: new Map() };
  return g[GLOBAL_KEY]!;
};

/** 本机 Next 监听端口（壳注入 PORT / dev:web 是 8676），与 ask-wait 同源 */
const listenPort = (): string => process.env.PORT?.trim() || "8876";

export const buildLoopWaitUrl = (taskId: string, token: string): string =>
  `http://127.0.0.1:${listenPort()}/api/tasks/${encodeURIComponent(taskId)}/loop-wait?token=${encodeURIComponent(token)}`;

/**
 * 返给模型的前台 curl。
 * Windows 默认壳是 PowerShell 5.1，`curl` 是 Invoke-WebRequest 的别名 → 必须 `curl.exe`（同 ask-wait）。
 * `-NsS --no-buffer`：不缓冲、静默进度、出错也照样打印正文（模型读的是正文首行标记）。
 */
export const buildLoopWaitCurl = (
  taskId: string,
  token: string,
  shellKind: AgentShellKind = detectAgentShellKind(),
): string =>
  `${shellKind === "PowerShell" ? "curl.exe" : "curl"} -NsS --no-buffer ${JSON.stringify(buildLoopWaitUrl(taskId, token))}`;

/**
 * 开一条等待通道（同一任务顶掉旧的：旧 curl 再来会拿到 `[LOOP_END]`）。
 * @returns 给模型跑的 curl 命令
 */
export const openLoopWait = (taskId: string): { token: string; curl: string } => {
  const token = randomBytes(16).toString("base64url");
  const now = Date.now();
  state().slots.set(taskId, {
    taskId,
    token,
    createdAt: now,
    lastActivityAt: now,
    active: false,
  });
  return { token, curl: buildLoopWaitCurl(taskId, token) };
};

/** 保活轮次开始（拼了保活 prompt）：标记为进行中 */
export const markLoopWaitActive = (taskId: string): void => {
  const slot = state().slots.get(taskId);
  if (slot) slot.active = true;
};

/** 保活轮次结束（`[LOOP_END]` / 停止 / 收尾）：标记为非进行中 */
export const endLoopWaitActive = (taskId: string): void => {
  const slot = state().slots.get(taskId);
  if (slot) slot.active = false;
};

/**
 * 当前是否处在保活轮次中（见 LoopWaitSlot.active）。
 * 兼看空闲时限：模型没照提示去挂 loop-wait 就直接收尾时不会有人输出 LOOP_END，
 * 过了整段空闲上限就当不再保活，不会把后续普通忙碌轮的入队 / 等收尾判断带偏。
 */
export const isLoopWaitActive = (taskId: string): boolean => {
  const slot = state().slots.get(taskId);
  return (
    !!slot &&
    slot.active &&
    Date.now() - slot.lastActivityAt < LOOP_WAIT_IDLE_MAX_MS
  );
};

/**
 * 刷新通道的「最后一次活动」（用户回来了 / 尽头领到了一条用户消息）。
 * 空闲上限按它算：只要有人露面，30 分钟就重新开始计。
 */
export const markLoopWaitActivity = (taskId: string): void => {
  const slot = state().slots.get(taskId);
  if (slot) slot.lastActivityAt = Date.now();
};

/**
 * 这条通道已经空闲了多久（毫秒）；没通道时 null。
 * 路由用它判「是不是该结束整段保活了」——见 LOOP_WAIT_IDLE_MAX_MS 的说明。
 */
export const loopWaitIdleMs = (taskId: string): number | null => {
  const slot = state().slots.get(taskId);
  if (!slot) return null;
  return Math.max(0, Date.now() - slot.lastActivityAt);
};

/**
 * 拿这个任务的保活 curl：已经有通道就**原样复用**，没有才开一条。
 *
 * 为什么不每次现开：prompt 每轮都带这段（普通发送 / 插话 / 首句各拼一次），每次换 token 的话
 * 模型手里正在跑的那条 curl 会立刻失效——它答完再跑「同一条命令」可能跑的是旧那条 → 拿到
 * `[LOOP_END]`、这一轮就正常结束了，正好是「会话被断掉」的症状。一个任务一个 token 最简单。
 * 安全性不靠轮换：token 只管「本机 127.0.0.1 上能领这个任务的消息」，随进程生死。
 */
export const ensureLoopWaitCurl = (taskId: string): string => {
  const slot = state().slots.get(taskId);
  if (slot) {
    // 新一轮在拼 prompt = 用户刚露过面：空闲计时从零开始（否则人回来了也按上次的空闲收尾）
    markLoopWaitActivity(taskId);
    slot.active = true;
    return buildLoopWaitCurl(taskId, slot.token);
  }
  const opened = openLoopWait(taskId);
  markLoopWaitActive(taskId);
  return opened.curl;
};

/** 当前通道 token（没有 → null）：路由校验用 */
export const getLoopWaitToken = (taskId: string): string | null =>
  state().slots.get(taskId)?.token ?? null;

// 没有 closeLoopWait：通道 token 随进程生死，也不需要手动作废——
// “开关关掉后不该继续挂”由 route 每轮读设置（keepAliveSettingNow）直接收尾，
// 换通道时 openLoopWait 顶掉旧 token 就能让旧 curl 拿到 `[LOOP_END]`。

/** 测试用：清空全部通道 */
export const __resetLoopWaitForTest = (): void => {
  state().slots.clear();
};
