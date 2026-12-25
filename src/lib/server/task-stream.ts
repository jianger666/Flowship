/**
 * Task 流事件底座（V0.9.x 从 task-runner.ts 拆出、纯搬家零逻辑变更）
 *
 * 职责（task-runner / chat-runner / sdk-message-handler 共用的最底层）：
 *   - 流事件协议类型（TaskStreamEvent、跟 watch-task 路由 / use-task-watch hook 对齐）
 *   - 进程全局状态（runningTasks / subscribers / forkPendingTasks / runningChecks、挂 globalThis）
 *   - publish / subscribe（SSE 推送 fanout）
 *   - writeEventAndPublish（events.jsonl 持久化 + publish 一体）
 *   - truncate / stringifyMeta（事件文案截断小工具）
 *
 * 依赖方向（保证无环）：本模块只依赖 task-fs + types、不 import task-runner / chat-runner。
 * 跨进程状态挂 globalThis（避免 Next.js dev hot reload 拆 chunk 时分裂）。
 */

import { redactCopyIfHit, redactSecretsInText } from "./event-secret-redact";
import { appendEvent } from "./task-fs";
import { registerNonOwnerRunProbe } from "./non-owner-turn-guard";
import { invalidateCallerToken } from "./chat-pending";
import { describeStorageDegraded } from "@/lib/storage-degraded";
import type { BackgroundSubagentJobView } from "@/lib/background-subagents";
import type { Task, TaskEvent, ActionRecord, ModelSelection } from "@/lib/types";
import type { TaskFieldsSnapshot } from "./task-prompts";
// 仅 type-only——action-side-effects 不反向依赖本模块，无运行时环
import type { ClaimHandle } from "./action-side-effects";
import type { TaskOwnershipState } from "./task-op";
import type { TalkQueueItem } from "@/lib/talk-queue";
import type { SteerableRun } from "./steer-race";
import { truncatedSuffix } from "@/lib/text-truncate";

// ----------------- 工具截断 -----------------

export const truncate = (s: string, max = 500): string =>
  s.length <= max ? s : `${s.slice(0, max)}${truncatedSuffix(s.length - max)}`;

export const stringifyMeta = (v: unknown): string => {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};

// ----------------- 流事件类型（publish/subscribe 协议） -----------------

// V0.6：跟 V0.5 ChatStreamEvent 同结构（避免 watch-task 路由 / use-task-watch hook 同步改）
// kind:
//   - event: events.jsonl 写新事件、UI 增量渲染
//   - task: task 状态变化（meta 更新）、UI 重 hydrate
//   - action: 单条 ActionRecord 更新（V0.6 新、UI 增量刷 timeline）
//   - done: agent run 终止（运行时层、跟 task 业务终态独立）
//   - error: 顶层错误（用于显示 toast）
//   - assistant_delta: assistant_message 流式 chunk、UI 拼接打字效果（纯内存；新订阅者靠 bootstrap 的
//     assistant_snapshot 帧补上「已发出的整段」，见 sdk-message-handler.getLiveAssistantSnapshot）
//   - thinking_delta: 思考进行中的实时增量（纯内存、不落盘；UI 把它累积成工作过程里「进行中的
//     那条 thinking 行」，思考段落盘后的 thinking 事件才是正式内容，id 与帧里的 eventId 一致）。
//     只给属主主链发、没有 origin
//   - queue_failed: 队列整队失败控制帧（纯内存、不落盘）
//   - restricted_run: 旁路只读答疑 run 的活跃度信号（纯内存、不落盘、不进 runStatus）
//   - background_subagents: chat 会话里「此刻还在后台跑的子代理」整份快照（纯内存、不落盘；
//     主 AI 说完一轮后子代理可能还在干活，界面据此在输入框上方画「子代理在后台工作」条；bootstrap 补发当前值）
//   - storage_degraded: 事件写盘失败 / 恢复的状态帧（纯内存、不落盘；只在状态或错误码变化时发；
//     bootstrap 无条件补发当前值；界面据此在顶部画红条，见本文件「存储降级」一节）
//   - task_deleted: DELETE 逻辑删除提交后通知既有 watcher 关流（纯内存、不落盘）
//
// `origin`（event / assistant_delta / done 三种帧）= 这条事件出自哪一路 run：
//   - 省略  → 属主主链（task / chat run、one-shot、stop 补发的 done…）
//   - 有值  → 旁路 run 的不可复用 token（当前只有受限群答疑）
// 群回流的回群登记按它精确投递（见 feishu-bridge/group-shared 的 token 化协议）。
// 前端对 origin 的消费（第三轮 review D9-01）：
//   - done 帧：route 把 origin 原样带给客户端——旁路 run 的 done 不得清属主的流式气泡 / 放 run latch
//     （owner-run-signal.planDoneFrame）；属主主链的 done 没有这个字段；
//   - event 帧：不带 origin，客户端看事件自己的 `meta.groupRun`（落盘时已打标）；
//   - assistant_delta：route 直接丢弃带 origin 的，不发给前端。
// 旁路是否在飞仍走 restricted_run 帧。
export type TaskStreamEvent =
  | { kind: "event"; event: TaskEvent; origin?: string }
  | { kind: "task"; task: Task }
  | { kind: "action"; action: ActionRecord }
  | { kind: "done"; task: Task; ok: boolean; origin?: string }
  // 报错帧。默认 = 本轮 run / 连接出错（飞书私聊桥据此把进行中的回复卡片收尾成失败）。
  // advisory:true = 仅给人看的提示（如存储降级 toast），**不代表 run 失败**：订阅者不得据此收尾 / 标失败。
  | { kind: "error"; message: string; advisory?: boolean }
  // eventId（仅属主主链有）= 这一段正文落盘后那条 assistant_message 的预定 id：段内第一个 chunk 时定下、
  // 之后每帧相同、落盘时原样复用（与 thinking_delta 同套路）。watch-task 路由靠它判断「这段正文已经在
  // bootstrap 读到的 tail 里落盘了」，把订阅后才到的同段尾巴 delta 丢掉——否则重连瞬间会冒出一小截幽灵流式文字
  | { kind: "assistant_delta"; text: string; origin?: string; eventId?: string }
  // 思考实时帧：一段思考要攒到结束才落一条 thinking 事件，期间界面只剩「等待模型响应…」——
  // 实测一段 65s 的思考（模型第 6s 就开始了）让用户干等 70s。这一帧让「思考中」实时可见。
  // eventId = 这段思考落盘后那条 thinking 事件的 id：服务端在段内第一个 chunk 时预先定好、
  // 落盘时原样复用。前端据此把「进行中的思考行」和落盘后的行对成同一个 React 节点——
  // 用户正点开着读的内容不会在落盘那一刻被重挂载收起。
  | { kind: "thinking_delta"; text: string; eventId: string }
  | { kind: "queue_failed"; itemIds: string[]; reason: string }
  // MessageOperation 终态帧（纯内存、不落盘）——client ledger 成功/失败终态的实时来源
  | { kind: "message_op"; itemId: string; phase?: string; outcome?: string }
  // 旁路（受限群答疑）run 在飞与否——前端据此决定工具块还该不该转圈（见 P1-2 注释）
  | { kind: "restricted_run"; active: boolean }
  /** task 模式待送达队列快照（纯内存、不落盘；bootstrap 补发当前值） */
  | { kind: "talk_queue"; items: TalkQueueItem[] }
  /** chat 会话后台子代理在飞清单（整份快照、空数组 = 没有；纯内存、不落盘；bootstrap 补发当前值） */
  | { kind: "background_subagents"; jobs: BackgroundSubagentJobView[] }
  /** 存储降级状态（degraded=false = 已恢复；code = 触发降级的 errno 码，界面按它区分文案；纯内存、不落盘；bootstrap 补发当前值） */
  | { kind: "storage_degraded"; degraded: boolean; code?: string }
  | { kind: "task_deleted"; taskId: string };

