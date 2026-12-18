/**
 * 提测完成后在需求群 @ 测试人员（工作项评论 @ 不推通知的补位）。
 *
 * 由 ship 的 `notify_group_testers` 工具在交卷前调用（与飞书项目评论同一拍）。
 * 只往**已绑定**的需求群发、不建群。
 * 发到需求群走 {@link shareToRequirementGroup}（卡片 `<at email>`）；
 * 换人（user_key → 邮箱）仍在本模块，没邮箱的不 @。
 * 没群一律静默（不是每个任务都用群）；其余没送达的——bot 不在群 / 测试人员换不出邮箱 / 发送失败 / 超时——
 * 给属主留一条 info（可操作的话，见 {@link testerNotifyIssueText}）：这些 outcome 原来只回给 agent，
 * 写不写进 artifact 全看模型，app 内零痕迹，属主会以为测试已被 @（B4-4 / Q12b-04）。
 * 一律不抛、不写 error 事件、不弹引导；info 写失败只吞掉（不影响提测流程）。
 *
 * 依赖方向同 group-broadcast：本模块被 task-runner 静态引用，feishu-group /
 * meegle-cli / 注册表一律运行时动态 import。
 */

import { isLightweightDailyTask } from "@/lib/lightweight-task";
import type { ShareToGroupInput } from "@/lib/server/feishu-group";
import type { ActionRecord, Task } from "@/lib/types";

import { LruTtlMap } from "../lru-ttl-map";
import { buildActionMrLinks, buildAllActionMrLinks } from "./group-broadcast";

const LOG = "[feishu-bridge/group-tester-notify]";

/** 整次通知超时：放弃即可，不影响 ship 已完成 */
export const TESTER_NOTIFY_TIMEOUT_MS = 30_000;

export type TesterNotifyOutcome =
  | "sent"
  | "skipped_not_ship"
  | "skipped_lightweight"
  | "skipped_no_testers"
  | "skipped_conflicts"
  | "skipped_no_mrs"
  | "skipped_no_group"
  | "skipped_no_open_ids"
  | "skipped_duplicate"
  | "skipped_bot_not_in_group"
  | "failed";

/** 提测 @ 目标：只走卡片 `<at email>`，有邮箱才发。openId / unionId 字段是历史预留，当前发送链路不用，只参与去重合并。 */
export interface TesterAtTarget {
  name: string;
  email?: string;
  openId?: string;
  unionId?: string;
}

export interface TesterRegistryMember {
  openId: string;
  name?: string;
}

export interface TesterRoleMember {
  userKey?: string;
  email?: string;
  name?: string;
  /** 工作项角色里一般没有，有就顺手用（user search 的 out_id 是主要来源） */
  unionId?: string;
}

/** 注册表按规范化邮箱索引（与 group-members.json 同口径） */
const asEmail = (raw: unknown): string => {
  if (typeof raw !== "string") return "";
  const v = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : "";
};

const uniqueKeys = (raw: string[] | undefined): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw ?? []) {
    const k = item.trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
};

/**
 * user_key → at 目标（只认邮箱）。
 * 角色邮箱优先、缺了用 user search 补；open_id / union_id 只做同一人合并去重用，不进发送。
 * user_key / lark_user_id 不许进 at（官方封死 cross tenant）。
 * 换不出邮箱的进 missedNames（展示名或 key），不挡能 @ 到的人。
 */
