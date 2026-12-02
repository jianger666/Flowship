/**
 * 假 lark-cli——只认「往群里发一张卡」的两条命令（外加按需编排的 `auth status`），用来驱动**真的** lark-api（`runLark` → `sendInteractiveCardToChat`），
 * 让「建卡实体」与「发消息」两步各自按剧本成功 / 被拒 / 超时 / 起不来 / 挂住（第 40 轮评审 P3-2；第 41 轮评审补了「起不来」与 `auth status`）。
 *
 * 为什么不直接 mock `sendCard`：提测占位要分清的恰恰是**默认 sendCard 内部**的两步——注入一个整体 reject 的 `sendCard` 看不出它出在哪一步，
 * 也就验不到「默认实现有没有给建卡阶段的错打上记号、`shareToRequirementGroup` 有没有认出来」。这里只把 lark-cli 子进程换成假的，
 * 其余（参数拼装、win32 命令行预检、错误归一化、阶段记号、占位判断）全是真的。
 *
 * 命令的识别（lark-api 里的真实 argv）：
 * - 建卡实体：`api POST /open-apis/cardkit/v1/cards …`
 * - 发消息：`im +messages-send --chat-id … --msg-type interactive …`
 * - `auth status`：**只有用例给了 `script.auth_status` 才识别**（`mapExternalError` 事后查本机凭据要走它；不给 = 与以前一致，按「没编排的命令」抛错，
 *   于是默认的 `probeLarkAuthStatus` 吞掉错误返回 null——既有用例的 `calls` 断言不受影响）
 * 其它命令一律抛错——漏编排立刻炸，不静默放行。
 *
 * 红线：这里**从不**起真子进程、不联网——`__setLarkExecForTest` 把 exec 整个换掉；vitest 下即使漏装，lark-api 也有 `denyRealExec` 闸（见 lark-api.ts）。
 * 每次调用的阶段 / 二进制 / argv 都记在 {@link FakeCardCli.invocations}，用例可以据此断言「确实走的是这个假夹具、参数是什么」。
 */
import {
  __resetLarkBinCacheForTest,
  __setLarkExecForTest,
  __setLarkPlatformForTest,
  __setLarkRetryBaseForTest,
  resolveLarkCliBin,
} from "@/lib/server/feishu-bridge/lark-api";

export type CardCliStage = "create" | "send" | "auth_status";

/** lark-cli 起不来的两种常见原因：二进制不存在（ENOENT）/ 没有执行权限（EACCES） */
export type SpawnErrorCode = "ENOENT" | "EACCES";

/** 一次调用的剧本 */
export type CardCliReply =
  /** lark-cli 成功；`data` 缺省 = 该命令的标准成功回包（建卡 `{ card_id }` / 发消息 `{ chat_id, message_id }` / `auth status` 的 bot 可用快照）；传 `{}` 可造出「成功但回包缺 id」 */
  | { kind: "ok"; data?: Record<string, unknown> }
  /** 飞书明确拒收：lark-cli 往 stdout 打 `{ ok:false, error }`、以非 0 退出（`normalizeLarkError` 从里面抽 code / message） */
  | { kind: "reject"; error: Record<string, unknown> }
  /** 单次 30 秒超时被杀（execFile 的 `killed`）——结果不明 */
  | { kind: "killed" }
  /**
   * lark-cli 根本没起来（spawn 失败）：`execFile` 的真实形状——message 是 `spawn <bin> <CODE>`、`code` 是**字符串**、
   * 没有 `killed`、stdout / stderr 都是空串（形状取自 Node 22 对不存在 / 无执行权限的二进制的实测报错）。
   */
  | { kind: "spawn_error"; code: SpawnErrorCode }
  /** 一直挂着，直到 {@link FakeCardCli.settleHang} 收尾 */
  | { kind: "hang" };

/** 一次被假夹具接住的 lark-cli 调用 */
export interface CardCliInvocation {
  stage: CardCliStage;
  /** lark-api 解析出的二进制（`resolveLarkCliBin()`：数据目录里的 / PATH 上的 `lark-cli`）——只是个名字，从未被执行 */
  bin: string;
  /** 完整 argv（lark-api 已补上 `--as bot --json`） */
  args: string[];
}

export interface FakeCardCli {
  /** 按调用先后记下的阶段 */
  readonly calls: CardCliStage[];
  /** 同上，带二进制与完整 argv（断言「确实走了假夹具、参数是这样」用） */
  readonly invocations: CardCliInvocation[];
  /** 把当前挂着的那次调用收尾（resolve / reject 由 reply 决定） */
  settleHang: (reply: Exclude<CardCliReply, { kind: "hang" }>) => void;
  /** 复原 lark-api 的 exec / 平台 / 退避 / 二进制缓存（每个用例的 afterEach 里调） */
  restore: () => void;
}

/**
 * `auth status` 的真实形状（取自 tests/feishu-bridge-lark-api.test.ts 的真机样本）：**顶层对象**、没有 `{ ok, data }` 包装——
 * `parseLarkAuthStatus` 直接读顶层的 `appId` / `identities`。bot 可用 = `identities.bot.available === true`。
 */
export const AUTH_STATUS_BOT_READY: Record<string, unknown> = {
  appId: "cli_self",
  brand: "feishu",
  defaultAs: "auto",
  identity: "bot",
  identities: { bot: { status: "ready", available: true, message: "Bot identity: ready" } },
};