export type TaskStreamListener = (ev: TaskStreamEvent) => void;

// ----------------- 进程全局状态（挂 globalThis） -----------------

export interface RunningTaskRecord {
  /**
   * 本 run 登记的进程内实例号（单调发号）。
   * forceClear 后后继 B 会换新 record——旧 consume 收尾必须按 instanceId 门控，
   * 不能只靠 agentId（Agent.resume 可能复用同一持久化 agentId）。
   */
  instanceId: number;
  agentId: string;
  startedAt: number;
  // V0.6.6 热更：agent 启动时的 {title,role,feishuStoryUrl} 快照、reused 推进时 diff 出变更注入 directive
  startSnapshot: TaskFieldsSnapshot;
  cancel: () => void;
  /**
   * 把这一路 run 里「已缓冲、还没落盘」的半截思考 + 正文立刻落盘（stop 专用）。
   * 只有 consumeSessionRun 里真正在消费流的那条 record 才有；预登记的 record / 没有半截内容时可缺省或空转。
   *
   * 为什么需要（BE1-02）：stop 的第一步是 revokeTaskOps，之后 run 自己的 lease 就失主了——
   * 流收尾那段 flush 整段跳过，用户停止前已经流给他看的半截回复 / 思考只存在于内存、刷新页面就没了。
   * 所以 stop 必须在 revoke **之前同步起跑**这个函数（它同步取走 buffer、写盘用固定放行的 lease），
   * 再 revoke，最后 await 它落盘完成。绝不抛。
   */
  flushPartialOutput?: () => Promise<void>;
  /**
   * 当前这一轮 run 的句柄——只给 steer（插话）用：把消息直接塞进正在跑的这一轮，不停止（见 task-steer.ts）。
   * 只有 consumeSessionRun 里真正在消费 action 那一轮流的 record 才有；预登记的 record、问一问 run
   * （questionRun：约定只在「action 运行中」插话，问一问仍走「先试注入、busy 才停」）都没有；
   * provider 没有 steer 能力时 run 上无 steer 方法（先判 `typeof run.steer === "function"`）。
   * 结构化最小面——task-stream 保持零 SDK 依赖。
   */
  currentRun?: SteerableRun;
}

/**
 * V0.11：跨 run 存活的 agent 会话（wait 协议退役、改「create + 多轮 send」）。
 * run 自然结束后 agent 不 close、记录留在这——用户下一次操作（推进续用 / 再聊聊 /
 * ask 答案）直接 `agent.send()` 续同一会话。stop / error / finalize / 换新 agent 才关。
 * 泛型上不引 SDK 类型（task-stream 保持零 SDK 依赖）、由 task-runner 存取时收窄。
 */
export interface AgentSessionRecord {
  /**
   * 本会话内存实例号（进程内单调、与 RunningTaskRecord.instanceId 共用发号器）。
   * Agent.resume 会恢复同一持久化 agentId——只靠 agentId 关会话会误关后继 B；
   * 旧 run 收尾必须按 instanceId 精确匹配才 close。
   */
  instanceId: number;
  // Agent 实例（Awaited<ReturnType<typeof Agent.create>>、这里用结构化最小面收窄）
  agent: {
    agentId: string;
    send: (text: string, options?: { model?: ModelSelection; [k: string]: unknown }) => Promise<unknown>;
    close: () => void;
  };
  agentId: string;
  /**
   * 本 agent 实例的 MCP caller token（create/resume 前分配、跨多轮 send 不变）。
   * bridge / MCP URL 用它做身份；B 起新 agent 发新 token 覆盖注册后，旧 A 迟到请求被拒。
   */
  callerToken?: string;
  createdAt: number;
  // V0.11.1：最近活跃时间（run 结束 / send 时刷）——空闲回收 sweeper 按它判 TTL
  lastActiveAt: number;
  // V0.6.6 热更快照（原挂 RunningTaskRecord、会话跨 run 后归会话所有）
  startSnapshot: TaskFieldsSnapshot;
  /** 本会话创建时绑定的仓列表；缺省 = 老会话、不据此强制换 agent */
  repoPaths?: string[];
  /**
   * 本会话创建时绑定的提供方 id（V2a：task 切提供方后复用防线用）。
   * 缺省 = 老会话（V2a 前建的）、按落盘锚点逻辑兼容，不据此强制换 agent。
   */
  providerId?: string;
  /**
   * 本会话当前生效的模型 id（与 `model.id` 对齐，保留兼容）。
   */
  modelId?: string;
  /**
   * 本会话当前生效的完整模型选择（含 fast / thinking 等参数）。
   * 推进续用与热会话发送据此通过 modelEquals 判断是否切换了模型或参数。
   */
  model?: ModelSelection;
}

// V0.8.18：一个 action 正在后台跑的后置 check 句柄（见 task-runner 的 runActionPostCheck）
export interface RunningCheck {
  // 这个 check 属于哪个 action（结果有效性判定 + 去重用）
  actionId: string;
  // 停止 / 推进新 action / 被新一轮 wait 顶替时 abort、杀 lint/typecheck 子进程
  controller: AbortController;
  /**
   * 与本 check 同寿命的 postcheck claim——挂在 globalThis.runningChecks 同条目上，
   * 不再另开 module-local companion Map（Next route chunk / HMR 下会与 runningChecks 分裂，
   * abort 找不到 handle → claim 泄漏 busy）。
   */
  claimHandle?: ClaimHandle;
}

interface TaskRunnerGlobalState {
  // taskId → 运行中的 task 控制对象
  runningTasks: Map<string, RunningTaskRecord>;
  // V0.11：taskId → 跨 run 存活的 agent 会话（见 AgentSessionRecord）
  agentSessions: Map<string, AgentSessionRecord>;
  // taskId → 订阅者集合（watch-task 路由 subscribe）
  subscribers: Map<string, Set<TaskStreamListener>>;
  // V0.6：标记 task 即将被 force new agent（advanceTask forceNewAgent=true）
  // cancel 旧 run 时命中跳过 done、保留 SSE 通道给新 agent 用
  forkPendingTasks: Set<string>;
  // V0.8.18：taskId → 正在后台跑的后置 check（一个 task 同时只一个、新的顶旧的）
  runningChecks: Map<string, RunningCheck>;
  // 启动窗口「停止」竞态：Agent.create → 首条 send 返回并 runningTasks.set 之前，
  // cancelTaskRun 查不到活 run（rec.cancel 没人调）、closeTaskSession 也杀不掉飞行中的
  // send——若不记标记，UI 已标 cancelled/idle 但 agent 仍会注册进 runningTasks 继续跑
  // （线上实锤停后又跑数分钟）。只在「无 runningTasks entry」时由 cancelTaskRun 写入；
  // 新推进起跑时清掉（旧停止意图作废）；create 后 / consume 前各查一次消费。
  pendingStopRequests: Set<string>;
  /**
   * V2：internalStartAgent / sendToTaskSession / startOneShotQuestion 飞行窗口引用计数。
   * 用 Map 而非 Set——两个并发 sender 同 key 时，先返回者 end 不得把第二个「抹成不可见」，
   * 否则 stop 会误判无飞行消费者、清掉 pending，迟到的 send resolve 后复活 Agent。
   */
  startingTasks: Map<string, number>;
  /**
   * V12：per-task ownership（gen + currentOpId 合并）。
   * - gen：stop / DELETE / finalize 的 revoke 写入进程单调号（tombstone 不清除、 防 ABA）
   * - currentOpId：当前启动/运行链的 owner op id；后继 claim 覆盖 = 换主；null = 无人持有
   *
   * 旧 taskOpGenerations / taskStartOwners 两字段已删（gen 迁入本结构）。
   */
  taskOwnership: Map<string, TaskOwnershipState>;
  /**
   * 进程级单调 token（从 1 起）。revoke 时分配给 gen、永不重复、永不回到 0。
   * 与「无键默认 0」永远不相等 → DELETE 后旧 snap=0 恒 stale。
   */
  nextTaskOpToken: number;
  /**
   * RunningTaskRecord + AgentSessionRecord.instanceId 共用发号器（进程内单调）。
   * 每次 runningTasks.set / agentSessions.set 取号；旧 run 被强清后后继 B 拿新号，
   * 迟到收尾靠号比对让位（resume 同 agentId 时只能靠 instanceId 区分）。
   *
   * V12：TaskOpHandle.opId 也复用本发号器——同 action 双唤醒靠 opId 区分。
   */
  nextTaskRunInstanceId: number;
}