export const pickTesterAtTargets = (
  testerKeys: string[] | undefined,
  roleMembers: TesterRoleMember[],
  searchByKey: Record<string, { email: string; name?: string; unionId?: string }>,
  registry: Record<string, TesterRegistryMember>,
): { at: TesterAtTarget[]; missedNames: string[] } => {
  const byKey = new Map<string, TesterRoleMember>();
  for (const m of roleMembers) {
    const k = m.userKey?.trim();
    if (k) byKey.set(k, m);
  }
  const at: TesterAtTarget[] = [];
  const byIdentity = new Map<string, TesterAtTarget>();
  const missedNames: string[] = [];
  // 同一个人多 key 命中时合并：邮箱 / open_id / union_id 任一相同即同一人，
  // 先到的占位、后到的只补它缺的字段（open_id 去重、union 合并都在这里收敛）。
  // 注意：别名邮箱只 @ 首个——命中时不改已有邮箱（同 open_id 多邮箱只认第一个），
  // 这是故意的（少 @ 不错 @），不是 bug。
  const push = (target: TesterAtTarget): void => {
    const keys = [
      target.email?.trim().toLowerCase(),
      target.openId?.trim(),
      target.unionId?.trim(),
    ].filter((k): k is string => !!k);
    if (keys.length === 0) return;
    const hit = keys
      .map((k) => byIdentity.get(k))
      .find((t): t is TesterAtTarget => !!t);
    if (hit) {
      if (!hit.openId && target.openId) hit.openId = target.openId;
      if (!hit.unionId && target.unionId) hit.unionId = target.unionId;
      if ((!hit.name || hit.name === "测试") && target.name) hit.name = target.name;
      return;
    }
    const entry = { ...target, name: target.name.trim() || "测试" };
    for (const k of keys) byIdentity.set(k, entry);
    at.push(entry);
  };
  for (const key of uniqueKeys(testerKeys)) {
    const role = byKey.get(key);
    const searched = searchByKey[key];
    const email = asEmail(role?.email) || asEmail(searched?.email);
    const name =
      role?.name?.trim() ||
      searched?.name?.trim() ||
      (email ? registry[email]?.name?.trim() : "") ||
      "";
    const openId = email ? registry[email]?.openId?.trim() : "";
    // union 只留作同一人合并去重用，不进发送（只走卡片 `<at email>`）。
    const unionId = role?.unionId?.trim() || searched?.unionId?.trim() || "";
    // 只认邮箱：没邮箱的直接进 missed，别进 `at`——`at` 即“能发的”，发送侧不再二次过滤。
    if (!email) {
      missedNames.push(name || key);
      continue;
    }
    push({
      name,
      ...(email ? { email } : {}),
      ...(openId ? { openId } : {}),
      ...(unionId ? { unionId } : {}),
    });
  }
  return { at, missedNames };
};

/** 提测通知正文。`@ + 请验收`开头，MR 列表全列正文（方便复制粘贴），按钮再挂一遍（方便点开）。飞书会把 `<at email>` 渲染成 `@名字`，后面不要再拼名字，否则 `@肖康 肖康` 重复。 */
export const buildTesterNotifyContent = (
  mrs: Array<{ label: string; url: string }>,
  cardAts: Array<{ email: string; name: string }> = [],
): string => {
  const mrLines = mrs.map((m) => `- ${m.label} ${m.url}`).join("\n");
  const atLine = cardAts
    .map((a) => `<at email=${a.email}></at>`)
    .join(" ")
    .trim();
  const head = atLine ? `${atLine} 已提测，请验收：` : `已提测，请验收：`;
  return `${head}\n${mrLines}`.trim();
};

export const actionHasShipConflicts = (action: ActionRecord): boolean =>
  (action.sideEffects?.mrs ?? []).some((m) => m.hasConflicts === true);

// ----------------- 防重（同一 action 交卷只 @ 一次） -----------------

const DEDUP_KEY = "__flowshipGroupTesterNotifyDedupV2__";
const DEDUP_MAX_ENTRIES = 1_000;
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;

type DedupState = { claimed: LruTtlMap<string, true> };

const getDedup = (): DedupState => {
  const g = globalThis as unknown as Record<string, DedupState | undefined>;
  if (!g[DEDUP_KEY]) {
    g[DEDUP_KEY] = {
      claimed: new LruTtlMap<string, true>({
        maxEntries: DEDUP_MAX_ENTRIES,
        ttlMs: DEDUP_TTL_MS,
      }),
    };
  }
  return g[DEDUP_KEY]!;
};

const claimNotify = (taskId: string, actionId: string): boolean => {
  const key = `${taskId}:${actionId}`;
  const state = getDedup();
  if (state.claimed.has(key)) return false;
  state.claimed.set(key, true);
  return true;
};

