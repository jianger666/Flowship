/**
 * chat 用户消息注入（从 chat-reply route 抽出）
 *
 * HTTP 路由与飞书桥接 router 共用同一套逻辑，保证行为零漂移。
 * main R29~R42 message-operation 协议的完整实现在此；route 仅薄壳。
 *
 * `userReplyMetaExtra` 供桥接写入 `meta.source: "feishu"` 等标记：
 *   - persistUserReply 合并进 user_reply.meta
 *   - enqueue 条目携带 extraMeta（flush / 队列优先补给落盘时再合并）
 */

import type { ModelSelection } from "@cursor/sdk";

import {
  commitDerivedChatTitle,
  getTask,
  setTaskRunStatus,
} from "@/lib/server/task-fs";
import { newEventId } from "@/lib/server/task-fs-core";
import {
  BOOT_TEXT_RESUME,
  BOOT_TEXT_SEND,
  publishBootProgress,
} from "@/lib/server/boot-progress";
import { isCursorProvider } from "@/lib/types";
import { saveImageAttachments } from "@/lib/server/task-artifacts";
import { contextDocsSignature, matchesDeliveredContextDocsSig, signedContextDocs } from "@/lib/context-docs-signature";
import {
  deriveChatTitleFromMessage,
  isPlaceholderChatTitle,
} from "@/lib/task-display";
import {
  cancelChatRun,
  composeChatPrompt,
  deliverToKeepAliveWait,
  forceClearChatRun,
  computeCurrentActiveMcpConfigSig,
  getChatRunContextDocsSignature,
  getChatRunDisabledMcp,
  getChatRunMcpConfigSig,
  getChatRunInstanceId,
  getChatRunModel,
  getChatRunProvider,
  getChatRunRepoPaths,
  hasChatSession,
  isChatQueueDraining,
  isChatRunActive,
  isChatSendBusy,
  isWaitingForNextMessage,
  reclaimChatSessionsForWatermark,
  releaseChatRunClaim,
  resumeChatSession,
  runChatSession,
  sendChatMessage,
  waitForChatToStop,
} from "@/lib/server/chat-runner";
import { CHAT_WATERMARK_SOFT_RATIO } from "@/lib/server/chat-reclaim";
import {
  captureChatCheckpoint,
  commitStagedCheckpoint,
  discardStagedCheckpoint,
  stageCheckpointForReply,
  type CaptureCheckpointResult,
} from "@/lib/server/chat-checkpoint";
import {
  beginChatQueueInFlight,
  claimMessageOperation,
  dequeueChatMessage,
  endChatQueueInFlight,
  enqueueChatMessage,
  enqueueChatMessageFront,
  failQueuedItems,
  fingerprintFromMessagePayload,
  getChatQueueCount,
  getChatQueueGeneration,
  getMessageOperation,
  isMessageOperationTerminal,
  markMessagePersisted,
  settleMessageFailed,
  settleMessageHandedOff,
  type MessageOpHandle,
} from "@/lib/server/chat-queue";
import { failpoint } from "@/lib/server/failpoints";
import {
  getChatLifecycle,
  isChatRewindInProgress,
  isChatStartLeaseValid,
  releaseChatStart,
  tryReserveChatStart,
} from "@/lib/server/chat-gate";
import {
  PERSIST_FAIL_RETRY_MESSAGE,
  PERSIST_WARNING_DELIVERED,
  publishTaskStreamEvent,
  writeEventAndPublish,
  writeUserEventAndPublishStrict,
} from "@/lib/server/task-stream";
import { checkUpdatePendingRestart } from "@/lib/server/update-pending";
import { interruptWaits } from "@/lib/server/session-wait";
import {
  beginAskSkip,
  fulfillAskSkipViaWait,
  INERT_ASK_SKIP,
  type AskSkipHandle,
} from "@/lib/server/ask-skip";
import {
  isSessionRotationDue,
  isPerfRotationDue,
  rotationUsageOf,
  SESSION_ROTATION_INFO_TEXT,
} from "@/lib/server/session-rotate";
import { buildSkillDirective } from "@/lib/protocol-signals";
import {
  attachmentOnlyFallback,
  composeUserTurnText,
} from "@/lib/server/user-turn";
import { announceSessionRebuilt } from "@/lib/server/session-rebuilt-notice";
import { notePrep } from "./run-prep-notes";
import { appendTimingLog } from "./timing-log";
import { HeapPressureError, heapPressure, maybeGcSdkStore } from "./sdk-store-gc";
import {
  migrateProviderSettings,
  providerDisplayName,
} from "@/lib/agent-provider";
import {
  primeSettingsSnapshot,
  readSettingsFile,
} from "@/lib/server/settings-fs";
import {
  errorResponse,
  isValidModel,
  modelEquals,
  parseAndValidateAttachments,
  parseAndValidateImages,
  parseAndValidateSkills,
  stringSetEquals,
} from "@/lib/server/route-helpers";
import { TASK_INJECT_BUSY_CODE } from "./task-inject-shared";
import {
  preMarkTurnMemoryDelivered,
  prepareMemoryForTurn,
  reserveAndCheckMemoryBeforeSend,
  resolveEffectiveMemorySection,
  resolveMemoryTriggerFromOptions,
  settleTurnMemory,
} from "@/lib/server/memory/turn-bridge";
import {
  beginForeignContentMidRun,
  isLiveMarkerToken,
  rollbackForeignContentMidRun,
} from "./non-owner-turn-guard";
import { buildBrowserActivityNote, shouldAttachBrowserNote } from "./browser/activity";


export interface ChatInjectBody {
  text?: string;
  images?: Array<{
    data?: string;
    mimeType?: string;
    filename?: string;
  }>;
  attachments?: string[];
  skills?: Array<{ name?: string; absPath?: string }>;
  bootArgs?: {
    apiKey?: string;
    model?: ModelSelection;
  };
  /**
   * 客户端预生成的 queue itemId；服务端优先采用（无则退回发号）。
   * 消除「202 晚到、终态已到」时前端尚无 id 可记的窗口。
   */
  clientItemId?: string;
  /**
   * 客户端已算好的 payload 指纹（与共享 FNV 算法一致）。
   * 优先信任；缺失时 server 用同一函数兜底自算。
   */
  payloadFingerprint?: string;
}

export interface ChatInjectOptions {
  /** 合并进 user_reply.meta（如飞书来源标记 / feishuMessageId） */
  userReplyMetaExtra?: Record<string, unknown>;
  /**
   * 定时任务到点触发（系统发的，不是用户说话）：不认领 askSkip——
   * 用户还没答的提问不许被一条定时消息「隐式跳过」。会话恢复 / checkpoint / user_reply 落盘与普通消息一致；
   * **入队不一致**：会话忙（在跑 / 队列非空 / 正在启动）时普通消息照常排队，定时触发一律回 409 `task_busy`（不占用户的排队名额，交给调度器按
   * 「忙 → 下个 tick 重试 + 待投递合并 + 10 分钟窗口」处理，见下面 `scheduledTrigger` 那段）。
   */
  scheduledTrigger?: boolean;
  /**
   * 显式触发来源（A10）：`browser_handback` 共享非抢占调度语义（不顶掉提问、忙时 409），
   * 但不会被伪装成系统自设的定时备忘。
   */
  triggerSource?: "user" | "scheduled" | "browser_handback";
  /**
   * 只给 agent 看的上下文（拼在用户原文**后面**、不进事件气泡、不参与指纹）。
   * 用途：飞书单聊里回复 / 引用了某条消息时，被引用的那条以引用块交给 agent。
   * 只能由服务端可信调用方经 options 传入——**不要**做成请求体字段（否则任何 HTTP 客户端都能往 agent 消息里塞内容）。
   */
  agentContext?: string;
  /**
   * 这一轮是「别人写的内容在驱动」：所有者在需求群里空 @ 指向了别人的消息，AI 读到的全部内容都出自那个人
   * （第三轮评审 P1-1；task 型靠 send 起点登记标记，chat 没有这个机制，之前这种引用在 chat 里完全没标记）。
   * 只能由服务端可信调用方经 options 传入（理由同 agentContext）。
   * - 送达前补登一个 scope=desktop 的中途标记（agent 一拿到内容就可能调工具，必须先就位）：这一轮后面的 desktop_* /
   *   写所有者备注 / 新建定时 / 自动推进恒拒；run 收尾由 consumeChatRun 的 finally 清，新会话起不来由 runChatSession 的 finally 清；
   *   没送出去（送达成立**之前**的任何非 2xx / 抛错）在这里回滚；**送达一成立 token 就交出去**（`foreignRef.token = undefined`：直送 send 返回 sent、
   *   askSkip 回写成功、新会话占位挂上之后），此后 commit / 存图 / 读盘等收尾 await 抛错、请求以错误结束，也**不再**回滚——标记已归 run 收尾按名清
   *   （第十三轮评审 P3-1；第十四轮评审 P3-6 ④：此前这里只写「回滚」，没写交出 token 之后不再回滚）。
   *   新会话的首条被别路会话占了位、改入队（runner 回 `already_running`）= 这条没有送达，预登记的标记就地回滚（第十四轮评审 P3-2）。
   *   至少四处回滚（外层 finally / 入队成功 / 入队撞 `already_settled`〔第十六轮评审 P3-C2 补的第四处〕/ `already_running`；askSkip 回写的收回另算，见下）
   *   都用让位版 `rollbackForeignContentMidRun`（第十五轮评审 P3-3 F1：此前是按 token 硬清，
   *   会清掉别路沿用者那一轮的保护；第十七轮评审 N3 订正了此前「三处」的数法），`registerForeignMark` 在自己的 token 还活着时不二次登记（否则自己把自己置成「被沿用」，让位版就判不准）。
   *   该 task 此刻已有活标记 → 不新建、不降级（已有的至少一样严）。
   *   **登记点紧贴送达（registerForeignMark：sendChatMessage / runChatSession 之前、与它们之间不得有 await），不在入口登记**：
   *   入口到送达之间有发送前快照（扫仓库、大仓 1–10 秒）等一串 await，上一轮 run 若恰好在这期间收尾，它 finally 里的
   *   endMidRunForeignContent 是按名清、不看归属的，会把一个早早登记的标记一并清掉，这条消息就在无标记状态下送达了（第四轮评审）。
   * - **忙时照常排队**（第五轮评审 N1：第四轮曾回 409 让发件人稍后再 @ 一次，所有者一句话只因 agent 正忙就丢了）：队列项带着
   *   foreignContentTurn，标记**不在入队时登记**——那会去限制属主此刻正在跑的那一轮，而那一轮的收尾又会按名把它清掉；
   *   等它出队、真正送达的那一刻（flush → sendChatMessage / 队列优先启动 → runChatSession，agent.send 之前、同步）才登记，
   *   送达失败用让位版 `rollbackForeignContentMidRun` 回滚（不是按 token 硬清，第十五轮评审 P3-3 F1；第十七轮评审 N5 订正此前「按 token 回滚」的说法）。直送路径 sendChatMessage 返回 busy 才改入队时，上面预登记的标记在入队成功处回滚（enqueueOrReject）。
   *   上一轮收尾（finalizeChatRunIfCurrent 的 finished 分支）在放 runActive 之前同步清掉那一轮的标记，
   *   所以紧随其后 flush 出来的排队外来内容拿到的是干净的「下一轮」标记。
   */
  foreignContentTurn?: boolean;
}

const MAX_IMAGES_PER_REPLY = 12;
const MAX_ATTACHMENTS_PER_REPLY = 10;
// skill 上限走 protocol-signals 的 MAX_SKILL_REFS（客户端截断同源）——见 parseAndValidateSkills 默认值
// 切模型懒重启：cancel 旧 Run 后等它真退的上限（对齐 task-runner force-new 的 5s）、超时强清继续
const CHAT_RESTART_STOP_TIMEOUT_MS = 5000;

/**
 * 「答完保持连接」直送路径专用：不打 git 快照（这一轮何时结束不可预知，快照会白打）。
 * 只落 user_reply 气泡 + 客户端 id 对账；回退点由后续真正起 run 的那一轮补。
 */
const KEEPALIVE_NO_CHECKPOINT: CaptureCheckpointResult = {
  ok: false,
  repoSnapshots: [],
  elapsedMsByRepo: {},
  warnings: [],
};