/**
 * V12 ownership 类型已迁入无环叶子模块 `./task-op`
 * （task-worktrees 静态 import 它、避 task-stream 循环；值与类型 re-export 见下）。
 */

// V12：2026-07-18 ownership 收敛——taskOpGenerations + taskStartOwners → taskOwnership
// V11：2026-07-18——taskStartOwners（per-start owner token，同 action 双唤醒）
// V10：2026-07-18——AgentSessionRecord.instanceId（与 run 共用发号器）
// V9：2026-07-18——nextTaskRunInstanceId（run owner 门控）
// V8：2026-07-18 ——nextTaskOpToken 进程级单调 + 删 clear（tombstone 防 ABA）
// V7：2026-07-18 加 taskOpGenerations + startingTasks 改 refcount Map（V1/V2）
// V6：2026-07-18 加 startingTasks Set（stop/DELETE 与 Agent.create 飞行窗口竞态）
// V5：2026-07-15 加 pendingStopRequests（停止按钮 vs 启动窗口竞态）
// V4：2026-07-07 V0.11 加 agentSessions（wait 退役、agent 会话跨 run 存活）
// V3：2026-06-22 V0.8.18 加 runningChecks（后置 check 异步化、bump 防 dev hot reload 拿到旧 state 缺字段）
// V2：2026-05-27 V0.6 上线、bump 版本号防 dev hot reload 拿到 V0.5 残留 state
const TASK_RUNNER_GLOBAL_KEY = "__flowshipTaskRunnerStateV12__";

const coerceStartingMap = (
  raw: Map<string, number> | Set<string> | undefined,
): Map<string, number> => {
  if (raw instanceof Map) return raw;
  // hot-reload 可能仍挂着 V6 的 Set——转成计数 1，避免起飞中任务突然「不可见」
  if (raw instanceof Set) {
    const m = new Map<string, number>();
    for (const id of raw) m.set(id, 1);
    return m;
  }
  return new Map();
};

const getRunnerState = (): TaskRunnerGlobalState => {
  const g = globalThis as unknown as Record<
    string,
    TaskRunnerGlobalState | undefined
  >;
  if (!g[TASK_RUNNER_GLOBAL_KEY]) {
    g[TASK_RUNNER_GLOBAL_KEY] = {
      runningTasks: new Map(),
      agentSessions: new Map(),
      subscribers: new Map(),
      forkPendingTasks: new Set(),
      runningChecks: new Map(),
      pendingStopRequests: new Set(),
      startingTasks: new Map(),
      taskOwnership: new Map(),
      nextTaskOpToken: 1,
      nextTaskRunInstanceId: 1,
    };
  }
  const state = g[TASK_RUNNER_GLOBAL_KEY]!;
  // 全字段兜底，两类来源都靠它：
  // 1. hot-reload：旧 chunk 可能写出缺字段 / Set 形态的半残 state；
  // 2. task-op（无环叶子模块）先于本模块被触达时，opGlobals() 会先建一个只带 ownership 字段的空壳——
  //    上面「key 不存在才完整初始化」对它不生效，下面这 5 个字段若不补，模块顶层缓存的
  //    runningTasks / agentSessions 等就是 undefined（任何 .get/.set 直接 TypeError）。
  // 铁律：只补缺失、永不替换已有的合法 Map/Set（task-op 与本模块都缓存了引用，替换即分叉）。
  if (!(state.runningTasks instanceof Map)) state.runningTasks = new Map();
  if (!(state.agentSessions instanceof Map)) state.agentSessions = new Map();
  if (!(state.subscribers instanceof Map)) state.subscribers = new Map();
  if (!(state.forkPendingTasks instanceof Set)) {
    state.forkPendingTasks = new Set();
  }
  if (!(state.runningChecks instanceof Map)) state.runningChecks = new Map();
  state.startingTasks = coerceStartingMap(
    state.startingTasks as Map<string, number> | Set<string> | undefined,
  );
  if (!state.pendingStopRequests) state.pendingStopRequests = new Set();
  if (!(state.taskOwnership instanceof Map)) {
    state.taskOwnership = new Map();
  }
  if (typeof state.nextTaskOpToken !== "number" || state.nextTaskOpToken < 1) {
    state.nextTaskOpToken = 1;
  }
  if (
    typeof state.nextTaskRunInstanceId !== "number" ||
    state.nextTaskRunInstanceId < 1
  ) {
    state.nextTaskRunInstanceId = 1;
  }
  return state;
};

export const runningTasks = getRunnerState().runningTasks;
// 「非属主轮」标记的寿命跟着 run 走（见 non-owner-turn-guard）：标记久没续期时问一句这个 task 的 run 还在不在。
// 登记在这里（runningTasks 的定义处）而不是 task-runner：只要这张表存在，探针就在；同名登记 = 热更新覆盖
registerNonOwnerRunProbe("task", (taskId) => runningTasks.has(taskId));
export const agentSessions = getRunnerState().agentSessions;
const subscribers = getRunnerState().subscribers;
export const forkPendingTasks = getRunnerState().forkPendingTasks;
export const runningChecks = getRunnerState().runningChecks;
export const pendingStopRequests = getRunnerState().pendingStopRequests;

const startingTasksMap = (): Map<string, number> => getRunnerState().startingTasks;
// taskOwnership 读写已迁入 ./task-op（同 globalThis key，同一份 Map）。

/** 启动飞行窗 +1（须在第一个 await 前同步调用） */
export const beginTaskStarting = (taskId: string): void => {
  const m = startingTasksMap();
  m.set(taskId, (m.get(taskId) ?? 0) + 1);
};

/** 启动飞行窗 -1；归零删键 */
export const endTaskStarting = (taskId: string): void => {
  const m = startingTasksMap();
  const n = (m.get(taskId) ?? 0) - 1;
  if (n <= 0) m.delete(taskId);
  else m.set(taskId, n);
};

export const isTaskStarting = (taskId: string): boolean =>
  (startingTasksMap().get(taskId) ?? 0) > 0;

/** 测试 / 异常清理：强制清零某 task 的 starting 计数 */
export const clearTaskStarting = (taskId: string): void => {
  startingTasksMap().delete(taskId);
};