/**
 * 发送明确失败时退坑，让人工可重调一次。
 * 与播报的区别：播报任何失败都退（重播一张产物卡可接受）；提测@成功占位不放
 *（防重复交卷刷出两张@卡），超时占位不放（在途请求可能仍会落卡，放了必双@），
 * 只在发送明确抛错时退——漏@（测试收不到通知）比极小概率双@恶劣得多。
 *
 * 已知取舍（r30 P2-5 / r37 披露，**没有**做 sent / unconfirmed 状态）：外层**没超时**时的发送错误一律退坑，其中包含「结果不明」的那类——
 * lark-cli 子进程超时 / 回执缺 message_id，而飞书其实已经把卡片落了群。这时退坑 = 允许 agent 再调一次 = 可能双 @。
 * 要彻底堵它得给「结果不明」的错（`maybeDelivered` 为 true）留 unconfirmed 占位（不退坑、也不报 sent）；
 * 现在只做到：外层**已超时**之后才抛的错按 `maybeDelivered` 判（{@link mayHaveBeenDelivered}：结果不明的不退、确定没发出的退），
 * 属主那条 info（testerNotifyIssueText 的 send_failed）和 prompts 里的 `failed` 口径都先说「可能已发出，先去群里看」。
 * shareToRequirementGroup 里卡片发出之后的步骤不会抛（sendShareDoc 吞错、其余是纯拼装），所以「卡片已落群之后才抛错」目前只可能来自 sendCard 本身——
 * 它按「错误出自哪一步」标 `maybeDelivered`，发卡片之前就失败的（meegle / 读群信息 / 没绑群…）一律标「确定没发出」。
 * 粒度再细到 sendCard 内部（第 40 轮评审 P3-2）：默认实现是「建卡实体 → 发消息」两步，建卡那一步的失败（lark-cli 超时 / 被拒 / win32 命令行预检 ARGV_TOO_LONG / 缺 card_id）
 * 也标「确定没发出」（建卡只产出 card_id、不往群里落消息），发消息那一步的失败才算结果不明；飞书对请求体的明确拒收码（230025 消息体超长）同样标 false。
 * 「bot 没登录」同理要看证据来源（第 41 轮评审 (c)）：错误本身明说认证失败才标 false；发消息那一步超时 / 回执丢了、之后才被 mapExternalError 事后查出本机凭据失效的，
 * 码虽是 `lark_not_authed`，仍标 `maybeDelivered=true`——否则外层超时之后重调会被放行，在途那条若其实已落群就双 @。
 */
const releaseNotify = (taskId: string, actionId: string): void => {
  getDedup().claimed.delete(`${taskId}:${actionId}`);
};

/**
 * 外层超时的共享状态：`runNotify` 超时后还在后台继续跑（withTimeout 只是不再等它），之后它抛的错不能再当成「调用方正在等的最终结果」去退坑——
 * 外层 30 秒、lark-cli 单次也 30 秒，外层先到，lark 随后才抛：此时在途请求可能已经落卡，退坑 = 放行 agent 重调 = 双 @
 * （第 38 轮评审 P3-2：此前这里无条件退，与上面「超时占位不放」自相矛盾，测试也只测了发送失败）。
 */
interface NotifyRunState {
  timedOut: boolean;
}

/**
 * 错误**本身的码**就说明卡片没落群（`FeishuGroupError.code` 里除了 `lark_error` 之外的全部）：要么出在发卡片之前（没绑群 / 工作项读不到 / meegle 没装或没登录 /
 * 群已解散或失效 / 属主不在群 / 入参不合法），要么是飞书对发卡片的明确拒收（机器人不在群 / 权限不足 / 机器人没登录）。
 * 只有 `lark_error` 可能是「lark-cli 超时 / 回执丢了」这种**结果不明**的错，不在表里；不是 `FeishuGroupError`（普通 Error）的同样按结果不明处理。
 *
 * 这张表只是**兜底**：真正的判断看错误自带的 `maybeDelivered`（`shareToRequirementGroup` 按「错误出自哪一步」标的，见 {@link mayHaveBeenDelivered}），
 * 只有错误没带它（注入了别的 `shareToGroup` / 抛的不是 FeishuGroupError）才退回按码判。
 * 注意这张表对「建卡阶段失败 / 230025」无能为力——它们映射后都是 `lark_error`，只靠 `maybeDelivered` 判；没带标记的 `lark_error` 仍按结果不明（保守，第 40 轮评审 P3-2）。
 * 提测路径（`allowCreate:false`、不传 `verifyOwnerMembership`）实际不会抛 `group_unreachable` / `owner_not_in_group`，留着是为了换实现时也安全。
 *
 * ⚠️ 表里的 `lark_not_authed` 只是按**码**兜底、不区分证据来源（错误本身明说没登录 / 只是事后查 auth status 查出来的，见 feishu-group 的 `probeOnlyNotAuthedErrors`）：
 * `shareToRequirementGroup` 抛的错总带 `maybeDelivered`（已按证据来源区分、事后查出来的标 true），不走这张表；只有注入的别的 `shareToGroup` 直接抛没带标记的
 * `lark_not_authed` 才会落到这一行——第 41 轮评审 (c) 披露的残余口径差，生产路径不受影响，所以没动它。
 */