/** 本机凭据失效 / 没授权：bot 身份不可用（`mapExternalError` 据此把任意 LarkApiError 判成 `lark_not_authed`） */
export const AUTH_STATUS_BOT_UNAVAILABLE: Record<string, unknown> = {
  appId: "cli_self",
  brand: "feishu",
  defaultAs: "auto",
  identity: "bot",
  identities: { bot: { status: "missing", available: false } },
};

const STANDARD_OK: Record<CardCliStage, Record<string, unknown>> = {
  create: { card_id: "card_fake_1" },
  send: { chat_id: "oc_exist", message_id: "om_fake_1" },
  auth_status: AUTH_STATUS_BOT_READY,
};

/** execFile 被杀（超时）的真实形状：`killed: true`、`code: null`、没有可解析的输出 */
const killedError = (): Error =>
  Object.assign(new Error("Command failed: lark-cli (killed)"), { killed: true, code: null, signal: "SIGTERM", stdout: "", stderr: "" });

/** execFile 非 0 退出的真实形状：message 以 `Command failed:` 开头，结构化错误在 stdout 里 */
const rejectError = (error: Record<string, unknown>): Error =>
  Object.assign(new Error("Command failed: lark-cli"), { code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: "" });

const SPAWN_ERRNO: Record<SpawnErrorCode, number> = { ENOENT: -2, EACCES: -13 };

/** execFile 起不来子进程的真实形状（Node 22 实测）：`spawn <bin> ENOENT`、`code` 是字符串、`errno` 负数、stdout / stderr 空串、没有 `killed` */
const spawnError = (inv: CardCliInvocation, code: SpawnErrorCode): Error =>
  Object.assign(new Error(`spawn ${inv.bin} ${code}`), {
    errno: SPAWN_ERRNO[code],
    code,
    syscall: `spawn ${inv.bin}`,
    path: inv.bin,
    spawnargs: inv.args,
    cmd: `${inv.bin} ${inv.args.join(" ")}`,
    stdout: "",
    stderr: "",
  });

const stageOf = (args: string[], authScripted: boolean): CardCliStage => {
  if (args[0] === "api" && args[1] === "POST" && args[2] === "/open-apis/cardkit/v1/cards") return "create";
  if (args[0] === "im" && args[1] === "+messages-send") return "send";
  if (authScripted && args[0] === "auth" && args[1] === "status") return "auth_status";
  throw new Error(`[fake-lark-card-cli] 没编排的命令：${args.slice(0, 3).join(" ")}`);
};

/**
 * 装上假 lark-cli。`script` 按阶段给出每次调用的剧本（先进先出），用完了就一律成功（`auth status` 默认 = bot 可用）。
 * 必须 `await`：装之前先预热一次二进制解析（里面有一次真 fs.access，用了假定时器的用例等不到它）。
 */
export const installFakeCardCli = async (
  script: { create?: CardCliReply[]; send?: CardCliReply[]; auth_status?: CardCliReply[] } = {},
): Promise<FakeCardCli> => {
  await resolveLarkCliBin();
  // 用例里若有重试路径，退避也别真睡（假定时器下 setTimeout 不会触发，睡了就是死等）
  __setLarkRetryBaseForTest(0);
  const authScripted = script.auth_status !== undefined;
  const queues: Record<CardCliStage, CardCliReply[]> = {
    create: [...(script.create ?? [])],
    send: [...(script.send ?? [])],
    auth_status: [...(script.auth_status ?? [])],
  };
  const calls: CardCliStage[] = [];
  const invocations: CardCliInvocation[] = [];
  let hanging: {
    inv: CardCliInvocation;
    resolve: (v: { stdout: string; stderr: string }) => void;
    reject: (e: unknown) => void;
  } | null = null;

  const play = (inv: CardCliInvocation, reply: Exclude<CardCliReply, { kind: "hang" }>): { stdout: string; stderr: string } => {
    switch (reply.kind) {
      case "ok": {
        const payload = reply.data ?? STANDARD_OK[inv.stage];
        // `auth status` 的回包是顶层对象；其余两条是 `{ ok, data }` 包装（见 AUTH_STATUS_BOT_READY 的说明）
        const body = inv.stage === "auth_status" ? payload : { ok: true, data: payload };
        return { stdout: JSON.stringify(body), stderr: "" };
      }
      case "reject":
        throw rejectError(reply.error);
      case "killed":
        throw killedError();
      case "spawn_error":
        throw spawnError(inv, reply.code);
    }
  };

  __setLarkExecForTest(async (bin, args) => {
    const stage = stageOf(args, authScripted);
    const inv: CardCliInvocation = { stage, bin, args: [...args] };
    calls.push(stage);
    invocations.push(inv);
    const reply = queues[stage].shift() ?? ({ kind: "ok" } as const);
    if (reply.kind === "hang") {
      return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        hanging = { inv, resolve, reject };
      });
    }
    return play(inv, reply);
  });

  return {
    calls,
    invocations,
    settleHang: (reply) => {
      if (!hanging) throw new Error("[fake-lark-card-cli] 当前没有挂着的调用");
      const h = hanging;
      hanging = null;
      try {
        // 挂住的是哪个阶段，成功回包就用哪个阶段的标准回包
        h.resolve(play(h.inv, reply));
      } catch (e) {
        h.reject(e);
      }
    },
    restore: () => {
      // 用例中途失败时若还有挂着的调用，lark-api 的单飞队列会被它卡死、牵连后面的用例一起超时——先让它以超时结束
      if (hanging) {
        const h = hanging;
        hanging = null;
        h.reject(killedError());
      }
      __setLarkExecForTest(null);
      __setLarkPlatformForTest(null);
      __setLarkRetryBaseForTest(null);
      __resetLarkBinCacheForTest();
    },
  };
};