// ----------------- 受限（只读）群答疑：旁路 agent 登记 -----------------
//
// 需求群里**非任务所有者**的提问会起一个只读 agent，它**不是这个 task 的 action run**：
// 不写 runStatus、不占 runningTasks、不进 agentSessions、不动 action——所以上面那几张表
// 一概不认识它（这正是它跟属主会话能安全并存的原因，见 restricted-question.ts）。
//
// 但「进程里还有没有这种旁路 agent 在飞」仍有两个硬需求，故单开这张轻量表：
//   1. **终态清理**：DELETE / finalize 会删 worktree，旁路 agent 必须先被叫停，
//      否则它在被删掉的 cwd 里继续跑（孤儿进程 + 写不进 events.jsonl）
//   2. **群侧串行**：入向路由据此让第二条群消息稍后再发——同一个 worktree 上并排起
//      好几个只读 agent 既烧额度又抢 IO，群里也只有一条对话线索。
//      ⚠️ 不是为了投递安全：回群登记的旁路条目**可以并存**、各按自己的 token 投递
//      （见 feishu-bridge/group-shared 的 token 化投递协议）
//
// ⛔ 不要把它接进 runStatus / 停止键 / advance 准入等 task 运行态判定——
//    第三轮双审的 P0 就是「旁路答疑染指 task 运行状态机」。

/** 一条在飞的受限答疑（cancelled 同时是它的事件落盘 lease） */
export interface RestrictedQuestionRun {
  /** 置 true 后：事件不再落盘、在飞的 run 被 cancel、启动链自裁 */
  cancelled: boolean;
  /** 中止在飞的 SDK run（还没 send 出去时是 no-op、靠 cancelled 自裁） */
  cancel: () => void;
}

const RESTRICTED_QUESTION_KEY = "__flowshipRestrictedQuestionRunsV1__";

const restrictedQuestionRuns = (): Map<string, Set<RestrictedQuestionRun>> => {
  const g = globalThis as unknown as Record<
    string,
    Map<string, Set<RestrictedQuestionRun>> | undefined
  >;
  if (!g[RESTRICTED_QUESTION_KEY]) g[RESTRICTED_QUESTION_KEY] = new Map();
  return g[RESTRICTED_QUESTION_KEY]!;
};

/**
 * 旁路在飞信号——**只服务 UI**（事件流的工具块该不该继续转圈）。
 *
 * 旁路 run 不写 runStatus，前端的 `isRunning` 却只看 runStatus → 旁路 agent 跑着的
 * 长 shell / 子代理会被判成脏数据、渲染成灰色「已中断」。信号从登记表这个唯一源发出，
 * 表变了必发、不会与真实在飞状态漂移；watch-task bootstrap 也按同一张表补发一帧
 * （中途打开页面 / 断线重连的补位）。
 *
 * ⛔ 仍然不许把这张表接进 runStatus / 停止键 / 推进准入——那是上一轮拆掉的耦合。
 */
const publishRestrictedRunSignal = (taskId: string): void => {
  publish(taskId, {
    kind: "restricted_run",
    active: hasRestrictedQuestionInFlight(taskId),
  });
};

export const registerRestrictedQuestion = (
  taskId: string,
  run: RestrictedQuestionRun,
): void => {
  const m = restrictedQuestionRuns();
  const set = m.get(taskId) ?? new Set<RestrictedQuestionRun>();
  set.add(run);
  m.set(taskId, set);
  publishRestrictedRunSignal(taskId);
};

export const unregisterRestrictedQuestion = (
  taskId: string,
  run: RestrictedQuestionRun,
): void => {
  const m = restrictedQuestionRuns();
  const set = m.get(taskId);
  if (!set) return;
  set.delete(run);
  if (set.size === 0) m.delete(taskId);
  // 还有别的旁路 run 在飞时仍是 active——信号按表算、不按「我退出了」算
  publishRestrictedRunSignal(taskId);
};

/** 这个 task 此刻有受限群答疑在飞吗（群入向串行判定用） */
export const hasRestrictedQuestionInFlight = (taskId: string): boolean =>
  (restrictedQuestionRuns().get(taskId)?.size ?? 0) > 0;

/**
 * 叫停某 task 名下全部受限群答疑（DELETE / finalize 这种要删 worktree 的终态收尾调）。
 * 只发信号、不等它退出——要等请配 {@link waitForRestrictedQuestionsToStop}。
 */
export const cancelRestrictedQuestions = (taskId: string): void => {
  const set = restrictedQuestionRuns().get(taskId);
  if (!set) return;
  for (const run of set) {
    run.cancelled = true;
    try {
      run.cancel();
    } catch {
      /* noop */
    }
  }
};

/**
 * 等旁路答疑真退出（对齐 {@link waitForTaskToStop} 的用法：cancel 只是发信号、
 * 收尾链的 finally 还可能往 events.jsonl 落一笔——不等它就 rm 会边写边删撞车）。
 * @returns false = 超时仍在飞
 */