const DEFINITELY_NOT_SENT_CODES: ReadonlySet<string> = new Set([
  "bot_not_in_group",
  "lark_permission",
  "lark_not_authed",
  "no_group",
  "no_story",
  "meegle_not_installed",
  "meegle_not_authed",
  "meegle_error",
  "group_unreachable",
  "owner_not_in_group",
  "invalid_input",
]);

/**
 * 这个错误之后卡片有没有可能已经落群（外层超时之后才抛的错据此决定能不能退防重占位）。
 * ① 错误自带 `maybeDelivered`（`shareToRequirementGroup` 按错误出自哪一步标的：发卡片之前 / 默认 sendCard 的建卡那一步 / 被明确拒收（bot 不在群·权限不足·错误本身明说没登录的 bot 未登录·230025 消息体超长）= false，
 *    发消息那一步之后的其它错 = true；含「只是事后才查出本机凭据失效」的 `lark_not_authed`）→ 直接用，
 *    这样 `meegle_*`、`lark_permission` 这类「其实一条都没发」的错不会被码表漏掉，`lark_error` 出在发卡片之前（读群信息失败）也不会被一刀切成「结果不明」；
 * ② 没带 → 退回 {@link DEFINITELY_NOT_SENT_CODES}（不在表里 = 可能已发出，保守：宁可挡住一次重调，也不双 @）。
 */
const mayHaveBeenDelivered = (err: unknown): boolean => {
  const flag = err && typeof err === "object" ? (err as { maybeDelivered?: unknown }).maybeDelivered : undefined;
  if (typeof flag === "boolean") return flag;
  const code = groupErrorCode(err);
  return !(code !== undefined && DEFINITELY_NOT_SENT_CODES.has(code));
};

export const __resetTesterNotifyDedupForTest = (): void => {
  getDedup().claimed.clear();
};

// ----------------- 可注入依赖 -----------------

export interface GroupTesterNotifyDeps {
  getBoundGroupChatId: (
    task: Pick<Task, "feishuStoryUrl">,
  ) => Promise<string | null>;
  decodeStory: (
    url: string,
  ) => Promise<{ workItemId: string; simpleName?: string } | null>;
  fetchRoleMembers: (
    workItemId: string,
    projectKey?: string,
  ) => Promise<TesterRoleMember[]>;
  searchUsers: (userKeys: string[]) => Promise<unknown>;
  parseSearchMap: (
    resp: unknown,
  ) =>
    | Record<string, { email: string; name?: string; unionId?: string }>
    | Promise<Record<string, { email: string; name?: string; unionId?: string }>>;
  readRegistry: () => Promise<Record<string, TesterRegistryMember>>;
  /** 发到需求群的统一入口；本模块固定 `kind: "message"` 卡片 + `allowCreate: false` */
  shareToGroup: (
    task: Task,
    input: ShareToGroupInput,
    opts: { allowCreate: false },
  ) => Promise<unknown>;
  warn: (msg: string) => void;
}