/**
 * 注入一条 chat 用户消息。返回值形态与原 chat-reply HTTP 响应一致（便于 route 原样透传）。
 * `userReplyMetaExtra` 供桥接写入 meta.source / feishuMessageId 等标记。
 *
 * 外层只做一件事：**消息没送出去就把「跳过提问」的认领放回**。本函数有几十个
 * 4xx / 5xx 出口，逐个补回滚必漏；commit 幂等，已提交时 rollback 自动 no-op。
 */
export const handleChatReplyInject = async (
  id: string,
  body: unknown,
  options: ChatInjectOptions = {},
): Promise<Response> => {
  const skipRef: { handle: AskSkipHandle | null } = { handle: null };
  // 「别人的内容在驱动」的一轮（见 ChatInjectOptions.foreignContentTurn）：中途标记由 runChatReplyInject 在**送达前一刻**同步登记
  // （registerForeignMark），这里只拿它登记出来的 token 做回滚。不能在入口登记：入口到送达之间的 await 里，
  // 上一轮 run 的收尾会按名把它清掉（第四轮评审「标记竞态」）。与 ask-inject 对非属主答案的做法同一套（beginForeignContentMidRun）；
  // 已有活标记时登记返回 undefined（不新建，回滚时也不会误清它）
  const foreignRef: ForeignMarkRef = { token: undefined };
  let accepted = false;
  try {
    const resp = await runChatReplyInject(id, body, options, skipRef, foreignRef);
    // 2xx = 已送进会话 / 新会话已带着它起来了 / 已入队（入队时预登记的标记已在 enqueueOrReject 里回滚、改由出队时再登记）；
    // 其余都没有 run 在处理它
    accepted = resp.ok;
    return resp;
  } finally {
    skipRef.handle?.rollback();
    // 没送出去就别留着标记挡属主的下一轮（送出去的由 run 收尾清）。
    // 让位版（第十五轮评审 P3-3 F1：此前是按 token 硬清）：登记之后若被别路沿用过、且此刻有 run 在跑，标记留给那一轮的收尾按名清——
    // 硬清会把沿用者那一轮的保护清掉（典型：本路直送没送出去、落到新会话路径，别路 B 沿用了它并起了新会话）
    if (!accepted) rollbackForeignContentMidRun(id, foreignRef.token);
  }
};

/** 「别人的内容在驱动」那一轮登记出来的中途标记 token（新建的才有；沿用已有标记 / 还没登记时为 undefined），供没送出去时回滚 */
interface ForeignMarkRef {
  token: string | undefined;
}

/**
 * X3(b)：chat 入口的堆水位门。返回非 null = 拒（503），调用方原样返回。
 *
 * 两级：堆占用 ≥ 软水位（0.7）先回收「空闲、守卫放行」的热会话（占用从大到小、不含本次要服务的会话），
 * **不拒单**——定时没人盯，拒了接力就停摆；回收之后仍 ≥ 硬水位（0.85，沿用 task 路径 assertHeapOk 的口径）
 * 才拒这条新活。定时投递（schedule-service）、用户发送、飞书桥接都经 handleChatReplyInject，所以门放这一处；
 * 定时触发被 503 拒时调度器按「暂时送不进」重试（classifyInjectResponse：≥500 → retry），不是永久失败。
 * ⚠️ V8 回收有滞后：回收之后立刻复读的堆值可能还没降，所以硬水位下的拒单偏保守——这是已知局限。
 */
const applyChatHeapGate = async (taskId: string): Promise<Response | null> => {
  const before = heapPressure();
  if (before.ratio < CHAT_WATERMARK_SOFT_RATIO) return null;
  let reclaimed = 0;
  try {
    reclaimed = await reclaimChatSessionsForWatermark({
      exceptTaskId: taskId,
      heapRatio: () => heapPressure().ratio,
    });
  } catch (err) {
    // 回收是尽力而为：它自己出错不能挡住用户消息，照常按「回收后的堆读数」判是否拒
    console.error(`[chat-reply] 水位回收失败 task=${taskId}:`, err);
  }
  const after = heapPressure();
  console.warn(
    `[chat-reply] 堆水位 ${Math.round(before.ratio * 100)}% ≥ 软水位，` +
      `回收空闲热会话 ${reclaimed} 个，回收后 ${Math.round(after.ratio * 100)}% task=${taskId}`,
  );
  if (!after.over) return null;
  maybeGcSdkStore();
  return errorResponse(
    new HeapPressureError("本条消息", after.usedMB, after.limitMB).message,
    503,
  );
};