export const waitForRestrictedQuestionsToStop = async (
  taskId: string,
  timeoutMs = 8000,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (hasRestrictedQuestionInFlight(taskId)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
};

// resource job + quarantine 实现在 resource-jobs.ts（避环）；此处 re-export
export {
  beginResourceJob,
  endResourceJob,
  hasResourceJobs,
  clearResourceJobs,
  registerJobAbort,
  revokeResourceJobs,
  joinResourceJobs,
  markWorkspaceQuarantined,
  isWorkspaceQuarantined,
  clearWorkspaceQuarantine,
  acquireTerminalCleanup,
  holdTerminalCleanup,
  releaseTerminalCleanup,
  hasTerminalCleanup,
  getTerminalCleanupPhase,
  isTerminalCleanupGenValid,
  isTerminalCleanupHandleValid,
  markTerminalCleanupExecuting,
  invalidateTerminalCleanupForReopen,
  waitUntilResourceJobsCleared,
  getResourceJoinTimeoutMs,
  setResourceJoinTimeoutMsForTest,
  DEFAULT_RESOURCE_JOIN_MS,
} from "./resource-jobs";
export type {
  ResourceJobHandle,
  JoinResourceJobsResult,
  InvalidateCleanupResult,
  TerminalCleanupPhase,
  TerminalCleanupHandle,
  AcquireTerminalCleanupResult,
} from "./resource-jobs";

// V12 ownership 实现住在无环叶子模块 `./task-op`（零依赖、任何方向 import 都不构环；
// task-worktrees 直接静态 import 它，不再动态 import 本模块——之前动态躲环在 Turbopack
// dev 下会拿到半初始化 namespace 导致 `snapshotTaskOp is not a function`）。
// 其它调用方继续从本模块 import——re-export 保持兼容。
export {
  allocTaskRunInstanceId,
  claimTaskOp,
  getTaskOpGeneration,
  isTaskOpCurrent,
  releaseTaskOpIf,
  snapshotTaskOp,
} from "./task-op";
export type { TaskOpHandle, TaskOwnershipState } from "./task-op";

/**
 * V12 stop/DELETE/finalize：bump gen + currentOpId 置 null
 * （所有在飞 op / 快照立即失效）。：tombstone 保留、永不 clear 键。
 */
export const revokeTaskOps = (taskId: string): void => {
  const s = getRunnerState();
  const cur = s.taskOwnership.get(taskId);
  s.taskOwnership.set(taskId, {
    gen: s.nextTaskOpToken++,
    currentOpId: null,
    claimSeq: cur?.claimSeq ?? 0,
  });
};

// ----------------- publish / subscribe -----------------

/**
 * 全局 tap（飞书桥接 outbound 等旁路用）：publish 时无论有无 per-task SSE 订阅者都会 fanout。
 * 与 per-task subscribers 分 key 挂 globalThis——热重载不丢、也不污染 TaskRunnerGlobalState 形状。
 */
export type AllTaskStreamListener = (
  taskId: string,
  ev: TaskStreamEvent,
) => void;

const ALL_STREAM_LISTENERS_KEY = "__flowshipAllTaskStreamListenersV1__";

const getAllStreamListeners = (): Set<AllTaskStreamListener> => {
  const g = globalThis as unknown as Record<
    string,
    Set<AllTaskStreamListener> | undefined
  >;
  if (!g[ALL_STREAM_LISTENERS_KEY]) {
    g[ALL_STREAM_LISTENERS_KEY] = new Set();
  }
  return g[ALL_STREAM_LISTENERS_KEY]!;
};

/** 订阅所有 task 的流事件；返取消函数。dev HMR 下调用方须自做幂等（见 feishu-bridge/outbound）。 */
export const subscribeAllTaskStreams = (
  listener: AllTaskStreamListener,
): (() => void) => {
  const set = getAllStreamListeners();
  set.add(listener);
  return () => {
    set.delete(listener);
  };
};

// ----------------- 存储降级状态（事件写盘失败；逻辑见下方「存储降级」一节） -----------------

const STORAGE_DEGRADED_KEY = "__flowshipStorageDegradedV1__";

interface StorageDegradedState {
  /**
   * 当前是否处于降级。恢复只把它翻成 false、**不删记录**：节流时钟要跨「失败 → 恢复 → 又失败」保留，
   * 否则磁盘临界（小事件写得进、大事件写不进）成败交替时，每次失败都被当成「首次降级」重新弹提示（审查 AI 预审 F1）。
   * 记录只在任务被删（task_deleted）时整条清掉。
   */
  degraded: boolean;
  /** 最近一次失败的 errno 码（降级中 = 当前码；已恢复 = 上次的码，仅作记录） */
  code: string;
  /** 最近一次写失败的时间；恢复的粘滞窗口（STORAGE_RECOVER_STICKY_MS）从这里起算 */
  lastFailAt: number;
  /** 上次发 error toast 的时间（0 = 还没发过）；磁盘满时每个增量都在失败，toast 必须节流 */
  lastNoticeAt: number;
}

const getStorageDegradedMap = (): Map<string, StorageDegradedState> => {
  const g = globalThis as unknown as Record<
    string,
    Map<string, StorageDegradedState> | undefined
  >;
  if (!g[STORAGE_DEGRADED_KEY]) {
    g[STORAGE_DEGRADED_KEY] = new Map();
  }
  return g[STORAGE_DEGRADED_KEY]!;
};

/**
 * 实时推流前的凭据脱敏（R1-01）：增量帧不经 appendEventLine（瞬时推送 / 延迟合并后才落盘），
 * agent 读 config.json / company-env.json 取出（或误打印）的 gitToken / apiKey / 公司环境密码会在屏幕上、飞书回流里实时明文显示。
 * publish 是 SSE（per-task 订阅）与全局 tap（飞书 outbound / 群回流）的唯一扇出点，在这里统一滤。
 *
 * - `assistant_delta` / `thinking_delta` / `error`：文本字段精确值替换；
 * - ephemeral 事件帧（`tool_output_delta`、boot 进度等，id 以 `ephemeral_` 开头）：
 *   命中才深拷贝脱敏（调用方可能还握着原对象）；
 * - `background_subagents`（后台子代理清单，纯内存不落盘）：命中才深拷贝脱敏；
 * - 落盘事件帧（`event`）已在 appendEventLine 脱敏，这里不重复扫；
 * - 其余帧（task / action / done …）不是文本流，不处理。
 * 未命中 / 没配凭据：返回同一个对象，零拷贝。局限见 event-secret-redact.ts 头注释
 *（token 被切在两个相邻增量帧里时单帧无法匹配）。
 */
const redactStreamEvent = (ev: TaskStreamEvent): TaskStreamEvent => {
  switch (ev.kind) {
    case "assistant_delta":
    case "thinking_delta": {
      const text = redactSecretsInText(ev.text);
      return text === ev.text ? ev : { ...ev, text };
    }
    case "error": {
      const message = redactSecretsInText(ev.message);
      return message === ev.message ? ev : { ...ev, message };
    }
    case "background_subagents": {
      // 后台子代理清单里的 description 是模型填的（可能抄进 prompt 里的凭据）；这帧不落盘、不经
      // appendEventLine，落盘事件与过程记录里同样的文本都脱敏了，实时帧不能成为唯一的明文出口。
      // bootstrap 补帧不走 publish，由 getBackgroundSubagentSnapshot 自己脱敏
      const jobs = redactCopyIfHit(ev.jobs);
      return jobs === ev.jobs ? ev : { ...ev, jobs };
    }
    case "event": {
      const e = ev.event;
      if (e.kind !== "tool_output_delta" && !e.id.startsWith("ephemeral_")) {
        return ev;
      }
      const safe = redactCopyIfHit(e);
      return safe === e ? ev : { ...ev, event: safe };
    }
    default:
      return ev;
  }
};

export const publish = (taskId: string, rawEv: TaskStreamEvent): void => {
  // 任务删了，存储降级记录整条清掉（恢复只翻标志、不删记录，所以这里是唯一的清理点；否则 globalThis Map 只增不减）
  if (rawEv.kind === "task_deleted") getStorageDegradedMap().delete(taskId);
  // 脱敏失败绝不能挡推流（凭据文件读不到时 redact 内部已吞错；这里兜底防意外抛出）
  let ev = rawEv;
  try {
    ev = redactStreamEvent(rawEv);
  } catch (err) {
    console.error("[task-stream] 推流脱敏失败、按原帧推送:", err);
  }
  const set = subscribers.get(taskId);
  if (set && set.size > 0) {
    for (const listener of set) {
      try {
        listener(ev);
      } catch (err) {
        console.error("[task-stream] subscriber listener threw:", err);
      }
    }
  }
  // 全局 tap：无 SSE 订阅时也要喂给旁路（outbound 不能依赖有人开着 watch）
  const all = getAllStreamListeners();
  if (all.size === 0) return;
  for (const listener of all) {
    try {
      listener(taskId, ev);
    } catch (err) {
      console.error("[task-stream] all-stream listener threw:", err);
    }
  }
};

/**
 * envelope sink 唯一入口——同步执行 lease，true 才 publish。
 * 线性化：无 await；失主不得清掉新主的 streaming UI / 发迟到 envelope。
 * 本波先导出 + 单测；下一波业务调用点接线。
 */
export const publishIfCurrent = (
  taskId: string,
  lease: () => boolean,
  ev: TaskStreamEvent,
): boolean => {
  if (!lease()) return false;
  publish(taskId, ev);
  return true;
};

export const publishTaskStreamEvent = (
  taskId: string,
  ev: TaskStreamEvent,
): void => publish(taskId, ev);

export const subscribeTaskStream = (
  taskId: string,
  listener: TaskStreamListener,
): (() => void) => {
  let set = subscribers.get(taskId);
  if (!set) {
    set = new Set();
    subscribers.set(taskId, set);
  }
  set.add(listener);
  return () => {
    const cur = subscribers.get(taskId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) subscribers.delete(taskId);
  };
};

// ----------------- 存储降级（事件写盘失败） -----------------
//
// R14 B2-2（Q9-01 = Q15-02）。旧行为：events.jsonl 写失败（磁盘满 / 只读 / IO 错误）→ writeEventAndPublish
// 吞错返回 null，而 publish 挂在「写成功」之后——这条输出既没落盘、界面上也看不到，agent 却照常往下跑，
// 用户什么提示都没有。现在：
//   ① 没落盘的事件**仍然 publish**（带 id / ts、不带 seq）：在线的人这一刻看得见，只是刷新 / 重启后读不回来；
//   ② 任务级「存储降级」标志（仅内存、重启即清）+ `storage_degraded` 流帧（只在「原先没降级」或错误码变了才发；
//      bootstrap 无条件补发当前值），界面顶部红条常驻，直到存储恢复；
//   ③ 提示 toast（`error` 帧）首次降级就发，之后每 60s 至多一条——磁盘满时每个增量都在失败，不能刷屏。
//      节流时钟跨「失败 → 恢复 → 又失败」保留（恢复只翻标志、不删记录，见 StorageDegradedState.degraded）；
//   ④ 恢复带粘滞：距最近一次写失败不足 STORAGE_RECOVER_STICKY_MS 的成功写不算恢复（红条保持、不发 degraded:false）——
//      磁盘临界时小事件写得进、大事件写不进，成败会交替，不粘滞红条会跟着闪（审查 AI 预审 F1）。
// 只认「磁盘类」errno；其它写入错误保持旧行为（调用方 warn、不推、不置标志）。
// 范围：经 writeEventAndPublish / writeOwnedEventAndPublish / writeUserEventAndPublishStrict 写的事件；
// 其它直接调 appendEvent 的路径不在此列（清单见 docs/HANDOFF.md 的 B2-2 小节）。

const STORAGE_NOTICE_INTERVAL_MS = 60_000;
/** 恢复粘滞窗口：距最近一次写失败不足这么久的成功写，不算「存储恢复」（红条保持、不发 degraded:false）。 */
const STORAGE_RECOVER_STICKY_MS = 10_000;

/** 算「磁盘类」写失败的 errno：磁盘满 / 配额 / 只读 / IO 错误 / 权限 / 被占用（瞬时重试穿透后）。 */
const STORAGE_WRITE_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "EIO",
  "EACCES",
  "EPERM",
  "EBUSY",
]);