const defaultDeps = (): GroupTesterNotifyDeps => ({
  getBoundGroupChatId: async (task) =>
    (await import("@/lib/server/feishu-group")).getBoundGroupChatId(task),
  decodeStory: async (url) =>
    (await import("@/lib/server/meegle-cli")).decodeWorkitemUrl(url),
  fetchRoleMembers: async (workItemId, projectKey) =>
    (await import("@/lib/server/meegle-cli")).fetchWorkitemRoleMembers(
      workItemId,
      projectKey,
    ),
  searchUsers: async (userKeys) =>
    (await import("@/lib/server/meegle-cli")).searchUsersByKeys(userKeys),
  parseSearchMap: async (resp) =>
    (await import("@/lib/server/meegle-cli")).parseUserSearchEmailMap(resp),
  readRegistry: async () => {
    const { readGroupMemberRegistry } = await import(
      "@/lib/server/feishu-group-registry"
    );
    const reg = await readGroupMemberRegistry();
    const out: Record<string, TesterRegistryMember> = {};
    for (const [email, entry] of Object.entries(reg.members)) {
      const openId = entry.openId?.trim();
      if (!openId) continue;
      out[email] = {
        openId,
        ...(entry.name?.trim() ? { name: entry.name.trim() } : {}),
      };
    }
    return out;
  },
  shareToGroup: async (task, input, opts) =>
    (await import("@/lib/server/feishu-group")).shareToRequirementGroup(
      task,
      input,
      opts,
    ),
  warn: (msg) => console.warn(`${LOG} ${msg}`),
});

let deps: GroupTesterNotifyDeps = defaultDeps();

export const __setGroupTesterNotifyDepsForTest = (
  partial: Partial<GroupTesterNotifyDeps> | null,
): void => {
  deps = partial ? { ...defaultDeps(), ...partial } : defaultDeps();
};

export interface TesterNotifyOpts {
  emitInfo?: (text: string) => Promise<void> | void;
}

/** info 里「原因」部分的最大长度（FeishuGroupError / LarkApiError 的 message 都是整理过的，仍封个顶） */
const ISSUE_REASON_MAX = 200;

/** 没送达的几种情形——各自要告诉属主「发生了什么」和「接下来手动做什么」 */
export type TesterNotifyIssue =
  | { kind: "bot_not_in_group"; botLabel?: string }
  | { kind: "no_identity"; names: string[] }
  | { kind: "group_unreachable" }
  | { kind: "owner_not_in_group" }
  | { kind: "send_failed"; reason: string }
  | { kind: "timeout" }
  | { kind: "prepare_failed"; reason: string };

const clipReason = (raw: string): string => {
  const one = raw.replace(/\s+/g, " ").trim();
  return one.length > ISSUE_REASON_MAX ? `${one.slice(0, ISSUE_REASON_MAX - 1)}…` : one;
};

/**
 * 没送达时写给属主的那句 info（纯函数、单测按字面断言）。
 *
 * 每句都是「没发出去 + 为什么 + 现在该手动做什么」：提测通知是 ship 的最后一拍，之后没有人会再提醒测试，
 * 属主得知道要自己去 @。没有「重发」说法——重发只在 ship 进行中由 agent 重调，这里拿不到。
 * 例外是**结果不明**的两句（send_failed / timeout）：先说「卡片可能其实已经发出」、让属主先去群里看一眼，再说没有就手动 @。
 */
export const testerNotifyIssueText = (issue: TesterNotifyIssue): string => {
  switch (issue.kind) {
    case "bot_not_in_group": {
      const who = issue.botLabel ? `机器人「${issue.botLabel}」` : "机器人";
      return `提测通知没发出去：${who}不在需求群里（可能被移出了群）。请把它加回群，并手动 @ 测试人员`;
    }
    case "no_identity": {
      const who = issue.names.length > 0 ? issue.names.join("、") : "测试人员";
      return `提测通知没发出去：没能换出 ${who} 的飞书邮箱（工作项角色里没有、user search 也没查到），无法 @。请手动 @ 他们`;
    }
    case "group_unreachable":
      return "提测通知没发出去：需求群已解散或失效。请在「需求群」弹窗换绑 / 重建一个群，并手动 @ 测试人员";
    case "owner_not_in_group":
      return "提测通知没发出去：你已不在需求群里。请先回到群里（或在「需求群」弹窗换绑），并手动 @ 测试人员";
    case "send_failed":
      // 「抛错」不等于「没发出去」：飞书已经收下、回执在路上丢了 / 超时时，卡片也可能已经落群（见 releaseNotify 的取舍）
      return `提测通知发送失败（${clipReason(issue.reason)}）。发送超时 / 没收到回执时，卡片可能其实已经发出，请先到需求群看一眼；没有的话请手动 @ 测试人员，或稍后重新提测`;
    case "timeout":
      return "提测通知超时，没能确认是否发出（可能已经发出，请到需求群看一眼）。没有的话请手动 @ 测试人员";
    case "prepare_failed":
      return `提测通知没能发出去（${clipReason(issue.reason)}）。请手动 @ 测试人员`;
  }
};