const runChatReplyInject = async (
  id: string,
  body: unknown,
  options: ChatInjectOptions,
  skipRef: { handle: AskSkipHandle | null },
  foreignRef: ForeignMarkRef,
): Promise<Response> => {
  // 刷新 settings 同步快照：sendChatMessage 的「占 runActive → 送出去」那段不允许 await（见 settings-fs 的
  // readSettingsSnapshot），「答完保持连接」开关只能从快照读。读过就不重复读盘（设置写入会自己刷新快照），
  // 没读过（服务刚起 / 从没打开设置页）才补一次。
  // 不阻塞地补（见 primeSettingsSnapshot 的注释：热路径上 await 真实读盘会拖垮测试里的 tick 同步点）
  primeSettingsSnapshot();
  const parsed = (body ?? {}) as ChatInjectBody;

  /**
   * 「别人的内容在驱动」的一轮：把中途标记登记到位（见 ChatInjectOptions.foreignContentTurn 的说明）。
   * **只能紧贴送达调用：与 sendChatMessage / runChatSession 之间不得有 await**——登记之后再让出一次事件循环，
   * 上一轮 run 的收尾（endMidRunForeignContent 按名清）就可能插进来把它清掉。
   * 此刻已有活标记 → beginForeignContentMidRun 返回 undefined（不新建、不降级），沿用它；新建了的 token 记在 foreignRef 里，
   * 没送出去时回滚：外层 finally / 入队成功 / 入队撞 `already_settled` / `already_running`，至少这四处都走让位版 rollbackForeignContentMidRun（第十五轮评审 P3-3 F1；第四处是第十六轮评审 P3-C2 补的，第十七轮评审 N3 订正此前「三处」的数法）。
   * 例外：「顶掉提问」的 curl 回写（askSkip）登记之后要等 fulfillAskSkipViaWait（最长 15 秒），那一处在等完之后自己收回
   * （同样是 rollbackForeignContentMidRun，只是收回的时机与 foreignRef 的复位不同），见该处注释（第十一轮评审 P3-3）。
   */
  const registerForeignMark = (): void => {
    if (options.foreignContentTurn !== true) return;
    // 自己的标记还活着（直送路径登记过、sendChatMessage 没送出去又落到新会话路径 / 先 askSkip 再往下走）：不二次登记。
    // 第二次 begin 会见到「活标记」把它置 shared（自己沿用自己），之后别路真沿用它时，让位版回滚就分不清谁在靠它（第十五轮评审 P3-3 F1）。
    // 自己的标记没了（被清 / 被覆盖 / 过期）才重新登记：登记点紧贴送达的目的就是保证送达那一刻标记在
    if (isLiveMarkerToken(id, foreignRef.token)) return;
    foreignRef.token = beginForeignContentMidRun(id) ?? foreignRef.token;
  };

  const text = parsed.text?.trim() ?? "";

  // 发送预处理耗时取证（2026-09-23：回车→user_reply 落盘 10 分钟级等待，预处理黑盒）。
  // 各重型 await 自报耗时（>3s warn）；汇总行在最外层 finally 打一次。
  // 日志进 packaged main.log（userData/logs），事件流零噪音。
  const sendT0 = Date.now();
  const sendMarks: string[] = [];
  // 同一份阶段耗时的结构化版本：受理前并进本 run 的汇总记录（run-perf.jsonl），
  // 让「回车 → 首 token」整条链路在一行里就能看清（见 run-prep-notes）
  const sendStages: Record<string, number> = {};
  // 同步镜像进文件日志（dataRoot/logs/chat-reply-timings.log）——
  // dev 终端 agent 够不着，落盘后可直接读文件取证，不再让人肉贴日志。
  const sendSlowLines: string[] = [];
  const sendTimed = async <T>(stage: string, p: Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await p;
    } finally {
      const ms = Date.now() - t;
      sendMarks.push(`${stage}=${ms}ms`);
      sendStages[stage] = (sendStages[stage] ?? 0) + ms;
      if (ms > 3000) {
        const warn = `[chat-reply] 慢阶段 task=${id} stage=${stage} ${ms}ms`;
        console.warn(warn);
        sendSlowLines.push(`${new Date().toISOString()} ${warn}`);
      }
    }
  };

  // 校验 images
  const imagesResult = parseAndValidateImages(
    parsed.images,
    MAX_IMAGES_PER_REPLY,
  );
  if (!imagesResult.ok) return imagesResult.errorResponse;
  const images = imagesResult.images;

  // 校验 attachments：必须绝对路径、必须存在（helper 跟 question 路由共用）
  const attachResult = await parseAndValidateAttachments(
    parsed.attachments,
    MAX_ATTACHMENTS_PER_REPLY,
  );
  if (!attachResult.ok) return attachResult.errorResponse;
  const attachmentAbsPaths = attachResult.paths;

  // skill 引用：指引只拼进 agent 消息、事件气泡存用户原文
  const skillsResult = parseAndValidateSkills(parsed.skills);
  if (!skillsResult.ok) return skillsResult.errorResponse;
  const skills = skillsResult.skills;

  // 客户端预生成 itemId（可选；无则服务端兜底发号）
  const clientItemId =
    typeof parsed.clientItemId === "string" && parsed.clientItemId.trim()
      ? parsed.clientItemId.trim()
      : undefined;

  // 必须 text / images / attachments 至少一项
  if (
    text.length === 0 &&
    images.length === 0 &&
    attachmentAbsPaths.length === 0
  ) {
    return errorResponse("text / images / attachments 至少一项非空");
  }

  const task = await getTask(id);
  if (!task) return errorResponse("not_found", 404);

  if (task.mode !== "chat") {
    return errorResponse(
      `task.mode=${task.mode ?? "task"} 不是 chat、本路由仅服务 chat 模式、任务模式请走 /advance`,
      409,
    );
  }

  // rewind 进行中：与 checkpoint 侧门闩闭合——破坏性恢复未完前拒收新消息
  if (isChatRewindInProgress(id)) {
    return errorResponse("正在回退到检查点、完成后再发", 409);
  }

  // stop/DELETE 收尾窗口——禁止新消息（含入队），否则 202 后被 clearChatQueue 静默丢
  const lifecycle = getChatLifecycle(id);
  if (lifecycle === "stopping") {
    return errorResponse("正在停止对话、请稍后重发", 409);
  }
  if (lifecycle === "deleting") {
    return errorResponse("任务正在删除", 409);
  }

  // X3(b)：堆水位门——软水位先回收别的空闲热会话，回收后仍 ≥ 硬水位才拒。
  // 放在 claim / 落盘 / 起会话之前：拒单不能留下 claim 或半截 user_reply。
  const heapBlocked = await applyChatHeapGate(id);
  if (heapBlocked) return heapBlocked;

  // 同步原子 claim——必须在 saveImageAttachments / checkpoint / send 之前。
  // 赢家拿唯一 handle；route 外层 try/finally 只认 transfer / settle / release。
  const payloadFingerprint = clientItemId
    ? typeof parsed.payloadFingerprint === "string" &&
      parsed.payloadFingerprint.trim()
      ? parsed.payloadFingerprint.trim()
      : fingerprintFromMessagePayload({
          text,
          images,
          attachmentPaths: attachmentAbsPaths,
          skills,
        })
    : "";
  /** 本请求 claim 赢家 handle（失败者早退、无 handle） */
  let opHandle: MessageOpHandle | null = null;
  if (clientItemId) {
    const claim = claimMessageOperation(id, clientItemId, payloadFingerprint);
    if (claim.status === "payload_mismatch") {
      // 结构化 409，供 client 区分「队满」与 payload 冲突
      return new Response(
        JSON.stringify({
          ok: false,
          error: "payloadMismatch：同 clientItemId 已受理其它内容，请生成新 id 重发",
          payloadMismatch: true,
          itemId: clientItemId,
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    }
    if (claim.status === "active") {
      const freshActive = await getTask(id);
      return new Response(
        JSON.stringify({
          ok: true,
          queued: true,
          queuedCount: claim.queuedCount,
          itemId: clientItemId,
          alreadyAccepted: true,
          phase: claim.phase,
          task: freshActive ?? task,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    if (claim.status === "settled") {
      const freshSettled = await getTask(id);
      return new Response(
        JSON.stringify({
          ok: true,
          settled: true,
          itemId: clientItemId,
          outcome: claim.outcome,
          task: freshSettled ?? task,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    opHandle = claim.handle;
  }

  // claim 之后全部业务包进 try/finally——任何 4xx/5xx/throw 不得留下幽灵 accepting
  try {
  // 测试可在 claim 后、附件落盘前挂起——并发同 id 第二个应已在 claim 被挡
  await failpoint("chatReply.afterClaim");

  // 落盘图片：
  // - imageAbsPaths：给 agent prompt / submitUserMessage 用（只要绝对路径）
  // - savedImages：完整 meta（absPath/relPath/mimeType/bytes/filename）、写进事件给前端渲染缩略图
  let imageAbsPaths: string[] | undefined;
  let savedImages:
    | Awaited<ReturnType<typeof saveImageAttachments>>
    | undefined;
  if (images.length > 0) {
    try {
      savedImages = await saveImageAttachments(task.id, images);
      imageAbsPaths = savedImages.map((s) => s.absPath);
      // 挂到 handle；transfer 前提前失败会回滚本批文件
      opHandle?.stageAttachments(imageAbsPaths);
    } catch (err) {
      // 附件落盘失败 → finally release（允许同 id 重试）
      return errorResponse(
        `图片处理失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 准备 user_reply 载荷——审查发现：旧逻辑先 append+publish 再 send，409「agent 正在回」
  // 时事件流已显示「已发送」。对齐 ask-reply：确定会送达后再落事件（events.jsonl
  // append-only 不可删、不能先写再回滚）。
  const userReplyMeta: Record<string, unknown> = {};
  if (savedImages && savedImages.length > 0) {
    userReplyMeta.images = savedImages;
  }
  if (attachmentAbsPaths.length > 0) {
    // 前端 extractUserReplyAttachments 读的是 meta.attachments（对象数组、带 absPath/isDir）——
    // 老代码写 attachmentPaths（string[]）导致路径 chips 在事件流一直不显示（v1.1.x Bugbot 揪出）
    userReplyMeta.attachments = attachResult.metas;
  }
  const hasAttachments = !!imageAbsPaths || attachmentAbsPaths.length > 0;
  const fallbackText = attachmentOnlyFallback(text, hasAttachments);
  // agent 提问后用户不答、直接发新消息 = **隐式跳过**那组提问（chat 侧原来一个字都没处理：
  // 答题卡和顶部「AI 在等你回答」悬浮条会一直挂着）。认领同步、赶在下面所有 await 之前——
  // 它是与「答题」互斥的那一步（谁先摘到 pendingAsk 谁说了算，见 ask-skip 文件头）
  // 定时触发是系统消息、不是用户的回答 → 用惰性句柄，绝不顶掉待答提问
  const isNonBlockingTrigger =
    options.scheduledTrigger === true ||
    options.triggerSource === "scheduled" ||
    options.triggerSource === "browser_handback";
  const askSkip = isNonBlockingTrigger ? INERT_ASK_SKIP : beginAskSkip(task);
  if (askSkip.claimed) skipRef.handle = askSkip;

  // 事件 = 用户原文；agent = 跳过上下文 + skill 指引 + 原文（与 ATTACHED_* 一样不进气泡）
  // （URL 自动抓取投喂做过又撤了——2026-07-21 用户实测收益不大问题多、链接交给 agent 自己解析）
  // agentContext（引用块等）跟在原文后；原文为空（纯附件）时先垫占位，免得 agent 只看到一个孤零零的引用块
  // 内置浏览器·路径 2：用户本人发消息时附上他在浏览器里「AI 还没看到」的操作摘要（只摘要 + 当前页面，不附快照）。
  // 只给「用户本人」从输入条 / 飞书私聊发的消息；定时到点 / 来源是 feishu_group 的（一律不附，含属主本人在群里说的话——只看 source、分不出属主与非属主）/
  // 浏览器交还本身都不附（见 shouldAttachBrowserNote）。
  // 摘要拼进 agentText：入队时存的就是 agentText，所以排队重放不会丢（markSeen 在拉取时已推进）。bridge 不可用 → null，零开销。
  const browserNote =
    !isNonBlockingTrigger && shouldAttachBrowserNote(options.userReplyMetaExtra)
      ? await buildBrowserActivityNote(task.id)
      : null;
  // 拼法与 task 的注入链共用同一份（lib/server/user-turn）：前缀 + skill 指引 + 原文 + 上下文尾巴
  const agentText = composeUserTurnText({
    prefix: askSkip.hint,
    skillDirective: buildSkillDirective(skills),
    text,
    contexts: [options.agentContext, browserNote],
    hasAttachments,
  });

  // Phase 3：绑定 workdir 的 chat 在 agent 开工前打 git tree 快照（失败不挡发消息）
  const tryCaptureCheckpoint = async (): Promise<CaptureCheckpointResult> => {
    if (!task.repoPaths || task.repoPaths.length === 0) {
      return { ok: false, repoSnapshots: [], elapsedMsByRepo: {}, warnings: [] };
    }
    const capture = await captureChatCheckpoint(task.repoPaths, {
      nonGitRepoPaths: task.nonGitRepoPaths ?? [],
    });
    if (capture.warnings.length > 0) {
      console.warn(
        `[chat-reply] checkpoint 部分失败 task=${task.id}:`,
        capture.warnings.join("; "),
      );
    }
    return capture;
  };

  // 确定会送达后才写 user_reply（send 续接成功 / 起新会话前各调一次）
  // checkpointed:true → 批 B 前端据此显示「回退到这里」
  // 用户原文走 strict——IO 失败抛错，不得吞成「成功但无气泡」
  // direct 路径也写 meta.queueItemId（与 queued 同字段、前端 id 对账）
  const chatMemTrigger = resolveMemoryTriggerFromOptions({
    foreignContentTurn: options.foreignContentTurn,
    scheduledTrigger: options.scheduledTrigger,
    triggerSource: options.triggerSource,
    userReplyMetaExtra: options.userReplyMetaExtra,
    text: text || fallbackText,
  });

  const persistUserReply = async (checkpointed: boolean, presetId?: string) => {
    // userReplyMetaExtra（飞书 source / feishuMessageId）并进 meta——直连与起会话路径共用
    const meta: Record<string, unknown> = {
      ...userReplyMeta,
      ...(options.userReplyMetaExtra ?? {}),
    };
    if (task.memoryExcluded || task.memoryTemporary) {
      meta.memoryExcluded = true;
    }
    if (checkpointed) meta.checkpointed = true;
    if (clientItemId) meta.queueItemId = clientItemId;
    return writeUserEventAndPublishStrict(task.id, {
      ...(presetId ? { id: presetId } : {}),
      kind: "user_reply",
      // 纯附件消息气泡不放占位文案（2026-07-20 用户拍板）——缩略图/chip 本身就是内容
      text,
      meta: Object.keys(meta).length > 0 ? meta : undefined,
    });
  };

  /** 落 user_reply +（可选）rewind 点；两阶段暂存 rewind 点，成功才转正裁剪、失败/取消撤销不挤掉旧点（#40） */
  const persistReplyAndCheckpoint = async (
    capture: CaptureCheckpointResult,
    explicitEventId?: string,
  ) => {
    if (!capture.ok) {
      return await sendTimed("persistUserReply", persistUserReply(false, explicitEventId));
    }
    const presetId = explicitEventId ?? newEventId();
    const checkpointPersisted = await sendTimed(
      "persistCheckpoint",
      stageCheckpointForReply(task.id, presetId, capture),
    );
    if (!checkpointPersisted) {
      console.warn(
        `[chat-reply] rewind 点落盘失败，该消息不可回退 task=${task.id} event=${presetId}`,
      );
    }
    let ev;
    try {
      ev = await sendTimed(
        "persistUserReply",
        persistUserReply(checkpointPersisted, presetId),
      );
    } catch (err) {
      if (checkpointPersisted) {
        await discardStagedCheckpoint(task.id, presetId);
      }
      throw err;
    }
    if (!ev) {
      if (checkpointPersisted) {
        await discardStagedCheckpoint(task.id, presetId);
      }
      return ev;
    }
    if (checkpointPersisted) {
      await commitStagedCheckpoint(task.id, presetId);
    }
    return ev;
  };

  /** 队列优先启动路径复用「刚入队的当前条」itemId */
  let lastEnqueuedItemId: string | undefined;
  // 若热续接/保活因 memory gate decision=restart 回落到 Mode 2，复用同一个 eventId 与消息级不记本轮标记（保证 event_suppress 对齐且不被并发请求抢走）
  let restartedEventId: string | undefined;
  let restartedExcludeMemoryThisTurn = false;
  let restartedSkipExplicitMemoryCommand = false;
  let restartedInheritedExplicitCommandNote: string | undefined;
  let restartedNoMemoryThisTurn = false;

  /**
   * rewind 门闩下不得入队。入队是同步内存操作，检查与 enqueue 之间无 await 即原子；
   * rewind 占门闩后会复查 queueCount>0 并拒绝回退——两边交叉闭合。
   * 统一「检查门闩 → enqueue → 满则 409 → 202」消掉 5 处复制粘贴。
   */
  /**
   * @param opts.skipPersistEvent 这条消息的 user_reply 气泡已经落过盘（保活直送失败回落）——
   *   flush 时不再写第二个，否则用户看到自己那句话两遍。
   */
  const enqueueOrReject = async (opts?: {
    skipPersistEvent?: boolean;
    persistedEventId?: string;
    excludeMemoryThisTurn?: boolean;
    skipExplicitMemoryCommand?: boolean;
    inheritedExplicitCommandNote?: string;
    noMemoryThisTurn?: boolean;
  }): Promise<Response> => {
    // 与 rewind 占门闩后复查 queueCount 交叉闭合：门闩已占则绝不入队
    //（否则 202 后 rewind 清队列，消息静默消失）
    // 软拒绝不手动 release——外层 finally 统一 release accepting
    if (isChatRewindInProgress(task.id)) {
      return errorResponse("正在回退到检查点、请稍后重发", 409);
    }
    // 与 rewind 同款交叉闭合——stop 收尾期间入队会在 clearChatQueue 时静默丢
    const life = getChatLifecycle(task.id);
    if (life === "stopping") {
      return errorResponse("正在停止对话、请稍后重发", 409);
    }
    if (life === "deleting") {
      return errorResponse("任务正在删除", 409);
    }
    // R14 Q20-03：定时触发不占用户的排队名额——会话在跑 / 队列里已有东西时回 409 `task_busy`，交给调度器按
    // 「忙 → 下个 tick 重试 + 待投递合并 + 10 分钟窗口」处理（与 task 路径同口径）。以前这里照常入队：周期定时能把
    // 5 格队列占满（用户自己再发得到 409「排队已满」），回合结束后这些同一段内容的消息还逐条各起一轮 agent。
    // 窗口耗尽仍按「一次性 → 错过 / 周期 → 记一次失败」结算。软拒绝不手动 release——外层 finally 统一释放认领
    // 文案不断言原因（第四轮评审）：走到这里的有「会话在跑」，也有「队列非空、无会话」的启动路径（会话正在起 / 起会话位被占），
    // 后者并不是「正在处理上一条消息」；调度器靠 code 判断，不看文案
    if (isNonBlockingTrigger) {
      return errorResponse("会话这会儿正忙（在处理上一条消息或正在启动）、稍后再送", 409, {
        code: TASK_INJECT_BUSY_CODE,
      });
    }
    // 别人的内容在驱动的一轮（所有者空 @ 引用别人 / 一句话再引用别人，见 ChatInjectOptions.foreignContentTurn）忙时**照常排队**，
    // 但队列项带着 foreignContentTurn：中途标记不在入队时登记——那会去限制属主此刻正在跑的这一轮，而这一轮的收尾又会按名把它清掉；
    // 而是等它出队、真正送达的那一刻（flush → sendChatMessage / 队列优先启动 → runChatSession）才在 agent.send 之前一刻登记，
    // 送达失败用让位版 rollbackForeignContentMidRun 回滚（不是按 token 硬清；第十七轮评审 N5 订正此前「按 token 回滚」的说法）。（第四轮这里曾回 409「请稍后再 @ 我一次」：所有者一句「@bot 帮我看看这个」只因 agent 正忙就丢了，
    // 第五轮评审 N1 判为回归；定时触发的 409 在上面，不受影响。）
    const queued = enqueueChatMessage(task.id, {
      // 优先用客户端预生成 id（兼容无 clientItemId 的旧入口 / task 侧）
      itemId: clientItemId,
      agentText: agentText || fallbackText,
      // 排队气泡同样不放占位文案（缩略图/chip 就是内容）
      displayText: text,
      imageAbsPaths,
      savedImages,
      attachmentAbsPaths:
        attachmentAbsPaths.length > 0 ? attachmentAbsPaths : undefined,
      attachmentMetas:
        attachmentAbsPaths.length > 0 ? attachResult.metas : undefined,
      enqueuedAt: Date.now(),
      memoryTrigger: chatMemTrigger,
      // 来源标记跟着队列走：flush / 队列优先补给落 user_reply 时合并进 meta
      extraMeta:
        options.userReplyMetaExtra &&
        Object.keys(options.userReplyMetaExtra).length > 0
          ? options.userReplyMetaExtra
          : undefined,
      // 外来内容：出队送达时再登记中途标记（见上、QueuedChatMsg.foreignContentTurn）
      ...(options.foreignContentTurn === true ? { foreignContentTurn: true } : {}),
      // 气泡已落过（保活直送失败回落）：别在 flush 时再写一条，同时保留真实事件 ID 与不记本轮标记
      ...(opts?.skipPersistEvent === true ? { skipPersistEvent: true } : {}),
      ...((opts?.persistedEventId ?? restartedEventId) ? { persistedEventId: opts?.persistedEventId ?? restartedEventId } : {}),
      ...(opts?.excludeMemoryThisTurn || restartedExcludeMemoryThisTurn ? { excludeMemoryThisTurn: true } : {}),
      ...(opts?.skipExplicitMemoryCommand || restartedSkipExplicitMemoryCommand ? { skipExplicitMemoryCommand: true } : {}),
      ...((opts?.inheritedExplicitCommandNote ?? restartedInheritedExplicitCommandNote)
        ? { inheritedExplicitCommandNote: opts?.inheritedExplicitCommandNote ?? restartedInheritedExplicitCommandNote }
        : {}),
      ...(opts?.noMemoryThisTurn || restartedNoMemoryThisTurn ? { noMemoryThisTurn: true } : {}),
    });
    if (!queued.ok) {
      // 同 id 已在 recentSettled → 终态 JSON（禁止再 append）
      if (queued.reason === "already_settled") {
        // 同 id 在 claim 之后、入队之前被别处结算了（入口的 claim 已经拦住「claim 之前就结算」的那种，这里只剩这个竞态窗口，基本不可达）：
        // 这条消息既没送达也没入队，直送路径预登记的标记要回滚（让位版，同下面入队成功处）。200 会让外层 finally 以为已受理（accepted=true）而不回滚，
        // 不在这里清的话，标记会挂到属主此刻那一轮上（第十六轮评审 P3-C2）。回滚放在第一个 await 之前
        rollbackForeignContentMidRun(id, foreignRef.token);
        foreignRef.token = undefined;
        const freshSettled = await getTask(task.id);
        return new Response(
          JSON.stringify({
            ok: true,
            settled: true,
            itemId: queued.itemId,
            outcome: queued.outcome,
            task: freshSettled ?? task,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // 队满：finally 释放 claim + 回滚 staged，允许稍后同 id 重试
      return errorResponse("排队已满", 409);
    }
    // 记下当前条 itemId（队列优先启动路径稍后原样回给客户端）
    lastEnqueuedItemId = queued.itemId;
    // 入队 = 这条消息现在没有送达：直送路径（先 registerForeignMark、sendChatMessage 返回 busy 才改入队）预登记的中途标记在此回滚，
    // 改由它出队、真正送达那一刻再登记（队列项带着 foreignContentTurn）。不回滚的话 202 之后 accepted=true、finally 不会清它，
    // 标记会一直去限制属主此刻正在跑的那一轮（第五轮评审 N1 改成排队之后新增的口子）。按 token 精确清，沿用别人的标记（token 为 undefined）时是 no-op。
    // 让位版（第十五轮评审 P3-3 F1：此前是硬清）：登记之后别路也沿用过它、且此刻有 run 在跑，就留给那一轮的收尾按名清，不把沿用者的保护清掉；
    // 没有别路沿用（registerForeignMark 不再自己沿用自己）就照清。代价是沿用者只是排了队时，标记会多挂到当前这一轮收尾（fail-safe，见 rollbackForeignContentMidRun 的残留）
    rollbackForeignContentMidRun(id, foreignRef.token);
    foreignRef.token = undefined;
    // 入队成功 → transfer 给 queue（finally 不再 release）
    opHandle?.transfer();
    // 入队 = 202 受理，这条消息（连同开头那句跳过上下文）一定会 flush 给 agent →
    // 落跳过标记。真 handoff 在稍后的 flush 里、这里是 chat 侧唯一能拿到的受理点
    await askSkip.commit();
    // 幂等命中（已 active）→ 直接同语义 202，不再挂 afterEnqueue
    if (!queued.alreadyAccepted) {
      // 测试可在入队后、202 返回前挂起（模拟 getTask/网络慢于 stop 终态）
      await failpoint("chatReply.afterEnqueue");
    }
    const fresh = await getTask(task.id);
    return new Response(
      JSON.stringify({
        ok: true,
        queued: true,
        queuedCount: queued.queuedCount,
        // 稳定 itemId，前端 pending 对账用
        itemId: queued.itemId,
        // 同 id 重试命中 active 时标 alreadyAccepted（与新受理区分）
        ...(queued.alreadyAccepted ? { alreadyAccepted: true } : {}),
        task: fresh ?? task,
      }),
      { status: 202, headers: { "Content-Type": "application/json" } },
    );
  };

  // 首条消息派生标题：占位「对话 · 时间」被用户首条消息前 10 字覆盖（超出加 "..."，不调模型、所有提供方统一）。
  // 放在启 agent 之前——这样后续 setTaskRunStatus 读到的 meta 已是新标题、publish 的 task 一次带上新名、侧栏不闪旧占位。
  // 同时清 titleAutoPending，避免后续兜底重复覆盖。
  if (text && isPlaceholderChatTitle(task.title)) {
    const derived = deriveChatTitleFromMessage(text);
    if (derived) {
      const renamedTask = await commitDerivedChatTitle(task.id, derived);
      if (renamedTask) {
        publishTaskStreamEvent(task.id, { kind: "task", task: renamedTask });
        task.title = derived;
      }
    }
  }

  // bootArgs（apiKey + model）前端永远附带——模式 1 懒重启换模型、模式 2 自动启动都要用、
  // 提到模式判断前声明（原在模式 2 处、模式 1 引用会 TDZ 报错）
  const bootArgs = parsed.bootArgs;

  // S2a-05：本请求已经为「会话重建」写过自己的 info（换提供方 / 保命轮换）→ 后面不再补第二条
  let rebuildInfoCovered = false;
  /**
   * runChatSession 同步前奏跑完（「启动中」占位已挂、已转交 runner；会话未必已真正建成）之后，
   * 告诉用户「AI 保留了多少上文」（第四轮 Q5-08：以前写成「已确认起来」，与时序不符）。
   * 只要「新会话 + 有历史切片」就算重建——懒重启（换模型 / MCP / 工作目录）、resume 失败降级、
   * 锚点丢失后重起都走这里；新对话首条没有历史、自然不写。
   * 排除口径与 runChatSession 的 loadChatHistoryInject 一致（skipEventId / skipUserText）。
   * best-effort：写提示失败绝不能让已经起来的会话 / 已受理的消息回头报错。
   */
  const announceRebuiltIfNeeded = async (skip: {
    skipEventId?: string;
    skipUserText?: string;
  }): Promise<void> => {
    if (rebuildInfoCovered) return;
    try {
      await announceSessionRebuilt(task.id, skip);
    } catch (err) {
      console.warn(`[chat-reply] 会话重建提示失败 task=${task.id}:`, err);
    }
  };

  // V0.11.1：内存没会话但有落盘锚点（服务重启 / 空闲回收后）→ 先 Agent.resume 接回、
  // 下面统一走「有会话」分支 send 续接、上下文不丢。resume 失败会清锚点、自然落到起新会话。
  // 本请求是预约赢家 → claimRun 认领首发，勿在通用 resume 里无条件 flush。
  // claim 是实例化 token——保存 resume 返回的 instanceId，后续 owner send /
  // release 都必须带它精确匹配，防止越权操作 stop/forceClear 后换上来的新实例。
  let ownerInstanceId: number | null = null;
  // 冷路径里与 resume 并行跑的发送前快照（见下面 resume 分支）。非冷路径恒为 null
  let earlyCapture: Promise<CaptureCheckpointResult> | null = null;
  // 服务端已显式切换模型（modelPinned=true）时，优先以服务端持久化模型为准，防止飞书群 @ 或旧标签页的陈旧 bootArgs.model 覆盖新模型
  const effectiveModel =
    task.modelPinned && isValidModel(task.model)
      ? task.model
      : isValidModel(bootArgs?.model)
        ? bootArgs!.model
        : undefined;
  // 自定义允许空 Key（本地无鉴权端点）；只要求 bootArgs 结构合法，不要用 truthy 挡空串
  const hasBootArgs =
    !!bootArgs &&
    typeof bootArgs.apiKey === "string" &&
    isValidModel(effectiveModel);

  if (
    !hasChatSession(task.id) &&
    task.sessionAgentId &&
    hasBootArgs &&
    bootArgs &&
    typeof bootArgs.apiKey === "string"
  ) {
    // A4: 若已持久化上次成功投递的资料签名且与当前磁盘不一致，直接跳过无效 resume、重建会话
    const currentDocsSig = contextDocsSignature(task.contextDocs);
    const hasSignedDocs = signedContextDocs(task.contextDocs).length > 0;
    const persistedSig = task.deliveredContextDocsSig;
    const docsMatchBeforeResume =
      persistedSig !== undefined
        ? matchesDeliveredContextDocsSig(persistedSig, currentDocsSig)
        : !hasSignedDocs;
    if (docsMatchBeforeResume) {
      publishBootProgress(task.id, "resume", BOOT_TEXT_RESUME);
      earlyCapture = sendTimed("checkpoint#early", tryCaptureCheckpoint()).catch(
        (err): CaptureCheckpointResult => {
          console.warn(
            `[chat-reply] 并行快照失败 task=${task.id}:`,
            err instanceof Error ? err.message : err,
          );
          return { ok: false, repoSnapshots: [], elapsedMsByRepo: {}, warnings: [] };
        },
      );
      ownerInstanceId = await sendTimed(
        "resumeChatSession",
        resumeChatSession(
          task,
          {
            apiKey: bootArgs.apiKey,
            model: effectiveModel!,
          },
          { claimRun: true },
        ),
      );
    } else {
      console.log(
        `[chat-reply] task=${task.id} 恢复前检测到上下文文档已变更（或旧会话无签名），跳过 resume 直接重建`,
      );
    }
  }
  const resumedAsOwner = ownerInstanceId !== null;

  // 同一轮 curl 还挂着等答案：输入条回车 = 顶掉提问，写进 stdout，不要入队。
  if (askSkip.claimed) {
    // 本请求若刚 resume 成 owner（claimRun 已置 runActive=true），走 curl 回写这条路
    // 不会再 sendChatMessage——认领不释放 = 刚恢复的 idle 会话永远假 busy（后续消息只入队、
    // 空闲回收也跳过）。抛错 / 成功回写两条出口都要在返回前释放；
    // viaWait=false 才继续往下走 owner send，认领留给后面的 send / catch 处理。
    // 外来内容（foreignContentTurn）走这条「顶掉提问」的回写：答案原文进的是属主此刻正在跑、本来没有标记的那一轮——
    // 与热路径 / 新会话路径一样，要在送达前一刻登记中途标记（第五轮评审：这里原先先于下面两处 registerForeignMark 就送达了，
    // 外来内容无标记送达）。登记点紧贴送达（与 fulfillAskSkipViaWait 之间不得有 await）。
    //
    // **登记之后要跨过 fulfillAskSkipViaWait 的长 await**（槽上没有 curl 时最长 ASK_WAIT_ATTACH_MS = 15 秒），窗口里别路的外来内容可能沿用这个标记
    // （beginForeignContentMidRun 见到活标记返回 undefined、没有自己的 token）。所以没写进去时的收回走 rollbackForeignContentMidRun
    // （沿用过且此刻还有 run 在跑就让位，与 ask-inject 同一套，第十一轮评审 P3-3）。这里不能留给 handleChatReplyInject 的 finally：
    // askSkip 成功回写时 token 已交出去，finally 不会管；而失败收回要在继续往下走 owner send / 新会话**之前**就做完
    // （第十五轮评审 P3-3 前 finally 还是按 token 硬清、会把沿用者正靠着的标记清掉；现在 finally 也是让位版，这里仍要自己收回是因为时机，不是语义）。
    // 收回之后 foreignRef.token 置空（finally 不再按它清一遍）；viaWait=false 继续往下走 owner send / 新会话时，
    // 后面的 registerForeignMark 在送达前一刻重新登记（让位的标记还活着就沿用它）——与 ask-inject「非 curl 路径收回、送达调用里再登记」同一做法。
    registerForeignMark();
    const askSkipMarkToken = foreignRef.token;
    const retractAskSkipMark = (): void => {
      rollbackForeignContentMidRun(task.id, askSkipMarkToken);
      if (foreignRef.token === askSkipMarkToken) foreignRef.token = undefined;
    };
    let viaWait: boolean;
    try {
      viaWait = await fulfillAskSkipViaWait(
        task.id,
        askSkip,
        agentText || fallbackText,
        {
          imageAbsPaths,
          attachmentPaths:
            attachmentAbsPaths.length > 0 ? attachmentAbsPaths : undefined,
        },
      );
    } catch (err) {
      if (ownerInstanceId !== null) {
        releaseChatRunClaim(task.id, ownerInstanceId);
      }
      retractAskSkipMark();
      throw err;
    }
    if (viaWait && ownerInstanceId !== null) {
      releaseChatRunClaim(task.id, ownerInstanceId);
    }
    if (!viaWait) retractAskSkipMark();
    if (viaWait) {
      // 已写进 curl = 送达：内容进了属主此刻那一轮，那一轮靠这个标记限制 desktop_* 等。标记交给 run 收尾按名清；
      // 之后收尾的 await（commit / 存图 / 取最新任务）万一抛错，handleChatReplyInject 的 finally 见 accepted=false 会按 foreignRef.token 回滚——
      // 这里先把 token 交出去，外层就回滚不到它了（第十二轮评审 P3-3，既有问题：以前读盘一失败，已送达的内容就失去了保护）
      foreignRef.token = undefined;
      await askSkip.commit();
      if (clientItemId) {
        settleMessageHandedOff(task.id, clientItemId);
      }
      let persistWarning: string | undefined;
      try {
        const capture = await sendTimed("checkpoint#askwait", tryCaptureCheckpoint());
        const replyEvent = await persistReplyAndCheckpoint(capture);
        if (replyEvent && clientItemId) {
          markMessagePersisted(task.id, clientItemId);
        }
        if (!replyEvent) {
          persistWarning = PERSIST_WARNING_DELIVERED;
          console.error(
            `[chat-reply] 已送达但持久化失败（ENOENT/未写）task=${task.id}`,
          );
        }
      } catch (persistErr) {
        console.error(
          `[chat-reply] 已送达但持久化失败 task=${task.id}:`,
          persistErr,
        );
        persistWarning = PERSIST_WARNING_DELIVERED;
      }
      const fresh = await getTask(task.id);
      return new Response(
        JSON.stringify({
          ok: true,
          task: fresh ?? task,
          autoStarted: false,
          ...(clientItemId
            ? { itemId: clientItemId, settled: true, outcome: "delivered" }
            : {}),
          ...(persistWarning ? { persistWarning } : {}),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
  }



  // 决定模式（V0.11）：有存活会话且没 run 在跑 → send 续接；否则 → 起新会话
  if (hasChatSession(task.id)) {
    // 切模型 / 切 MCP / 切 workdir 懒重启：用户可能在上轮答完后改了设置
    //（只存进 task、没动当前会话）。比对会话绑定快照 vs 现在的、任一变了就重开会话。
    const runModel = getChatRunModel(task.id);
    const runMcp = getChatRunDisabledMcp(task.id);
    const runMcpConfigSig = getChatRunMcpConfigSig(task.id);
    const currentMcpConfigSig = computeCurrentActiveMcpConfigSig(task.disabledMcpServers);
    const runRepos = getChatRunRepoPaths(task.id);
    const runProvider = getChatRunProvider(task.id);
    const runContextDocs = getChatRunContextDocsSignature(task.id);
    const wantProvider = task.provider ?? runProvider ?? "cursor";
    const mcpConfigUnchanged =
      runMcpConfigSig === null ||
      currentMcpConfigSig === null ||
      runMcpConfigSig === currentMcpConfigSig;
    const mcpUnchanged =
      (runMcp === null || stringSetEquals(runMcp, task.disabledMcpServers ?? [])) &&
      mcpConfigUnchanged;
    // 有序路径列表相等（顺序也算：cwd 取第一项、换序即换 cwd）
    const reposUnchanged =
      runRepos === null ||
      (runRepos.length === task.repoPaths.length &&
        runRepos.every((p, i) => p === task.repoPaths[i]));
    const providerUnchanged =
      runProvider === null || runProvider === wantProvider;
    // 上下文文档只在**起会话**时渲染进 prompt（buildInitialPrompt）——没纳入比对的话，
    // 热会话（12 分钟内）/ 保活挂着的轮次里新加或改了文档，AI 根本看不到、也没有「下一句懒重启」帮它生效。
    const contextDocsUnchanged =
      runContextDocs === null ||
      matchesDeliveredContextDocsSig(
        runContextDocs,
        contextDocsSignature(task.contextDocs),
      );
    const canRestart = hasBootArgs;
    // 保命轮换（2026-09-03 OOM 根治）：当前 SDK 会话累计 input 超水位 → 不续接、
    // 走下面懒重启分支关旧建新（起手 prompt 注入近 12 轮摘要、与 resume 失败降级同路）。
    // 阈值极高正常会话撞不上；队列/drain 语义与切模型懒重启完全一致、不新增路径。
    // 注：无 bootArgs（canRestart=false）时 unchanged 恒 true，本来也起不了新会话，轮换自然不触发。
    // 2026-09-24 加速度水位：只认 sessionInputTokens（老任务 total 再大也不误杀）。
    const rotationDue =
      isSessionRotationDue(rotationUsageOf(task)) ||
      isPerfRotationDue(rotationUsageOf(task));
    if (rotationDue) {
      console.log(
        `[chat-reply] task=${task.id} 会话累计 input 超水位、本轮轮换新会话`,
      );
      // 轮换频率取证（速度水位校准用）：记 rotation.log，终端 console 照打。
      // mem/perf 双旗 + 堆值：>2M 时两边都满足，不记分不清 50 万灵不灵。
      appendTimingLog("rotation.log", [
        `${new Date().toISOString()} [rotation] task=${task.id} via=chat-lazy-restart mem=${isSessionRotationDue(rotationUsageOf(task))} perf=${isPerfRotationDue(rotationUsageOf(task))} heap=${heapPressure().ratio.toFixed(2)} sessionInputTokens=${rotationUsageOf(task).sessionInputTokens ?? -1}`,
      ]);
    }
    // Cursor 原生支持 agent.send(prompt, { model }) 热切换：常规发消息仅切模型时无需销毁重建会话，
    // 直接复用当前会话并由 sendChatMessage 透传新模型；非 Cursor 提供方仍需懒重启。
    const cursorHotSwitch =
      providerUnchanged &&
      runProvider !== null &&
      isCursorProvider(runProvider) &&
      !!task.model?.id?.trim() &&
      modelEquals(task.model, effectiveModel!);
    const unchanged =
      !runModel ||
      !canRestart ||
      ((modelEquals(runModel, effectiveModel!) || cursorHotSwitch) &&
        mcpUnchanged &&
        reposUnchanged &&
        providerUnchanged &&
        contextDocsUnchanged &&
        !rotationDue);

    if (unchanged) {
      // 队列非空或 drain 中 → 入队，勿在已排队消息前插队直接 send。
      // 例外：resume owner 是预约确定的先到者，必须先发自己这条——不得把自己排到
      // 并发输家后面（否则 A resume 后 flush B、A 见 draining 再入队 → 顺序 B→A 反转）。
      // 后续队列等 owner run 结束由统一 flush 排出，FIFO 恢复 A→B。
      //
      // 「run 正在跑」（isChatSendBusy）也直接入队、不再先打发送前快照：下面 sendChatMessage 对非 owner 见忙必回 busy、
      // 然后才入队，而快照（captureChatCheckpoint，要扫仓库 git 状态、大仓 1–10s）这时已经白打了——
      // 排队的消息 flush 时会自己重打（chat-runner.flushChatQueue），这份快照没人用。
      // 更糟的是它把「入队」整整推迟了一个快照：客户端本地早就显示「排队中」，服务端队列还是空的，
      // 这几秒里点开排队面板只能看到「队列已空」（2026-11-19 实测：快照 10.4s、sendChatMessage=0ms 即这条路径）。
      // 判定与入队之间没有 await（enqueueOrReject 入队前同步），与上面两个条件同等原子；
      // 判定后 run 恰好结束的窄窗口由 run 末尾的「放 runActive → 同步 flush」兜住（排队时 runActive 仍为 true）。
      // 保活直送失败回落时用：气泡已落过盘就别在入队后重复写（见 enqueueOrReject 的 skipPersistEvent）
      let keepAlivePersisted = false;
      let keepAlivePersistedEventId: string | undefined;
      let keepAliveExcludeMemoryThisTurn = false;
      let memoryRestartedFromKeepAlive = false;
      if (
        !resumedAsOwner &&
        (getChatQueueCount(task.id) > 0 ||
          isChatQueueDraining(task.id) ||
          isChatSendBusy(task.id))
      ) {
        // 「答完保持连接」：会话正挂着 wait(until_message=true)（run 活着、但没在干活）→ 这条消息直接交给它。
        // 不能入队：队列只在 run 收尾时 flush，而 keepalive 下那一轮永远不会自己收尾，消息会永远卡在队里。
        // 队列非空 / drain 中 / 外来内容不劫持：那些按既有队列语义走。
        if (
          getChatQueueCount(task.id) === 0 &&
          !isChatQueueDraining(task.id) &&
          isChatSendBusy(task.id) &&
          !options.foreignContentTurn &&
          isWaitingForNextMessage(task.id)
        ) {
          const kaEventId = newEventId();
          const kaInstanceId = getChatRunInstanceId(task.id);
          const kaInstanceKey = kaInstanceId !== null ? String(kaInstanceId) : "";
          const kaMem = await prepareMemoryForTurn({
            task,
            channel: "chat",
            trigger: chatMemTrigger,
            originalText: text || fallbackText,
            eventId: kaEventId,
          });
          const kaGate = await reserveAndCheckMemoryBeforeSend(
            kaMem,
            kaInstanceKey,
            task.sessionAgentId ?? undefined,
            { taskId: task.id },
          );
          if (kaGate.decision === "restart") {
            // 原会话暴露记忆已失效：彻底销毁旧保活上下文，落入下方 Mode 2 干净重建新会话
            restartedEventId = kaEventId;
            restartedExcludeMemoryThisTurn = Boolean(kaMem?.hadExcludeNext);
            restartedSkipExplicitMemoryCommand = true;
            restartedInheritedExplicitCommandNote = kaMem?.explicitCommandNote;
            restartedNoMemoryThisTurn = Boolean(kaMem?.noMemoryThisTurn);
            settleTurnMemory(kaMem, "failed");
            interruptWaits(task.id, "skip");
            cancelChatRun(task.id, { reason: "restart" });
            forceClearChatRun(task.id);
            memoryRestartedFromKeepAlive = true;
          } else {
            if (kaGate.decision === "allow") {
              preMarkTurnMemoryDelivered(kaMem);
            }
            const ka = await deliverToKeepAliveWait(task.id, {
              // 附件段必须在这里拼上：`agentText`（composeUserTurnText）只出正文 + 上下文尾巴，
              // 图片 / 文件是**靠绝对路径 + `read`** 交给模型的——不拼的话保活挂着时用户贴的截图模型完全看不到。
              // 第 4 个参数（keepalive 段）不传：要不要再挂由 `[WAIT_MESSAGE]` 的返回文案说，避免双份。
              text: composeChatPrompt(
                agentText || fallbackText,
                imageAbsPaths,
                attachmentAbsPaths.length > 0 ? attachmentAbsPaths : undefined,
                false,
                undefined,
                { memorySection: resolveEffectiveMemorySection(kaGate) },
              ),
              // 不打 git 快照（与上面的 busy 入队同口径：这一轮结束时间不可预知，快照会白打）
              persist: () => persistReplyAndCheckpoint(KEEPALIVE_NO_CHECKPOINT, kaEventId),
            });
            if (ka.delivered) {
              settleTurnMemory(kaMem, "delivered", kaInstanceKey);
              if (clientItemId) {
                settleMessageHandedOff(task.id, clientItemId);
              }
              // agent 已接管这条消息 → 那组没答的提问就此跳过
              await askSkip.commit();
              const fresh = await getTask(task.id);
              return new Response(
                JSON.stringify({
                  ok: true,
                  task: fresh ?? task,
                  autoStarted: false,
                  ...(clientItemId
                    ? { itemId: clientItemId, settled: true, outcome: "delivered" }
                    : {}),
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            settleTurnMemory(kaMem, "failed");
            // 没送达（等待在这几个 await 里被 abort / 兜底定时器收尾）→ 落回入队。
            // 气泡已经落过盘的话必须带 skipPersistEvent；无论是否已落盘都必须保留 kaEventId 与 hadExcludeNext，
            // 确保先前针对 kaEventId 的 event_suppress 与后续落盘事件 ID 严格对齐。
            keepAlivePersisted = ka.persisted;
            keepAlivePersistedEventId = kaEventId;
            keepAliveExcludeMemoryThisTurn = Boolean(kaMem?.hadExcludeNext);
            restartedSkipExplicitMemoryCommand = true;
            restartedInheritedExplicitCommandNote = kaMem?.explicitCommandNote;
            restartedNoMemoryThisTurn = Boolean(kaMem?.noMemoryThisTurn);
          }
        }
        if (!memoryRestartedFromKeepAlive) {
          // 别人的内容不能直送（直送不经过中途标记 = 无标记送达；见 ChatInjectOptions.foreignContentTurn），
          // 但它也不能光排队：keepalive 下这一轮永远不会自己收尾，队列就永远不 flush。
          // 所以先把那个等待结束掉（叫醒 = 本轮正常收尾 → 收尾链里的 flushChatQueue 会把这条按序送出）。
          if (options.foreignContentTurn && isWaitingForNextMessage(task.id)) {
            interruptWaits(task.id, "skip");
          }
          return enqueueOrReject({
            skipPersistEvent: keepAlivePersisted,
            persistedEventId: keepAlivePersistedEventId,
            ...(keepAliveExcludeMemoryThisTurn ? { excludeMemoryThisTurn: true } : {}),
          });
        }
      }
      // 保活分支已因 memory gate restart 销毁旧会话时，直接跳过热发送与重复 checkpoint，落入下方 Mode 2 干净重建
      if (!memoryRestartedFromKeepAlive) {
      // owner 场景 unchanged 必为 true：会话刚用本请求 bootArgs.model / 当前 task 设置建的。
      // try/catch：resume→send 之间任一 throw 必须释放认领；send 成功后勿释放（已是真 run）。
      let sentOk = false;
      try {
        // 刚恢复完会话：下一步是快照 + 把消息交给 SDK（~0.3–0.5s + 受理）。
        // 热路径（没走过 resume）这一步太快、不报，免得一闪而过
        if (resumedAsOwner) {
          publishBootProgress(task.id, "send", BOOT_TEXT_SEND);
        }
        // 快照必须在 agent.send 之前（send 后 consume 即可能改文件）。
        // 冷路径：已经和 resume 并行跑过，这里等的只是残余（多半是现成结果）；热路径现打
        const capture = await sendTimed(
          "checkpoint#send",
          earlyCapture ?? tryCaptureCheckpoint(),
        );
        // ownerInstanceId：owner 实例精确匹配才跳过 runActive 早退；
        // checkpoint 期间被 stop 摘除 / forceClear 换新实例 → send 内按
        // cancelled / owner_invalid 收敛（取消是终态、绝不能当可重试故障）
        // 受理前各阶段耗时（resume / checkpoint / 存图 …）并进本 run 的汇总记录；
        // 必须在 sendChatMessage 被调用（= 创建 perf tracker）之前记
        notePrep(task.id, {
          stages: { ...sendStages, preSend: Date.now() - sendT0 },
          tags: { via: "inject" },
        });
        // 「别人的内容在驱动」的一轮：标记在这里、紧贴送达登记（不在入口登记：上面的快照要等一阵，上一轮 run 的收尾会把早登记的标记清掉）。
        // 与下面 sendChatMessage 之间不得有 await
        let sent: Awaited<ReturnType<typeof sendChatMessage>>;
        const sendEventId = newEventId();
        const sendMem = await prepareMemoryForTurn({
          task,
          channel: "chat",
          trigger: chatMemTrigger,
          originalText: text || fallbackText,
          eventId: sendEventId,
        });
        const liveSendInstanceId = ownerInstanceId ?? getChatRunInstanceId(task.id);
        const sendInstanceKey = liveSendInstanceId !== null ? String(liveSendInstanceId) : "";
        const sendGate = await reserveAndCheckMemoryBeforeSend(
          sendMem,
          sendInstanceKey,
          task.sessionAgentId ?? undefined,
          { taskId: task.id },
        );
        if (sendGate.decision === "restart") {
          // 已暴露记忆失效：放弃旧会话并回落到干净新会话
          restartedEventId = sendEventId;
          restartedExcludeMemoryThisTurn = Boolean(sendMem?.hadExcludeNext);
          restartedSkipExplicitMemoryCommand = true;
          restartedInheritedExplicitCommandNote = sendMem?.explicitCommandNote;
          restartedNoMemoryThisTurn = Boolean(sendMem?.noMemoryThisTurn);
          settleTurnMemory(sendMem, "failed");
          cancelChatRun(task.id, { reason: "restart" });
          forceClearChatRun(task.id);
          sent = "no_session";
        } else {
          if (sendGate.decision === "allow") {
            preMarkTurnMemoryDelivered(sendMem);
          }
          registerForeignMark();
          sent = await sendTimed(
            "sendChatMessage",
            sendChatMessage(
              task,
              agentText || fallbackText,
              imageAbsPaths,
              attachmentAbsPaths.length > 0 ? attachmentAbsPaths : undefined,
              {
                ...(ownerInstanceId !== null ? { ownerInstanceId } : {}),
                ...(resolveEffectiveMemorySection(sendGate)
                  ? { memorySection: resolveEffectiveMemorySection(sendGate) }
                  : {}),
              },
            ),
          );
          settleTurnMemory(sendMem, sent === "sent" ? "delivered" : "failed", sendInstanceKey);
        }
        if (sent === "sent") {
          sentOk = true;
          // 已送达 = 内容进了正在跑的那一轮，那一轮靠这个标记限制 desktop_* 等；标记从这一刻起归 run 收尾按名清。
          // 先把 token 交出去，再做后面任何 await（commit / 存图 / 取最新任务）：它们万一抛错，handleChatReplyInject 的 finally 见
          // accepted=false 会按 foreignRef.token 回滚，把已送达的内容的保护清了（第十三轮评审 P3-1，与上面 askSkip 回写分支的第十二轮 P3-3 同一类）
          foreignRef.token = undefined;
          // agent 已接管这条消息 → 那组没答的提问就此跳过（作废事件 + 飞书卡片终态）
          await askSkip.commit();
          // send===sent 即 handedOff（agent 已接管）；落盘失败仍算已送达
          if (clientItemId) {
            settleMessageHandedOff(task.id, clientItemId);
          }
          // send 后落盘——失败不能伪装未发送；带 persistWarning
          let persistWarning: string | undefined;
          try {
            const replyEvent = await persistReplyAndCheckpoint(capture, sendEventId);
            if (replyEvent && clientItemId) {
              // 已 handedOff；markPersisted 对终态 no-op，保留调用语义清晰
              markMessagePersisted(task.id, clientItemId);
            }
            if (!replyEvent) {
              // ENOENT（任务已删）→ 原文未落盘，但消息已送达
              persistWarning = PERSIST_WARNING_DELIVERED;
              console.error(
                `[chat-reply] 已送达但持久化失败（ENOENT/未写）task=${task.id}`,
              );
            }
          } catch (persistErr) {
            console.error(
              `[chat-reply] 已送达但持久化失败 task=${task.id}:`,
              persistErr,
            );
            persistWarning = PERSIST_WARNING_DELIVERED;
          }
          const fresh = await getTask(task.id);
          return new Response(
            JSON.stringify({
              ok: true,
              task: fresh ?? task,
              autoStarted: false,
              // direct 也回 itemId，便于 client 对账 / 同 id 重试命中 settled
              ...(clientItemId ? { itemId: clientItemId, settled: true, outcome: "delivered" } : {}),
              ...(persistWarning ? { persistWarning } : {}),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // owner claim 在 checkpoint 窗口被用户 stop 摘除 → 明确 409 终止，
        // 绝不落到下面「起新会话」把这条消息重放出去（AI 在「已停止」后又启动）
        // finally 释放 accepting
        if (sent === "cancelled") {
          return errorResponse("对话已被停止、本条消息未发送，请重新发送", 409);
        }
        // owner 实例被替换（懒重启 forceClear 等）→ 同样终止，
        // 不得把消息发给新实例、也不得入 mode 2 重放
        if (sent === "owner_invalid") {
          return errorResponse(
            "会话已被重启、本条消息未发送，请重新发送",
            409,
          );
        }
        // 未送达回落（busy 入队、no_session / send_failed 入队或落入 Mode 2 冷启动）：
        // 继承预生成 sendEventId 与 hadExcludeNext，确保 event_suppress 与最终落盘事件 ID 对齐。
        restartedEventId = sendEventId;
        restartedExcludeMemoryThisTurn = Boolean(sendMem?.hadExcludeNext);
        restartedSkipExplicitMemoryCommand = true;
        restartedInheritedExplicitCommandNote = sendMem?.explicitCommandNote;
        restartedNoMemoryThisTurn = Boolean(sendMem?.noMemoryThisTurn);
        // busy：run 在跑 / rewind 门闩中 → P5.1 入队（202）；
        // owner 早退路径已在 sendChatMessage 内释放认领
        if (sent === "busy") {
          const queuedResp = await enqueueOrReject();
          // owner busy 时 release 发生在 enqueue 之前——若 release
          // 当时 queue=0（没调度 drain）、且门闩在 release→enqueue 之间解除，这条
          // 202 入队的消息会永久悬空（idle + 队列非空 + 无人 drain）。入队成功后
          // 幂等补一次 release：内部见 queue>0 且非 draining 会补调度 deferred drain。
          if (queuedResp.status === 202 && ownerInstanceId !== null) {
            releaseChatRunClaim(task.id, ownerInstanceId);
          }
          return queuedResp;
        }
        // no_session / send_failed：会话没了（send 抛错已 close / record 消失）
        // → 落到下面起新会话；防御复查：极端竞态下别处刚起了会话则入队
        if (hasChatSession(task.id)) {
          return enqueueOrReject();
        }
      } catch (err) {
        // release 必须带 claim 的 instanceId——实例已被替换时内部 no-op、不碰新实例
        // message op 由外层 finally 统一 release（堵住 rethrow 幽灵 accepting）
        if (!sentOk && ownerInstanceId !== null) {
          releaseChatRunClaim(task.id, ownerInstanceId);
        }
        throw err;
      }
      }
    } else {
      // owner 理论上不会进懒重启（会话刚用本请求设置建的）；防御释放认领
      if (ownerInstanceId !== null) releaseChatRunClaim(task.id, ownerInstanceId);

      // V0.10.1：更新就位未重启 → 起新会话必挂死。懒重启会关掉还健康的旧会话、拦在关之前
      // 409 走外层 finally release（堵住原 claimedThisRequest 漏口）
      const pendingRestartMsg = await checkUpdatePendingRestart();
      if (pendingRestartMsg) return errorResponse(pendingRestartMsg, 409);

      // 模型 / MCP / workdir / 提供方变了 → 懒重启：关旧会话、起新会话（这条消息作当前句）、
      // 最近对话正文由 runChatSession 注入起手 prompt，更早的仍可 read events.jsonl
      // reason 必须带：close 时据此把「被连带取消的后台子代理」如实告诉用户（缺省 user = 静默，
      // 但这里不是用户点的停止）
      cancelChatRun(task.id, { reason: "restart" });
      const stopped = await sendTimed(
        "waitForChatToStop",
        waitForChatToStop(task.id, CHAT_RESTART_STOP_TIMEOUT_MS),
      );
      if (!stopped) {
        console.warn(
          `[chat-reply] task=${task.id} 懒重启：旧会话没在 ${CHAT_RESTART_STOP_TIMEOUT_MS}ms 内退、强清继续`,
        );
        forceClearChatRun(task.id);
      }
      if (runProvider !== null && runProvider !== wantProvider) {
        const settingsResult = await readSettingsFile();
        const migrated =
          settingsResult.status === "ok"
            ? migrateProviderSettings(settingsResult.settings)
            : { customProviders: [] };
        const label = providerDisplayName(
          { customProviders: migrated.customProviders },
          wantProvider,
        );
        await writeEventAndPublish(task.id, {
          kind: "info",
          text: `已切换到 ${label}，本窗口用新会话继续，上方历史仍保留。`,
        });
        rebuildInfoCovered = true;
      }
      // 保命轮换提示（2026-09-03 OOM 根治）：info 事件在事件流里显示为灰色居中细线、无需 UI 改动
      if (rotationDue) {
        await writeEventAndPublish(task.id, {
          kind: "info",
          text: SESSION_ROTATION_INFO_TEXT,
        });
        rebuildInfoCovered = true;
      }
    }
  }

  // 模式 2：起新会话（首条 / 会话已关 / 懒重启后）
  // 校验 bootArgs——先于落事件，缺凭据不写假「已发送」
  // 400 由外层 finally release
  if (!bootArgs || typeof bootArgs.apiKey !== "string") {
    return errorResponse("缺 bootArgs.apiKey、起新会话必传");
  }
  if (!isValidModel(effectiveModel)) {
    return errorResponse("bootArgs.model 非法");
  }

  // 防重复启动：会话还在（send 失败但 run 在跑等 race）→ 同样入队
  if (hasChatSession(task.id)) {
    return enqueueOrReject();
  }

  // 同步占「起新会话」lease。并发首条 / rewind 进行中 → 失败方入队，
  // 避免两个请求都过 hasChatSession===false 后各自 fire runChatSession、后者被吞。
  // token 供后续每个 await 后复查；stop/DELETE 的 cancelChatStart 会使 lease 失效。
  const startToken = tryReserveChatStart(task.id);
  if (startToken === null) {
    return enqueueOrReject();
  }

  // lease 被 stop/DELETE 撤销 → 409（对齐 send 路径「对话已被停止」文案）
  const leaseAbortedResponse = (): Response =>
    errorResponse("对话已被停止或任务已删除、本条消息未发送，请重新发送", 409);

  // agentStarted 标记「会话已可被 flush 消费」。runChatSession 同步 prologue
  // 即注册 runningChats，fire 后立刻置 true；finally 据此判断要不要清滞留队列。
  let agentStarted = false;
  // 当前消息入队被拒（队满 / rewind 门闩 409）≠ 启动失败——
  // 此时队里已 202 的消息不能被 finally 补偿误清（语义是「本条进不去」而非「整队作废」），
  // 它们等下一个请求走 队列优先启动消费。
  let skipQueueCompensation = false;
  try {
    // V0.10.1：更新就位未重启 → 起新 Run 必挂死、拦在标 running 之前
    const pendingRestartMsg = await checkUpdatePendingRestart();
    // await 后复查 lease（stop/DELETE 可能发生在 pendingRestart 检查期间）
    // 未 transfer 前由外层 finally release
    if (!isChatStartLeaseValid(task.id, startToken)) {
      return leaseAbortedResponse();
    }
    if (pendingRestartMsg) {
      return errorResponse(pendingRestartMsg, 409);
    }

    // 队列优先启动——预约赢家失败后滞留 / 并发输家入队时，不得用当前消息插队作 firstMessage
    if (getChatQueueCount(task.id) > 0) {
      // 先把当前消息入队保序；队满 / rewind 门闩 → 409（finally 仍 release、但不清队）
      const enqueued = await enqueueOrReject();
      if (enqueued.status !== 202) {
        skipQueueCompensation = true;
        return enqueued;
      }

      const head = dequeueChatMessage(task.id);
      if (!head) {
        // 刚检查 count>0 并入队，理论上必有队首；抛出让 finally 清队告知
        throw new Error("队列优先启动：dequeue 得到空队首");
      }

      // dequeue 后立即登记 in-flight——checkpoint/落盘/启动全程 active
      beginChatQueueInFlight(task.id, head.itemId);
      const genAtDequeue = getChatQueueGeneration(task.id);

      // head 已出队；抛错 / lease 失效须塞回，但 generation 变了
      // 或已真终态（handedOff/failed）不得复活。persisted 非终态 → 允许 skipPersist 重排。
      let replyEventPersisted = false;
      let firstMessageEventId: string | undefined = head.persistedEventId;
      const requeueHeadIfSameGen = (): void => {
        if (getChatQueueGeneration(task.id) !== genAtDequeue) {
          // 已被 stop/DELETE 等 sink 清掉——只收尾 in-flight，禁止 enqueueFront 复活
          endChatQueueInFlight(task.id);
          return;
        }
        // 仅真终态拒绝重排（不再用 recentSettled delivered 误挡 persisted）
        if (isMessageOperationTerminal(task.id, head.itemId)) {
          endChatQueueInFlight(task.id);
          return;
        }
        if (replyEventPersisted) {
          head.skipPersistEvent = true;
          if (firstMessageEventId) head.persistedEventId = firstMessageEventId;
        }
        enqueueChatMessageFront(task.id, head);
        endChatQueueInFlight(task.id);
      };
      /** lease 失效时塞回队首再 409（与 catch 同口径） */
      const abortLeaseAndRequeue = (): Response => {
        requeueHeadIfSameGen();
        return leaseAbortedResponse();
      };
      /**
       * persisted 后无法重排时提交明确 failed（UI 未送达），禁止留下 delivered 假账。
       */
      const failHeadIfPersistedOrRequeue = (): void => {
        if (replyEventPersisted && getChatQueueGeneration(task.id) !== genAtDequeue) {
          // generation 已变 = sink 已处理；若尚未终态则补 failed
          if (!isMessageOperationTerminal(task.id, head.itemId)) {
            settleMessageFailed(task.id, head.itemId, "stopped");
          }
          endChatQueueInFlight(task.id);
          return;
        }
        requeueHeadIfSameGen();
      };
      try {
        if (head.skipPersistEvent) {
          // 入队方已落过 user_reply：不落事件、不打 checkpoint，直接以其内容起会话
          // 仍是 persisted，handoff 成功后才 settle delivered
          markMessagePersisted(task.id, head.itemId);
          replyEventPersisted = true;
          await failpoint("chatReply.afterQueuePriorityPersist");
        } else {
          // 队首尚未落事件 → 先快照再按队首字段写 user_reply（形状对齐 persistUserReply）
          const capture = await sendTimed("checkpoint#queue", tryCaptureCheckpoint());
          // 测试可在 checkpoint 后挂起——此时 queue_state 必须仍含 head id
          await failpoint("chatReply.afterQueuePriorityCheckpoint");
          // checkpoint 可能很慢——落 user_reply 之前必须复查，绝不为已删任务写气泡
          if (!isChatStartLeaseValid(task.id, startToken)) {
            return abortLeaseAndRequeue();
          }
          // 两阶段暂存 rewind 点：未确认落盘前不挤掉既有有效点，lease 失效或落盘失败即撤销（#40）
          let preEventId: string | undefined = head.persistedEventId;
          let checkpointPersisted = false;
          if (capture.ok) {
            const eventId = preEventId ?? newEventId();
            preEventId = eventId;
            checkpointPersisted = await stageCheckpointForReply(task.id, eventId, capture);
            if (!checkpointPersisted) {
              console.warn(
                `[chat-reply] rewind 点落盘失败，该消息不可回退 task=${task.id} event=${preEventId}`,
              );
            }
            if (!isChatStartLeaseValid(task.id, startToken)) {
              if (checkpointPersisted) {
                await discardStagedCheckpoint(task.id, eventId);
              }
              return abortLeaseAndRequeue();
            }
          }
          // head.extraMeta（飞书 source 等）浅合并——与 flushChatQueue 补给同口径
          const meta: Record<string, unknown> = { ...(head.extraMeta ?? {}) };
          if (head.savedImages && head.savedImages.length > 0) {
            meta.images = head.savedImages;
          }
          if (head.attachmentMetas && head.attachmentMetas.length > 0) {
            meta.attachments = head.attachmentMetas;
          }
          if (checkpointPersisted) meta.checkpointed = true;
          // queue-priority head 落盘必须带 queueItemId——两 tab 同文案时按 id 对账、互不清错
          meta.queueItemId = head.itemId;
          // 队列补给 user_reply——send/start 前 strict；失败 5xx、塞回队首、不起 session
          let replyEvent;
          try {
            replyEvent = await writeUserEventAndPublishStrict(task.id, {
              ...(preEventId ? { id: preEventId } : {}),
              kind: "user_reply",
              text: head.displayText,
              meta,
            });
          } catch (persistErr) {
            if (checkpointPersisted && preEventId) {
              await discardStagedCheckpoint(task.id, preEventId);
            }
            console.error(
              `[chat-reply] 队列补给落盘失败 task=${task.id}:`,
              persistErr,
            );
            requeueHeadIfSameGen();
            return errorResponse(PERSIST_FAIL_RETRY_MESSAGE, 500);
          }
          if (!replyEvent) {
            if (checkpointPersisted && preEventId) {
              await discardStagedCheckpoint(task.id, preEventId);
            }
            // ENOENT：任务已删——塞回并按 lease 失效收敛（abort 内会 enqueueFront）
            return abortLeaseAndRequeue();
          }
          if (checkpointPersisted && preEventId) {
            await commitStagedCheckpoint(task.id, preEventId);
          }
          // user_reply 落盘 → persisted（非终态）；handoff 前可 skipPersist 重排
          replyEventPersisted = true;
          markMessagePersisted(task.id, head.itemId);
          firstMessageEventId = replyEvent.id;
          // 测试可在 persisted 后、handoff 前挂起（注入 stop/DELETE）
          await failpoint("chatReply.afterQueuePriorityPersist");
        }

        // 置 running / 起 session 前最后复查
        if (!isChatStartLeaseValid(task.id, startToken)) {
          failHeadIfPersistedOrRequeue();
          return leaseAbortedResponse();
        }
        const runningTask = await setTaskRunStatus(task.id, "running");
        // meta 已删 → 不得用内存 stale task 启动
        if (!runningTask || !isChatStartLeaseValid(task.id, startToken)) {
          failHeadIfPersistedOrRequeue();
          return leaseAbortedResponse();
        }
        publishTaskStreamEvent(task.id, { kind: "task", task: runningTask });

        // fire 前最后一道 lease 校验
        if (!isChatStartLeaseValid(task.id, startToken)) {
          failHeadIfPersistedOrRequeue();
          return leaseAbortedResponse();
        }
        // fire runner；handedOff 仅由 runner 在 agent.send resolve 后提交
        const sessionPromise = runChatSession({
          task: runningTask,
          apiKey: bootArgs.apiKey,
          model: effectiveModel!,
          firstMessage: {
            text: head.agentText,
            imagePaths: head.imageAbsPaths,
            attachmentPaths: head.attachmentAbsPaths,
          },
          firstMessageDisplayText: head.displayText || head.agentText,
          firstMessageEventId,
          startToken,
          clientItemId: head.itemId,
          // 队首是外来内容（它可能是更早入队的、不一定是当前这条）：runner 在首包 agent.send 之前一刻登记中途标记，
          // 没送出去的出口由 runner 自己清（第五轮评审 N1）
          ...(head.foreignContentTurn === true ? { foreignContentTurn: true } : {}),
          ...(head.memoryTrigger ? { memoryTrigger: head.memoryTrigger } : {}),
          ...(head.excludeMemoryThisTurn ? { excludeMemoryThisTurn: true } : {}),
          ...(head.skipExplicitMemoryCommand ? { skipExplicitMemoryCommand: true } : {}),
          ...(head.inheritedExplicitCommandNote ? { inheritedExplicitCommandNote: head.inheritedExplicitCommandNote } : {}),
          ...(head.noMemoryThisTurn ? { noMemoryThisTurn: true } : {}),
        });
        sessionPromise.catch((err) => {
          console.error(
            `[chat-reply] runChatSession task=${task.id} failed:`,
            err,
          );
        });
        // 让出 microtask：跑完同步 prologue（占位 starting / lease_cancelled / already_running）
        await Promise.resolve();
        if (isMessageOperationTerminal(task.id, head.itemId)) {
          // runner 已 settle failed（lease 等）→ 收尾 in-flight，不伪造 delivered
          endChatQueueInFlight(task.id);
          return leaseAbortedResponse();
        }
        if (isChatRunActive(task.id)) {
          // starting 占位已挂 → transfer 给 runner（非 handedOff）
          agentStarted = true;
          endChatQueueInFlight(task.id);
          // 与 runChatSession 同口径排除当前这条（skipPersistEvent 路径没有 firstMessageEventId、按文本排）
          await announceRebuiltIfNeeded({
            skipEventId: firstMessageEventId,
            skipUserText: head.agentText,
          });
        } else {
          // lease_cancelled 且未 settle（无 clientItemId 等）→ 重排
          failHeadIfPersistedOrRequeue();
          return leaseAbortedResponse();
        }
      } catch (innerErr) {
        // 塞回前：若本分支已成功落过 user_reply，标记 skipPersistEvent 防重复气泡
        failHeadIfPersistedOrRequeue();
        throw innerErr;
      }

      // 当前消息确实入队了 → 202 queued（与普通入队响应对齐）
      const fresh = await getTask(task.id);
      return new Response(
        JSON.stringify({
          ok: true,
          queued: true,
          queuedCount: getChatQueueCount(task.id),
          // 回传当前条 itemId（enqueueOrReject 时记下）
          itemId: lastEnqueuedItemId,
          task: fresh ?? task,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }

    // 确定会起新会话 → 先快照再落 user_reply（runner 要 firstMessageEventId 锚定本轮回答义务）
    const capture = await sendTimed("checkpoint#newsession", tryCaptureCheckpoint());
    // checkpoint 窗口是 stop/DELETE 高频命中区——落 user_reply 前必须复查
    if (!isChatStartLeaseValid(task.id, startToken)) {
      return leaseAbortedResponse();
    }
    // start 前落盘失败 → 5xx、不起 session（finally release）
    let replyEvent;
    try {
      replyEvent = await persistReplyAndCheckpoint(capture, restartedEventId);
    } catch (persistErr) {
      console.error(
        `[chat-reply] 起会话前落盘失败 task=${task.id}:`,
        persistErr,
      );
      return errorResponse(PERSIST_FAIL_RETRY_MESSAGE, 500);
    }
    if (!replyEvent) {
      // ENOENT：任务已删
      return leaseAbortedResponse();
    }
    // firstMessage 落盘 → persisted（非终态）
    if (clientItemId) {
      markMessagePersisted(task.id, clientItemId);
    }

    // 置 running 前复查
    if (!isChatStartLeaseValid(task.id, startToken)) {
      // 已有气泡但未 handoff → 明确 failed，禁止静默丢失
      if (clientItemId) {
        settleMessageFailed(task.id, clientItemId, "stopped");
      }
      return leaseAbortedResponse();
    }
    // 切 task.runStatus=running、fire-and-forget runChatSession
    const runningTask = await setTaskRunStatus(task.id, "running");
    // meta 已删时 setTaskRunStatus 返 null——绝不能 `runningTask ?? task` 用 stale 启动
    if (!runningTask || !isChatStartLeaseValid(task.id, startToken)) {
      if (clientItemId) {
        settleMessageFailed(task.id, clientItemId, "stopped");
      }
      return leaseAbortedResponse();
    }
    publishTaskStreamEvent(task.id, { kind: "task", task: runningTask });

    // runChatSession 前最后一道校验
    if (!isChatStartLeaseValid(task.id, startToken)) {
      if (clientItemId) {
        settleMessageFailed(task.id, clientItemId, "stopped");
      }
      return leaseAbortedResponse();
    }
    // 「别人的内容在驱动」的一轮：新会话带着这条消息起来，标记同样在这里、紧贴起会话登记（前面的快照 / 落盘 / 置 running 都有 await）。
    // 与下面 runChatSession 之间不得有 await
    registerForeignMark();
    const sessionPromise = runChatSession({
      task: runningTask,
      apiKey: bootArgs.apiKey,
      model: effectiveModel!,
      firstMessage: {
        // 这里不垫 fallbackText：冷启动首条的 prompt 由 runner 的 buildOpeningStanceSection 拼——
        // 纯附件时它自带「(空文本、看下方附件)」并列出附件清单，agent 不会收到空消息
        text: agentText,
        imagePaths: imageAbsPaths,
        attachmentPaths:
          attachmentAbsPaths.length > 0 ? attachmentAbsPaths : undefined,
      },
      firstMessageDisplayText: text || fallbackText,
      // 首条消息的 user_reply 事件 id（上面刚写）传给 runner、写进「Chat 任务启动」meta、
      // 兜底 A 据此精确定位本轮回答义务、不靠位置巧合
      firstMessageEventId: replyEvent?.id,
      startToken,
      // operation 交给 runner；send resolve 后才 handedOff
      clientItemId,
      // 并发首条撞上已在跑的会话时 runner 会把首条改入队：带上外来标志，出队送达时再登记标记，保护不丢（第五轮评审 N1）。
      // 上面 registerForeignMark 已登记过时，runner 内部登记因已有活标记而沿用、不重复
      ...(options.foreignContentTurn === true ? { foreignContentTurn: true } : {}),
      memoryTrigger: chatMemTrigger,
      ...(restartedExcludeMemoryThisTurn ? { excludeMemoryThisTurn: true } : {}),
      ...(restartedSkipExplicitMemoryCommand ? { skipExplicitMemoryCommand: true } : {}),
      ...(restartedInheritedExplicitCommandNote ? { inheritedExplicitCommandNote: restartedInheritedExplicitCommandNote } : {}),
      ...(restartedNoMemoryThisTurn ? { noMemoryThisTurn: true } : {}),
    });
    sessionPromise.catch((err) => {
      console.error(`[chat-reply] runChatSession task=${task.id} failed:`, err);
    });
    // 并发首条里别路的会话先占了位：runChatSession 在它的第一个 await 之前就把首条**同步**改入队、立刻返回 "already_running"
    // （队列项带 foreignContentTurn，出队送达时再登记标记）。这条消息此刻没有送达——预登记的标记不能挂到别人（常是属主自己）的 run 上，
    // 要等那一轮收尾才清，白白限制它的 desktop_* / 写所有者备注 / 建定时（第十四轮评审 P3-2；与直送路径 busy 改入队处的回滚同一做法）。
    // 下面那次 microtask 让出之后才读标志：已 settle 的 promise 的 then 回调排在 await 的续体之前
    // （「already_running 同步早返回」这条时序由 chat-runner-foreign-marker-cleanup 钉着，runner 往那条分支前加 await 会让这里悄悄失效）
    let queuedBehindOtherSession = false;
    void sessionPromise.then(
      (outcome) => {
        if (outcome === "already_running") queuedBehindOtherSession = true;
      },
      () => {
        /* 失败已由上面的 catch 记录 */
      },
    );
    // 同步 prologue 后 transfer；禁止占位即 delivered 200
    await Promise.resolve();
    if (clientItemId && isMessageOperationTerminal(task.id, clientItemId)) {
      // runner 已 settle failed
      return leaseAbortedResponse();
    }
    if (!isChatRunActive(task.id)) {
      if (clientItemId && !isMessageOperationTerminal(task.id, clientItemId)) {
        settleMessageFailed(task.id, clientItemId, "startup_failed");
      }
      return leaseAbortedResponse();
    }
    // starting 占位已挂 → transfer 给 runner；HTTP 返 persisted 202
    opHandle?.transfer();
    agentStarted = true;
    // 首条改入队（别路的会话在占、runner 回了 already_running）：这条没有送达，预登记的标记就地回滚；
    // 沿用别人标记时 token 为 undefined、不误清。没走这一支才是下面的「新会话已带着这条消息起来了」。
    // 让位版（第十五轮评审 P3-3 F1：此前是硬清）：别路 B 若也沿用了这个标记（置了 shared）并正占着会话，硬清会让 B 那一轮失去保护——
    // B 的 run 在跑就让位，标记留给它的收尾按名清；没人沿用就照清。runner 回 already_running 发生在它内层 begin 之前，所以这里不存在「自己沿用自己」
    if (queuedBehindOtherSession) rollbackForeignContentMidRun(id, foreignRef.token);
    // 新会话已带着这条消息起来了：标记归 run 收尾按名清，token 交出去——后面的 commit / 取最新任务万一抛错，
    // handleChatReplyInject 的 finally 不会再按 token 把它回滚（第十三轮评审 P3-1；同上面直送路径）
    foreignRef.token = undefined;
    // 新会话已带着这条消息（含跳过上下文）起来了 → 落跳过标记
    await askSkip.commit();
    // 懒重启 / resume 失败降级后的新会话：告诉用户 AI 保留了多少上文（首条消息无历史则不写）
    // skipUserText 只在没有 skipEventId 时按正文剔除当前这条（用来和事件里的原文比对），不是送给 agent 的文本——所以不垫 fallbackText
    await announceRebuiltIfNeeded({
      skipEventId: replyEvent?.id,
      skipUserText: agentText,
    });

    const fresh = await getTask(task.id);
    const phase =
      (clientItemId
        ? getMessageOperation(task.id, clientItemId)?.phase
        : undefined) ?? "persisted";
    return new Response(
      JSON.stringify({
        ok: true,
        task: fresh ?? task,
        autoStarted: true,
        // 不伪造 delivered；client 等 handedOff / recentSettled
        ...(clientItemId
          ? { itemId: clientItemId, phase, accepting: phase === "accepting" }
          : {}),
      }),
      { status: 202, headers: { "Content-Type": "application/json" } },
    );
  } finally {
    // 幂等：runChatSession 同步 prologue 已带 token release 过也无妨；
    // 兜的是中途 throw / early return（pendingRestart / lease 失效等）的预约泄漏
    releaseChatStart(task.id, startToken);

    // 补偿统一放 finally（覆盖 throw 与所有 early return，含 409 pendingRestart）。
    // 条件：会话没真正起来、队列非空、且尚无存活会话 → 否则滞留队列无人消费。
    // 先同步 failQueuedItems（唯一 sink、不可被阻断），再 best-effort 落 info——
    // 补偿不能排在可失败的日志后面。
    if (
      !skipQueueCompensation &&
      !agentStarted &&
      getChatQueueCount(task.id) > 0 &&
      !hasChatSession(task.id)
    ) {
      const failedIds = failQueuedItems(task.id, {
        reason: "startup_failed",
      });
      const n = failedIds.length;
      if (n > 0) {
        try {
          // 清队系统通知写+publish 同链
          await writeEventAndPublish(task.id, {
            kind: "info",
            text: `会话未能启动，${n} 条排队消息未送达、请重新发送`,
          });
        } catch (logErr) {
          console.warn(
            `[chat-reply] 清队后写 info 失败 task=${task.id}:`,
            logErr,
          );
        }
      }
    }
  }
  } finally {
    // 发送预处理耗时汇总（单行，快照/恢复/send/落盘各节耗时一目了然）。
    // main.log 减负：>10s warn、>1s info，1s 内正常发送不记行（慢阶段各自 warn 已覆盖）。
    try {
      const total = Date.now() - sendT0;
      const line = `[chat-reply] send timings task=${id} total=${total}ms ${sendMarks.join(" ")}`;
      if (total > 10000) console.warn(line + "（超 10s，疑似发送卡顿）");
      else if (total > 1000) console.log(line);
      // 文件镜像：全量记（question 侧同理：>1s 门限会漏对账）。
      appendTimingLog("chat-reply-timings.log", [
        `${new Date().toISOString()} ${line}`,
        ...sendSlowLines,
      ]);
    } catch {
      /* 取证日志不得影响主流程 */
    }
    // MessageOperation handle 统一出口（transfer / terminal / release+staged 回滚）
    opHandle?.finalize();
  }
};