export const storageWriteErrorCode = (err: unknown): string | null => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && STORAGE_WRITE_ERROR_CODES.has(code)
    ? code
    : null;
};

/** 某任务当前的存储降级状态；没降级 = null。watch-task bootstrap 补帧用。 */
export const getStorageDegraded = (
  taskId: string,
): { code: string } | null => {
  const state = getStorageDegradedMap().get(taskId);
  return state?.degraded ? { code: state.code } : null;
};

/** 测试专用：清空全部降级标志（不发帧）。 */
export const __resetStorageDegradedForTests = (): void => {
  getStorageDegradedMap().clear();
};

const markStorageDegraded = (
  taskId: string,
  code: string,
  opts: { notice: boolean },
): void => {
  const map = getStorageDegradedMap();
  const prev = map.get(taskId);
  const now = Date.now();
  const notice =
    opts.notice &&
    (!prev || now - prev.lastNoticeAt >= STORAGE_NOTICE_INTERVAL_MS);
  map.set(taskId, {
    degraded: true,
    code,
    lastFailAt: now,
    lastNoticeAt: notice ? now : (prev?.lastNoticeAt ?? 0),
  });
  // 状态帧：原先没降级（首次，或已恢复后又失败）/ 错误码变了（磁盘满 → 变只读）才发，持续失败不刷帧
  if (!prev?.degraded || prev.code !== code) {
    publish(taskId, { kind: "storage_degraded", degraded: true, code });
  }
  if (notice) {
    publish(taskId, {
      kind: "error",
      message: describeStorageDegraded(code).title,
      // 仅提示、不代表 run 失败：飞书私聊桥看到普通 error 帧会把进行中的回复卡片收尾成失败（还挂「重试」按钮）
      advisory: true,
    });
  }
};

/**
 * 事件写盘成功 = 存储可能恢复了：翻标志并告诉界面收起红条。热路径——没降级时只是一次 Map.get。
 * 恢复只翻 `degraded`、不删记录（节流时钟要保留）；且带粘滞：距最近一次写失败不足
 * STORAGE_RECOVER_STICKY_MS 的成功写不算恢复——磁盘临界时成败会交替，不粘滞红条会跟着闪。
 */
const clearStorageDegradedOnCommit = (taskId: string): void => {
  const state = getStorageDegradedMap().get(taskId);
  if (!state || !state.degraded) return;
  if (Date.now() - state.lastFailAt < STORAGE_RECOVER_STICKY_MS) return;
  state.degraded = false;
  publish(taskId, { kind: "storage_degraded", degraded: false });
};

/** write* 的 onCommitted：与落盘同序推事件 + 顺带确认存储恢复。 */
const publishCommittedEvent = (
  taskId: string,
  event: TaskEvent,
  origin?: string,
): void => {
  publish(taskId, { kind: "event", event, ...(origin ? { origin } : {}) });
  clearStorageDegradedOnCommit(taskId);
};

/**
 * best-effort 写入路径的 onPersistFailed：没落盘的事件仍推给在线订阅者，并置存储降级标志。
 * 非磁盘类错误什么都不做（沿用旧行为：调用方 warn）。
 *
 * 推之前**必须自己再脱敏**：落盘前的脱敏是 appendFile 的参数求值时原地做的——序列化若在那之前就抛了，
 * 事件根本没被脱敏；而 `redactStreamEvent` 对普通 event 帧默认「已在落盘时脱敏」、不再扫。
 */
const handleEventPersistFailed = (
  taskId: string,
  event: TaskEvent,
  err: unknown,
  origin?: string,
): void => {
  const code = storageWriteErrorCode(err);
  if (!code) return;
  let safe: TaskEvent | null = null;
  try {
    safe = redactCopyIfHit(event);
  } catch (redactErr) {
    // 宁可这一条不推，也不让凭据明文进推流 / 飞书回流
    console.error("[task-stream] 未落盘事件脱敏失败、不推送：", redactErr);
  }
  if (safe) {
    publish(taskId, {
      kind: "event",
      event: safe,
      ...(origin ? { origin } : {}),
    });
  }
  markStorageDegraded(taskId, code, { notice: true });
};

// 持久化 + publish 一体（防御性吞错、不让 IO 抖动挡 SDK 主流程）
// V0.6.27：appendEvent 改返回 event 本身（轻量路径、不再 hydrate 全量 Task）
/**
 * 持久化 + publish 一体（防御性吞错）。
 *
 * owner 语境请改用 {@link writeOwnedEventAndPublish}（lease 必填）。
 * 本函数保留可选 lease 以兼容存量接线；无 lease = 用户操作 / 终态 owner 无条件语义。
 * append 返 null（含 ENOENT）时不 publish。
 * publish 作为 onCommitted 进 append 链——写行成功后、链释放前同步推送，
 * 与磁盘顺序一致（不再等 meta.updatedAt touch 返回后才 publish）。
 * 磁盘类写失败（磁盘满 / 只读 / IO 错误…，见「存储降级」一节）：仍返回 null，
 * 但这条没落盘的事件会照样 publish 给在线订阅者，并置存储降级标志。
 */