/** 给属主留一条没送达的 info；永不抛（事件流写失败不能影响提测流程） */
const emitIssue = async (
  opts: TesterNotifyOpts,
  issue: TesterNotifyIssue,
): Promise<void> => {
  try {
    await opts.emitInfo?.(testerNotifyIssueText(issue));
  } catch {
    /* 事件流写失败不影响提测流程 */
  }
};

const errText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** 不静态 import FeishuGroupError：本模块被 task-runner 引用，要避开 meegle 整包 */
const groupErrorCode = (err: unknown): string | undefined => {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as { name?: string; code?: unknown };
  if (rec.name === "FeishuGroupError" && typeof rec.code === "string") {
    return rec.code;
  }
  return undefined;
};

/** FeishuGroupError.botLabel（bot_not_in_group 时带本机 bot 展示名）；同样不静态 import 那个类 */
const groupErrorBotLabel = (err: unknown): string | undefined => {
  if (!err || typeof err !== "object") return undefined;
  const label = (err as { botLabel?: unknown }).botLabel;
  return typeof label === "string" && label.trim() ? label.trim() : undefined;
};

const withTimeout = async <T>(
  p: Promise<T>,
  ms: number,
  onTimeout: () => T,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * ship 进行中尝试在需求群 @ 测试。绝不抛。
 */
export const notifyShipTestersInGroup = async (
  task: Task,
  action: ActionRecord,
  opts: TesterNotifyOpts = {},
): Promise<TesterNotifyOutcome> => {
  const run: NotifyRunState = { timedOut: false };
  let outcome: TesterNotifyOutcome;
  try {
    outcome = await withTimeout<TesterNotifyOutcome>(
      runNotify(task, action, opts, run),
      TESTER_NOTIFY_TIMEOUT_MS,
      () => {
        run.timedOut = true;
        deps.warn(
          `超时 task=${task.id} action=${action.id}、放弃（不影响提测完成）`,
        );
        return "failed";
      },
    );
  } catch (err) {
    deps.warn(`未捕获异常 task=${task.id} action=${action.id}：${errText(err)}`);
    await emitIssue(opts, { kind: "prepare_failed", reason: errText(err) });
    return "failed";
  }
  // 超时：runNotify 还在后台跑、可能随后真的发出去（那时它自己会再写「已在需求群 @」）——所以这里说「没能确认」而不是「失败」
  if (run.timedOut) await emitIssue(opts, { kind: "timeout" });
  return outcome;
};

const runNotify = async (
  task: Task,
  action: ActionRecord,
  opts: TesterNotifyOpts,
  run: NotifyRunState,
): Promise<TesterNotifyOutcome> => {
  if (action.type !== "ship") return "skipped_not_ship";
  if (isLightweightDailyTask(task)) return "skipped_lightweight";

  const testerKeys = uniqueKeys(task.feishuTesterUserKeys);
  if (testerKeys.length === 0) return "skipped_no_testers";
  if (actionHasShipConflicts(action)) return "skipped_conflicts";

  const mrs = buildActionMrLinks(action);
  if (mrs.length === 0) return "skipped_no_mrs";
  // 正文用不封顶的全量（超 10 条的溢到正文、保证不丢），按钮用封顶版
  const allMrs = buildAllActionMrLinks(action);

  try {
    const chatId = await deps.getBoundGroupChatId(task);
    if (!chatId) return "skipped_no_group";

    const url = task.feishuStoryUrl?.trim() ?? "";
    let roleMembers: TesterRoleMember[] = [];
    if (url) {
      try {
        const decoded = await deps.decodeStory(url);
        if (decoded?.workItemId) {
          roleMembers = await deps.fetchRoleMembers(
            decoded.workItemId,
            decoded.simpleName,
          );
        }
      } catch (err) {
        deps.warn(`读工作项角色失败（继续用 user search）：${errText(err)}`);
      }
    }

    const registry = await deps.readRegistry();
    let searchByKey: Record<string, { email: string; name?: string; unionId?: string }> = {};
    // 只补缺邮箱的 key：全员都有邮箱，只走卡片 `<at email>`，不走 post 降级。
    const missingIdentity = testerKeys.filter((k) => {
      const role = roleMembers.find((m) => m.userKey?.trim() === k);
      return !asEmail(role?.email);
    });
    if (missingIdentity.length > 0) {
      try {
        const raw = await deps.searchUsers(missingIdentity);
        searchByKey = await deps.parseSearchMap(raw);
      } catch (err) {
        deps.warn(`user search 失败（能换出来的仍会 @）：${errText(err)}`);
      }
    }

    const { at, missedNames } = pickTesterAtTargets(
      testerKeys,
      roleMembers,
      searchByKey,
      registry,
    );
    // 只走卡片：有邮箱才 @（`<at email>` 已证可渲染+推送），没邮箱的进 missed、不再有别的降级发法。
    const cardTargets = at.filter((t) => t.email);
    if (cardTargets.length === 0) {
      // 谁没换出来要点名：pickTesterAtTargets 里没邮箱的一律进 missedNames（展示名或 key），`at` 里全是有邮箱的
      await emitIssue(opts, { kind: "no_identity", names: [...new Set(missedNames)] });
      return "skipped_no_open_ids";
    }
    if (!claimNotify(task.id, action.id)) return "skipped_duplicate";

    try {
      await deps.shareToGroup(
        task,
        {
          kind: "message",
          title: "提测通知",
          content: buildTesterNotifyContent(
            allMrs,
            cardTargets.map((t) => ({ email: t.email!, name: t.name })),
          ),
          links: mrs,
        },
        { allowCreate: false },
      );
    } catch (err) {
      const code = groupErrorCode(err);
      // 退坑只在「确认没落卡」时（见 releaseNotify 注释）：外层还没超时 = 调用方在等、这就是最终结果；
      // 外层已超时（run.timedOut）+ 结果不明的错（典型：lark 单次超时比外层晚一拍抛）→ 在途请求可能已落卡，不退坑；
      // 外层已超时但这个错确定没发出去（出在发卡片之前 / 默认 sendCard 的建卡那一步 / 被明确拒收，见 mayHaveBeenDelivered）→ 照常退坑、允许重调（第 38 / 39 / 40 轮评审 P3-2）。
      if (!run.timedOut || !mayHaveBeenDelivered(err)) {
        releaseNotify(task.id, action.id);
      }
      if (code === "bot_not_in_group") {
        deps.warn(
          `bot 不在群，已给属主留 info task=${task.id} action=${action.id}`,
        );
        await emitIssue(opts, {
          kind: "bot_not_in_group",
          botLabel: groupErrorBotLabel(err),
        });
        return "skipped_bot_not_in_group";
      }
      if (code === "no_group" || code === "no_story") {
        return "skipped_no_group";
      }
      deps.warn(`发送失败 task=${task.id}：${errText(err)}`);
      if (code === "group_unreachable") {
        await emitIssue(opts, { kind: "group_unreachable" });
      } else if (code === "owner_not_in_group") {
        await emitIssue(opts, { kind: "owner_not_in_group" });
      } else {
        await emitIssue(opts, { kind: "send_failed", reason: errText(err) });
      }
      return "failed";
    }

    // 回执只报实际发出去的人：没邮箱的没发，不能拿 `at` 充数（否则谎报）。
    const named = cardTargets.map((t) => t.name).join("、");
    const missed =
      missedNames.length > 0
        ? `（${missedNames.join("、")} 未换出 IM 身份，未 @）`
        : "";
    const viaNote = "（卡片 @）";
    try {
      await opts.emitInfo?.(`已在需求群 @ ${named}${missed}${viaNote}`);
    } catch {
      /* 事件流写失败不影响已经发出去的 @ */
    }
    return "sent";
  } catch (err) {
    deps.warn(`准备失败 task=${task.id}：${errText(err)}`);
    await emitIssue(opts, { kind: "prepare_failed", reason: errText(err) });
    return "failed";
  }
};