export const writeEventAndPublish = async (
  taskId: string,
  ev: Omit<TaskEvent, "id" | "ts" | "seq">,
  lease?: () => boolean,
): Promise<TaskEvent | null> => {
  try {
    // publish 进 OrderedEventCommit 链，不再在 await append 之后另推
    return await appendEvent(
      taskId,
      ev,
      lease,
      (event) => publishCommittedEvent(taskId, event),
      (event, err) => handleEventPersistFailed(taskId, event, err),
    );
  } catch (err) {
    console.warn(
      `[task-stream] writeEventAndPublish 失败 task=${taskId} kind=${ev.kind}：`,
      err,
    );
    return null;
  }
};

/**
 * 用户输入落盘（correctness-critical）——append 失败不得伪装成功。
 *
 * - ENOENT / 任务已删 / lease 拒写 → 返 null（调用方按 404/410 处理）
 * - 其它 IO 错误（EIO / ENOSPC / EACCES…）→ **抛错**，由 route 决定 5xx 或 persistWarning
 *
 * best-effort 日志 / 系统提示继续用 {@link writeEventAndPublish}（吞错返 null）。
 */
export const writeUserEventAndPublishStrict = async (
  taskId: string,
  ev: Omit<TaskEvent, "id" | "ts" | "seq"> & { id?: string },
  lease?: () => boolean,
): Promise<TaskEvent | null> => {
  // 不吞错：appendEvent 已对非 ENOENT 透传 throw
  return await appendEvent(
    taskId,
    ev,
    lease,
    (event) => publishCommittedEvent(taskId, event),
    // 用户输入落盘失败：调用方照旧拿到抛错（route 给 5xx / persistWarning，语义不变）。
    // 这里只置存储降级标志（红条）：不推这条没落盘的用户消息（send 前失败要让用户重试，推了反而重复），
    // 也不发 toast（route 已经在告诉用户）
    (_event, err) => {
      const code = storageWriteErrorCode(err);
      if (code) markStorageDegraded(taskId, code, { notice: false });
    },
  );
};

/** send 后落盘失败时 HTTP body 用的固定文案 */
export const PERSIST_WARNING_DELIVERED =
  "已送达但持久化失败" as const;

/** send 前落盘失败时 HTTP 错误文案 */
export const PERSIST_FAIL_RETRY_MESSAGE = "消息保存失败、请重试" as const;

/**
 * owned 事件 sink——lease 必填，缺省即编译失败。
 * 内部走带 lease 的 appendEvent；失主 / ENOENT 不写盘、不 publish。
 * publish 同样进 append 链（与 writeEventAndPublish 同序协议）。
 *
 * @param origin 旁路 run 的身份 token（属主主链不传）——见 TaskStreamEvent.origin。
 *   挂在 publish 出去的 envelope 上；同时（默认）把它写进事件 `meta.groupRun` 落盘，
 *   UI 据此把答疑旁路 run 的整轮事件从主流折叠掉（见 group-contract.ts 的 GROUP_RUN_META_KEY）。
 * @param opts.tagGroupRun 传 false = 只用 origin 防「误投进回群登记」、**不**打 groupRun 标。
 *   审计结论（2026-10-14）：传 origin 的调用方共三类——
 *   ① restricted-question 本体（info / error）② sdk-message-handler（thinking / assistant_message /
 *   tool_call / tool_result / info，origin 由 restricted-question 透传，属主主链不传）：这两类就是答疑 run
 *   的事件，该打标；③ group-route 排队回放失败写的 ok:false 汇总（origin 是随机串、只为防投递）：
 *   它是要在群问答卡 / 主流里看见的汇总，不能被折叠，必须传 `{ tagGroupRun: false }`。
 */
export const writeOwnedEventAndPublish = async (
  taskId: string,
  lease: () => boolean,
  // id 可选：预先指定（thinking 事件复用实时帧里的 eventId），缺省现生成，见 appendEvent
  ev: Omit<TaskEvent, "id" | "ts" | "seq"> & { id?: string },
  origin?: string,
  opts?: { tagGroupRun?: boolean },
): Promise<TaskEvent | null> => {
  // 与 feishu-bridge/group-contract.ts 的 GROUP_RUN_META_KEY 保持一致：
  // task-stream 是服务端基础模块，不反向依赖 feishu-bridge，所以这里写字面量
  const GROUP_RUN_KEY = "groupRun";
  const toWrite =
    origin && opts?.tagGroupRun !== false
      ? {
          ...ev,
          // 事件自带的 meta 字段一个都不覆盖（含调用方自己已写了 groupRun 的情况）
          meta: { [GROUP_RUN_KEY]: origin, ...(ev.meta ?? {}) },
        }
      : ev;
  try {
    return await appendEvent(
      taskId,
      toWrite,
      lease,
      (event) => publishCommittedEvent(taskId, event, origin),
      (event, err) => handleEventPersistFailed(taskId, event, err, origin),
    );
  } catch (err) {
    console.warn(
      `[task-stream] writeOwnedEventAndPublish 失败 task=${taskId} kind=${ev.kind}：`,
      err,
    );
    return null;
  }
};

// ----------------- runner 状态小工具 -----------------

/**
 * stop 专用：把这个 task 在飞的 run 里「已缓冲、还没落盘」的半截思考 + 正文落盘（没有 run / 没有半截内容 = no-op）。
 * **必须在 revokeTaskOps 之前调用、且调用时不要 await**——它同步取走 buffer，之后 revoke 才不会让半截输出随 lease 失主丢掉；
 * 调用方在 revoke 之后再 await 返回的 Promise（保证半截回复先于「用户停止了」那条 info 落盘）。绝不抛。
 */
export const flushRunningTaskPartialOutput = async (taskId: string): Promise<void> => {
  const rec = runningTasks.get(taskId);
  if (!rec?.flushPartialOutput) return;
  try {
    await rec.flushPartialOutput();
  } catch (err) {
    console.warn(`[task-stream] task=${taskId} flushRunningTaskPartialOutput 失败：`, err);
  }
};

// 等某 task 的 run 真正退出（cancel 后 runningTasks entry 由 run 的 finally 清）
export const waitForTaskToStop = async (
  taskId: string,
  timeoutMs = 8000,
): Promise<boolean> => {
  const rec = runningTasks.get(taskId);
  if (!rec) return true;
  const start = Date.now();
  while (runningTasks.has(taskId)) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
};

/**
 * V0.5.7 沿用：强制清除 in-memory runner state（dev hot reload / 手改 meta.json 后用）
 * 调用方负责对 task 当前是否真的活做判断、本函数不验证。
 *
 * 仍删 forkPendingTasks——强清的调用方（advance 等满 5s）紧接着起 B，
 * 「B 等 A」标记语义已耗尽。旧 A 迟到收尾不再依赖 fork 标记识别后继，
 * 改靠 RunningTaskRecord.instanceId 门控（见 consumeSessionRun）。
 *
 * ## Session 所有权协议（与 abortStuckRunForSend / closeMySession 对照）
 * - **forceClear**：主动换主——runner + session 一起清，关会话是本函数职责
 *   （后继会建新 session / 新 instanceId）。
 * - **abortStuckRunForSend**：假死恢复——只 CAS 删 stuck runner，**刻意保留 session**
 *   给后继 send 复用；关会话不归它。
 * - **被 supersede 的旧 consume**：只 cancel 自己的 run；若表内 session instance
 *   仍是入场记下的那份，禁止 close（会话已交给 / 留给后继持有者）。
 * 铁律：session 的关闭只能由当前持有者执行；完成信号只能由最终提交者发出。
 *
 * ## 「别人的内容在驱动」标记（non-owner-turn-guard）：**强清不碰标记**（第十五轮评审 P3-1）
 * 强清只是把旧 run 摘出表、把会话从表里删掉——它**不让旧 run 停**：一次性前驱（oneshot / question run）不在 agentSessions、agent 不会被关，
 * 被摘出表的 consume 也还在跑；而电脑操作闸（desktop/tools.ts 的 `desktopDeniedInNonOwnerTurn`）只按 taskId 上的标记判、不核对 callerToken
 * （第十八轮起咽喉另有按 callerToken 拒的过期会话闸；第十八轮当时它管不到这一段——后继的 token 还没装上之前，旧 run 的 token 仍是表里「当前」那个，这一段只剩标记在罩；第十九轮评审 R19-3 起强清同步作废旧 token，闸现在也罩住这一段，见下）。所以在这里清标记会让这个被强清的活 run 在后继真正起跑之前照样能调 desktop_*（操作所有者的电脑）——这是第十五轮定分工时的理由；现在有了 token 作废，清不清标记对**过期会话闸圈住的那几类调用**（`desktop_*` 除收尾、`groupOpenTurnToolDenied` 命中者）的旧 run 已无影响；闸没圈的（`browser_navigate` / `click` / `type` / `upload` 等，handler 自己不核对 token）旧 run 在标记没了之后本来就不再受限，这条与清不清标记也无关（第二十轮评审 R20-7：此前写「已无影响」偏满，详见 non-owner-turn-guard.ts 头注释「已知边界」里 `beginNonOwnerTurn` 覆盖那一项）。「属主新启动才清」的分工没改、改它没有收益。
 * 第十四轮评审 P3-3 曾在这里 `clearNonOwnerTurn`（理由：会话是本函数自己摘的、不经 closeTaskSession，调用方随后的 closeTaskSession 看不到会话、
 * 到不了它清标记的那一行，属主的新启动会带着旧标记跑），第十五轮评审 P3-1 指出那个修法引入了上面这个窗口，改成下面的分工：
 *  · 强清不碰标记——被强清的旧 run 在后继起跑之前继续受限；
 *  · 属主自己的新启动在 `internalStartAgent` 里、首次 `send` 之前清（与它之间无 await；与 task 型属主 send 起点的 `clearNonOwnerTurn` 同口径）；
 *  · 外来内容驱动的新启动（foreignContentTurn）在同一位置重新登记（登记会覆盖旧标记，没有空窗）；
 *  · 旧 run 迟到的收尾按 token 摘（token 对不上就空过），不会清掉后继的标记。
 * 代价：强清之后到后继 send 之前，属主自己的系统工具也被旧标记限制——这一段后继还在建 agent，没有属主的 run 在用它；建 agent 失败时标记留到下一次属主 send 起点 / 推进 / TTL。
 * 残余的收口（第十八轮，第十六轮评审 P3-T2；用户授权按推荐处理；第十九轮评审 R19-3 订正了此前「已收口」偏满的说法）：后继 send 处清掉标记之后，被强清的旧 run 若**仍然活着**，它此后调 desktop_* 本来不再受标记限制——强清前已 `cancel()` 并等了 5 秒，
 * 而系统自己给「取消之后 run 收尾」留的宽限 30 秒（`CANCEL_WAIT_GRACE_MS`，run-wait.ts）**只罩 `run.wait()`**——计时要等 stream 循环结束、进到 `cancelEscape.wait(run)` 才开始，流阶段（工具调用恰好发生在这）没有这个上限、只有 24h 硬顶（第十七轮评审 N1）；
 * `wait()` 阶段正常毫秒～秒级、卡住时 5 秒到不了。所以「强清时旧 run 还没收完」不是没有现实路径的状态。
 * 收口方式（**不**碰 SDK 层去让强清真停旧 run，而是在咽喉按 callerToken 拒）：`flowship-tools.ts` 的 `invokeFlowshipTool` 对「标记会拒的那几类调用」（`isStaleSessionRestrictedCall`：desktop_* 除收尾、
 * `groupOpenTurnToolDenied` 命中的那几个）核对 `matchExpectedCallerToken(taskId, callerToken)`。callerToken 表 `expectedCallerTokens`（chat-pending.ts）是 task / chat / 一次性问答**共用的同一张进程级表**，
 * 表是**单槽**（一个 taskId 一个 token），被强清的旧 run 的 token 一旦不是表里那个、再调这些工具就只得到 `CALLER_MISMATCH_ERROR`。
 *
 * **强清要自己作废旧 token**（第十九轮评审 R19-3；第十八轮漏了这一步，注释还写成「后继的 token 在属主新启动清标记之前就已装好」——对 task 的属主 send 起点与强清残局不成立）：
 * 本函数把会话从 `agentSessions` 里删掉，随后调用方的 `closeTaskSession` 看到的是「没有会话」，到不了它摘 notifier / handler / token 的那几行，
 * 旧 token 于是在后继 `installSessionIfCurrent` 装上新 token 之前一直是表里「当前」那个——这段（含后继创建失败的整个残局）旧 run 的受限调用仍能过闸，
 * 正是第十八轮要堵的那类窗口。所以这里同步 `invalidateCallerToken(taskId)`（与 stop 同一个函数、只摘 token、不叫醒 `wait`）：
 * 旧 run 的受限调用从强清这一刻起 fail-closed，不必等后继装好。三个调用点都发生在后继的 `Agent.create` / `installSessionIfCurrent` **之前**，不会误摘后继刚装的 token
 * （`tests/task-forceclear-keeps-marker.test.ts` 钉着「强清之后、后继装好之前，旧 run 的受限调用已被拒」，`stale-session-gate.test.ts` 钉着函数体里有这一步）。
 * 摘 token 后表里没有 token：`schedule` / `advance_next` / `set_owner_note` 这类自己核对 token 的工具对旧 run 也一并 fail-closed（与「会话被接管」同一语义，本来就该如此）。
 *
 * **仍管不到的一条**：`abortStuckRunForSend`（假死恢复）**刻意保留 session** 给后继 send 复用——新旧 run 共用同一个 token，闸区分不了「同一个会话里被放弃的 run」。
 * 窗口 = 假死 run 被中止之后仍在跑、且后继属主 send 已清掉标记；它防的是「被接管的会话」，不是这个。未做的原因：要区分得给每个 run 一个独立身份并改 `callerToken` 的颁发方式，
 * 动的是所有工具的 token 核对口径，超出本轮范围；现状与引入过期会话闸之前一致（没有退化），如实记在 COMPUTER-USE.md / HANDOFF。
 *
 * 钉着：`tests/stale-session-gate.test.ts`（单元 + 咽喉 + 故事 + 源码结构）与 `tests/task-forceclear-keeps-marker.test.ts` 的 task 真链路用例（强清 → 属主新启动 → 旧 run 调 desktop_screenshot / browser_evaluate 被拒、后继照常）。
 * 三个调用点：advanceTask、resumeCurrentActionCore（等旧 run 满 5 秒）、internalStartAgent 的前驱处理（cancel 后等满 5 秒）。
 */
export const forceClearStaleRunnerState = (taskId: string): void => {
  runningTasks.delete(taskId);
  forkPendingTasks.delete(taskId);
  pendingStopRequests.delete(taskId);
  // R19-3：作废旧 token（见函数头注释）；必须与上面的摘表在同一个同步段里、且早于任何 await
  invalidateCallerToken(taskId);
  // V0.11：连会话一起强清（agent close 尽力而为）——主动换主场景
  const session = agentSessions.get(taskId);
  if (session) {
    agentSessions.delete(taskId);
    try {
      session.agent.close();
    } catch {
      /* noop */
    }
  }
};
