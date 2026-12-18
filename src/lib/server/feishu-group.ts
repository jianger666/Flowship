/**
 * 需求群协作：幂等取/建群 + 发到需求群
 *
 * 「发到这个任务的需求群」只走 {@link shareToRequirementGroup}：卡片分享 / 产物 md /
 * 提测 IM @ 都是它的不同 `kind` / 调用入口（没有别的发送格式），不要再平行开一条发送链。群里回话（答疑回执、
 * 路由提示）手里已经有 chatId，仍走 lark-api 原语，不绕需求群解析。
 *
 * 权限边界（已实测、不可事后补救）：
 * - bot 建群 ✓、建群时带人（≤50）✓、bot 发消息 ✓
 * - 事后拉人 / 拉 bot ✗、用户身份发消息 ✗
 *
 * 关联模型（任务本地关联，项目群只读不写）：本任务自带的群关联（`task.feishuGroupChatId`）
 * 优先；没有才回落读工作项 `group_type` 的项目群。自动创建 / 手动绑定的群都只记本任务本地，
 * 工作项的绑定永远不写——别加回来，加回来就是在改全组共享的东西。
 *
 * 接入形态：建群时按「需求群成员自动注册表」（`feishu-group-registry`、团队库共享
 * 单文件）把工作项角色成员和他们各自的 bot 一次带齐——每台 Flowship 自动把自己的
 * email → open_id / bot app_id 写进注册表，建群方按 meegle 给的角色成员 email 反查。
 * 免审 scope 下这是唯一可行的桥：meegle 给的 user_key / lark_user_id / union_id
 * 都换不出我们自建 app 可用的 open_id（实测表见 docs/feishu-group-collab.md）。
 * 注册表读不到 / 没命中的人照旧跳过（退回「只拉发起人本人」的老行为）——他们首次
 * 分享时本机 bot 不在群，走 `bot_not_in_group` 引导弹窗（带准确 bot 名 + 复制），
 * 加完重试即可，一个群只需一次。
 *
 * 「bot 在不在群」采用**事后判定**：直接发、发送失败按飞书错误码（230002 一族）
 * 映射成 bot_not_in_group。事前查群成员列表在免审权限下不可行——
 * `GET /im/v1/chats/:id/members` 不收 member_id_type=app_id（field validation failed）、
 * 且接口本身缺 im:chat.members:read scope（实测 99991672），第二次分享必挂。
 *
 * 「**本人**在不在群」反过来必须**事前**判（`inspectBoundGroup`、显式分享才跑）：
 * 用户退群 / 被踢 / 群解散换群之后，工作项上的 bind 还指着老群、bot 也还在里面，
 * 于是卡片发得出去、前端提示「分享成功」、而用户什么都看不到（真实 P0）。
 * 事后判定在这里失效——发送成功恰恰是症状。判据是「问自己在不在」
 *（`is_in_chat`、user 身份），成员列表那条路同样被 scope 挡着。
 * **查不出来时不猜**：标 membershipUnknown、照常发，绝不因为查不了就挡住正常分享。
 *
 * 飞书 API 通道复用 feishu-bridge/lark-api（token / 队列 / 建卡）；
 * 工作项读写复用 meegle-cli（group_type 读写协议不对称：读 value / 写 type）。
 */

import { extractFeishuStoryId } from "@/lib/branch-template";
import type { Task } from "@/lib/types";
import {
  createImChat,
  fetchChatInfo,
  getBotAppInfo,
  getBotDisplayName,
  getLarkLocalIdentity,
  isCardCreateStageError,
  probeLarkAuthStatus,
  probeSelfInChat,
  sendFileMessageToChat,
  sendInteractiveCardToChat,
} from "@/lib/server/feishu-bridge/lark-api";
import { CARD_BASE_CONFIG } from "@/lib/server/feishu-bridge/card-config";
import {
  describeLarkError,
  LarkApiError,
} from "@/lib/server/feishu-bridge/types";
import {
  isBotNotInGroupSendError,
  isChatGoneError,
} from "@/lib/server/feishu-bridge/lark-errors";
import {
  decodeWorkitemUrl,
  fetchMyIdentity,
  fetchWorkitemGroupType,
  fetchWorkitemName,
  fetchWorkitemRoleMembers,
  MeegleError,
  parseUserSearchEmailMap,
  searchUsersByKeys,
  type WorkitemGroupType,
} from "@/lib/server/meegle-cli";
import {
  emptyGroupMemberRegistry,
  pickGroupCreationTargets,
  readGroupMemberRegistry,
  scheduleSelfRegistration,
  type GroupCreationTargets,
  type GroupMemberRegistry,
} from "@/lib/server/feishu-group-registry";

// ----------------- 公开类型 -----------------

/** 分享内容类型（卡片 header 徽标色） */
export type ShareKind = "artifact" | "message" | "question";

export interface ShareLink {
  label: string;
  url: string;
}

/** 通用 @ 没 @ 出去的原因：查无此人 / 重名 / 当前卡片形态不支持 @ */
export type AtUnresolvedReason = "not_found" | "ambiguous" | "unsupported";

/** 通用 @ 的解析结果（回执给 AI 看：谁@到了、谁没@到以及为什么） */
export interface ShareAtResult {
  /** 实际 @ 出去的请求原名（同一个人多个名字都算、不重复） */
  notified: string[];
  /** 没 @ 出去的请求原名 + 原因（不挡发送） */
  unresolved: Array<{ name: string; reason: AtUnresolvedReason }>;
}

export interface ShareToGroupInput {
  /** 缺省按 `message` 处理。 */
  kind?: ShareKind;
  title?: string;
  content: string;
  links?: ShareLink[];
  /**
   * 通用 @：名字清单（中文名 / 邮箱都行），卡片正文自动拼 `<at email>` 标签并推送。
   * 只对 message / question 生效；artifact 无正文，传了进 `unresolved`（reason=unsupported）。
   * 精确匹配才 @：查无此人 / 重名一律跳过、进回执 `at.unresolved`，不挡发送、不抛。
   */
  at?: string[];
}

/** 任务关联群的来源：本任务自带的关联，还是项目群默认（只读回落） */
export type GroupAssocSource = "task" | "project";

/**
 * 读本任务自带的群关联（任务本地字段，不碰工作项）。
 * 有值 = 分享/播报/回流全走这个群；空 = 回落读项目群默认。
 */
export const getTaskLocalGroup = (
  task: Pick<Task, "feishuGroupChatId" | "feishuGroupChatName">,
): { chatId: string; chatName?: string } | null => {
  const id = task.feishuGroupChatId?.trim();
  if (!id) return null;
  const name = task.feishuGroupChatName?.trim();
  return { chatId: id, ...(name ? { chatName: name } : {}) };
};

export interface EnsureGroupResult {
  chatId: string;
  /** 本次是否由本机新建了群（复用已有关联时为 false） */
  created: boolean;
  /** 本次用的关联来源：本任务自带，还是项目群默认 */
  source: GroupAssocSource;
  /**
   * 群名（读到才有）——回执里的「已发到「XXX需求群」」就靠它。
   * **只放真实读到的名字**：按 `<需求名>需求群` 反推出来的名字在群被改过名时是错的，
   * 而「看着像对的群名」比没有群名更容易让用户放下戒心。
   */
  chatName?: string;
  /**
   * 「本人还在不在这个群」没查出来（scope 不够 / 网络抖 / user 身份没登录）。
   * 此时**照常发**（不因为查不了就把正常分享挡掉），但把不确定性透到回执 + 日志。
   */
  membershipUnknown?: boolean;
}

export interface ShareToGroupResult extends EnsureGroupResult {
  /** 发出去的消息 id（卡片；发不出去就整体失败、这个字段一定有值） */
  messageId: string;
  /**
   * 整份产物的 md 文件消息 id；只有 kind=artifact 才发。
   * 缺失 = 没发（非产物卡）或发失败（已降级、卡片仍算发出去了）。
   */
  docMessageId?: string;
  /**
   * 通用 @ 的回执：只有入参带了 `at` 才有。`notified` 是@出去的原名，
   * `unresolved` 是没@出去的原名 + 原因——AI 据此告诉用户谁没@到，不用猜。
   */
  at?: ShareAtResult;
}

/**
 * 面向用户的结构化错误。
 * API / MCP 用 code 分流文案；message 已是可读中文。
 */
export class FeishuGroupError extends Error {
  readonly code:
    | "no_story"
    | "meegle_not_installed"
    | "meegle_not_authed"
    | "meegle_error"
    | "lark_not_authed"
    | "lark_permission"
    | "lark_error"
    | "bot_not_in_group"
    /**
     * 当前关联的群还在，但**发起人本人已经不在那个群里**（退群 / 被踢 / 换群）。
     * bot 还在群里 → 卡片发得出去 → 用户看不到任何东西还以为分享成功了（P0）。
     * 前端据此弹「重新建群」引导。
     */
    | "owner_not_in_group"
    /** 绑定指向的群飞书那边已经描述不出来了（解散 / chat_id 失效）——同样引导重建 */
    | "group_unreachable"
    /** 还没有需求群、且本次调用不许建（allowCreate: false，自动播报专用） */
    | "no_group"
    | "invalid_input";

  /**
   * 卡片是否**可能已经落群**——只有 `shareToRequirementGroup` 抛出的错误会带（别处抛的是 `undefined`，调用方自己按保守口径处理）。
   * 按「错误出自哪一步」标，不按错误码猜：`false` = 确定没发出去（错误出在发卡片之前；或出在默认 sendCard 的「建卡实体」那一步——建卡不往群里落消息；
   * 或发卡片被 API 明确拒绝：{@link SEND_REFUSED_CODES} / {@link SEND_REJECTED_LARK_CODES}；其中 `lark_not_authed` 要**错误本身**就是认证失败（措辞明说没登录 / 带权限违规字段）才算，
   * 仅凭错误之后再查 auth status 判出来的「没登录」不算——第 41 轮评审 (c)）；
   * `true` = 结果不明（发消息那一步开始之后的其它错：lark-cli 超时 / 回执丢了 / 缺 message_id …，飞书那边可能已经把卡落了群；注入的 sendCard 抛的、认不出阶段的错同样按它；
   * 这类错即使被映射成 `lark_not_authed`——事后查出本机凭据恰好失效——也照样是 `true`）。
   * 提测 @ 靠它决定「外层超时之后才抛的错」能不能退防重占位（第 39 轮评审 P3-2：按错误码清单判会漏掉 `meegle_*` / `lark_permission` 这类其实没发出的；
   * 第 40 轮评审 P3-2：粒度再细一层——「建卡」与「发消息」分开，建卡失败不该被一并算成「可能已发出」）。
   */
  maybeDelivered?: boolean;

  /** bot_not_in_group 时附带本机 bot 展示名 */
  readonly botLabel?: string;
  readonly chatId?: string;
  /** 死绑定两码附带群名（读到才有）——引导弹窗里点名是哪个群 */
  readonly chatName?: string;

  constructor(
    code: FeishuGroupError["code"],
    message: string,
    opts: { botLabel?: string; chatId?: string; chatName?: string } = {},
  ) {
    super(message);
    this.name = "FeishuGroupError";
    this.code = code;
    this.botLabel = opts.botLabel;
    this.chatId = opts.chatId;
    this.chatName = opts.chatName;
  }
}

// ----------------- 可注入依赖（单测 mock 外部调用） -----------------

export interface FeishuGroupDeps {
  fetchGroupType: (
    workItemId: string,
    projectKey?: string,
  ) => Promise<WorkitemGroupType | null>;
  fetchWorkitemName: (
    workItemId: string,
    projectKey?: string,
  ) => Promise<string | undefined>;
  /** 工作项角色成员的邮箱清单——建群拉人的数据源（注册表反查 key） */
  fetchRoleMemberEmails: (
    workItemId: string,
    projectKey?: string,
  ) => Promise<string[]>;
  /** 工作项角色成员的名 + 邮箱——通用 @ 按名换邮箱的数据源（精确匹配） */
  fetchRoleMembersFull: (
    workItemId: string,
    projectKey?: string,
  ) => Promise<Array<{ email: string; name?: string }>>;
  /** 按名字 / 邮箱批量换人（底层 meegle `user search`，`--user-keys` 照收名字，别被名字误导） */
  searchUsers: (queries: string[]) => Promise<unknown>;
  /** `user search` 响应 → 以 user_key 索引的邮箱 / 姓名表 */
  parseSearchMap: (
    resp: unknown,
  ) =>
    | Record<string, { email: string; name?: string; unionId?: string }>
    | Promise<Record<string, { email: string; name?: string; unionId?: string }>>;
  /** 需求群成员注册表（团队库共享单文件、本地克隆直读） */
  readMemberRegistry: () => Promise<GroupMemberRegistry>;
  /** 本机身份自动注册（同步返回、后台跑、静默失败） */
  scheduleSelfRegister: () => void;
  decodeUrl: typeof decodeWorkitemUrl;
  createChat: typeof createImChat;
  getBotInfo: typeof getBotAppInfo;
  /** 机器人展示名（bot/v3/info → auth status → 应用信息接口的降级链） */
  getBotName: typeof getBotDisplayName;
  /** 本机 lark 凭据实况——判「真没授权」还是「授权着但这次调用挂了」 */
  probeAuthStatus: typeof probeLarkAuthStatus;
  /** 群信息（群名 + 群还在不在）——复用已绑定群前的可用性探针 */
  fetchChatInfo: typeof fetchChatInfo;
  /** 本人（user 身份）还在不在这个群里——死绑定检测的主判据 */
  probeSelfInChat: typeof probeSelfInChat;
  sendCard: typeof sendInteractiveCardToChat;
  /** 发 md 文件消息（整份产物的正文载体、卡片之后紧跟一条） */
  sendDoc: typeof sendFileMessageToChat;
  resolveSenderName: () => Promise<string>;
  warn: (msg: string) => void;
}

const defaultDeps = (): FeishuGroupDeps => ({
  // 一律包一层箭头：避免模块顶层求值时碰到 const TDZ，也方便单测覆盖
  // 工作项 group_type 只读不写（任务关联群存任务本地，见 getTaskLocalGroup）——
  // 这里刻意没有 bind 入口，别加回来，加回来就是在改全组共享的项目群绑定。
  fetchGroupType: (id, key) => fetchWorkitemGroupType(id, key),
  fetchWorkitemName: (id, key) => fetchWorkitemName(id, key),
  fetchRoleMemberEmails: async (id, key) =>
    (await fetchWorkitemRoleMembers(id, key))
      .map((m) => m.email?.trim() ?? "")
      .filter(Boolean),
  fetchRoleMembersFull: async (id, key) =>
    (await fetchWorkitemRoleMembers(id, key)).map((m) => ({
      email: m.email?.trim() ?? "",
      ...(m.name?.trim() ? { name: m.name.trim() } : {}),
    })),
  searchUsers: (queries) => searchUsersByKeys(queries),
  parseSearchMap: (resp) => parseUserSearchEmailMap(resp),
  readMemberRegistry: () => readGroupMemberRegistry(),
  scheduleSelfRegister: () => scheduleSelfRegistration(),
  decodeUrl: (url) => decodeWorkitemUrl(url),
  createChat: (opts) => createImChat(opts),
  getBotInfo: () => getBotAppInfo(),
  getBotName: () => getBotDisplayName(),
  probeAuthStatus: () => probeLarkAuthStatus(),
  fetchChatInfo: (chatId) => fetchChatInfo(chatId),
  probeSelfInChat: (chatId) => probeSelfInChat(chatId),
  sendCard: (chatId, card) => sendInteractiveCardToChat(chatId, card),
  sendDoc: (chatId, filename, content) =>
    sendFileMessageToChat(chatId, filename, content),
  resolveSenderName: () => resolveLocalSenderName(),
  warn: (msg) => console.warn(`[feishu-group] ${msg}`),
});

/** null = 用默认；partial = 覆盖部分依赖 */
let depsOverride: Partial<FeishuGroupDeps> | null = null;

const getDeps = (): FeishuGroupDeps =>
  depsOverride ? { ...defaultDeps(), ...depsOverride } : defaultDeps();

/** 单测替换依赖；传 null 恢复默认 */
export const __setFeishuGroupDepsForTest = (
  partial: Partial<FeishuGroupDeps> | null,
): void => {
  depsOverride = partial;
};

// ----------------- 机器人展示名 -----------------

/** 连 app_id 都拿不到时的泛称（真出现说明 lark-cli 整个不通） */
const BOT_LABEL_FALLBACK = "你的机器人";

/**
 * 引导弹窗里的机器人标签——「在群里搜这个名字添加机器人」，所以准确度第一。
 *
 * 真名的降级链收在 lark-api 的 `getBotDisplayName()`（单一来源）；这里只负责
 * 名字彻底拿不到时的最后两级：app_id（搜不到人、但能在开放平台对上号）→ 泛称。
 */
export const resolveBotDisplayLabel = async (): Promise<string> => {
  try {
    const name = (await getDeps().getBotName())?.trim();
    if (name) return name;
  } catch {
    /* 名字这一级全挂：继续退 app_id */
  }
  try {
    return (await getDeps().getBotInfo()).appId.trim() || BOT_LABEL_FALLBACK;
  } catch {
    return BOT_LABEL_FALLBACK;
  }
};

// ----------------- 故事定位 -----------------

export interface ResolvedStory {
  workItemId: string;
  projectKey?: string;
  storyUrl: string;
}

/**
 * 从 task.feishuStoryUrl 解析工作项 id + project（simpleName 可当 project-key）。
 * 只吃 feishuStoryUrl 一个字段——TaskSummary（群回流反查时手里只有它）也能传。
 */
export const resolveTaskStory = async (
  task: Pick<Task, "feishuStoryUrl">,
  decodeUrl: typeof decodeWorkitemUrl = getDeps().decodeUrl,
): Promise<ResolvedStory> => {
  const url = task.feishuStoryUrl?.trim();
  if (!url) {
    throw new FeishuGroupError(
      "no_story",
      "当前任务未关联飞书工作项，无法分享到需求群",
    );
  }
  const decoded = await decodeUrl(url);
  const workItemId =
    decoded?.workItemId ?? extractFeishuStoryId(url) ?? "";
  if (!workItemId) {
    throw new FeishuGroupError(
      "no_story",
      "无法从飞书工作项链接解析 ID，请检查任务里的飞书链接",
    );
  }
  return {
    workItemId,
    projectKey: decoded?.simpleName,
    storyUrl: url,
  };
};

/**
 * 日常任务（`feishuStoryUrl` 为空）没有工作项可读：返回 `null`，调用方走「只认本任务本地关联 / 按任务标题新建」。
 * 链接非空才解析（链接写坏了照旧抛 `no_story`，不悄悄当成日常任务）。
 *
 * 需求群的关联本来就只存在任务本地（工作项碰都不碰）；工作项只在三处被「读」：项目群默认回落、建群时的群名 /
 * 角色成员、分享卡上的需求名 / @ 名字反查——这三处没有工作项就各自退化（无回落 / 标题当群名 + 只拉本人 / 标题当需求名），
 * 绝不因此拒绝日常任务使用需求群。
 */
const resolveOptionalTaskStory = async (
  task: Pick<Task, "feishuStoryUrl">,
): Promise<ResolvedStory | null> =>
  (task.feishuStoryUrl ?? "").trim() ? resolveTaskStory(task) : null;

// ----------------- 错误映射 -----------------

/**
 * 「bot 不在群」「群已解散」的判定在 `feishu-bridge/lark-errors`（纯函数、只依赖 types）：
 * 发群失败提示（group-failure-notice）也要用，而它不能反向依赖本文件的 meegle 静态边。
 * 这里 re-export `isBotNotInGroupSendError`，原调用方与测试照旧从本文件取。
 */
export { isBotNotInGroupSendError };

/**
 * 「拿不到身份」≠「没授权」。
 *
 * 2026-07-27 踩过：test 实例的应用信息接口间歇性 `EOF`、取 tenant_access_token 的
 * 报文里也天然带 token 字样——老的关键词正则（含一个裸 `token`）把这些一律判成
 * 「飞书机器人未登录」，用户照着提示反复重新授权也修不好（`auth status` 里 bot
 * 明明 ready）。所以以实况为准：**bot 明确不可用才叫未登录，bot 可用就一定不是**。
 *
 * 只有连 auth status 都读不到（CLI 没装 / 跑挂了、登录态未知）时，才退回收紧后的
 * 关键词判断——裸 `token` 已去掉，只留真正指向「没登录」的措辞。
 */
const NOT_AUTHED_MESSAGE =
  /not logged|auth login|unauthorized|identity missing|no local token|未登录/i;

const isLarkNotAuthedError = async (err: LarkApiError): Promise<boolean> => {
  const status = await getDeps().probeAuthStatus();
  if (status) return !status.botAvailable;
  return NOT_AUTHED_MESSAGE.test(err.message ?? "");
};

/**
 * 这个飞书错误**本身**就是「请求被明确拒收」（不用靠事后查任何东西）：lark-cli 的措辞明说没登录，或带权限违规字段（缺 scope / 控制台链接）。
 * 是 = 请求没被受理、消息不会落群；不是（超时 / 连接被掐 / 回执丢了 / 缺 message_id / 认不出的业务码）= 这个错误本身说明不了发送那一刻发生了什么。
 */
const isRefusalByErrorItself = (err: LarkApiError): boolean =>
  NOT_AUTHED_MESSAGE.test(err.message ?? "") || Boolean(err.permissionViolations || err.consoleUrl);

/**
 * 「`lark_not_authed` 只是**事后**查 auth status 判出来的」登记簿（第 41 轮评审 (c)）。
 *
 * `mapExternalError` 对**任何** `LarkApiError`（不分哪一步、不看错误是什么）都先去查一次本机凭据（{@link isLarkNotAuthedError}），bot 不可用就映射成 `lark_not_authed`——
 * 判定在**错误已经发生之后**。发消息那一步超时 / 回执丢了（结果不明，消息可能已经落群）、而这时本机凭据恰好失效，也会被映射成它；
 * 它又在 {@link SEND_REFUSED_CODES}（= 明确拒收、没落群）里，于是 `maybeDelivered=false` → 提测 @ 退防重占位 → agent 重调 → 那条若其实已落群就双 @。
 *
 * 所以映射时把「错误本身不是拒收（{@link isRefusalByErrorItself}）、`lark_not_authed` 全靠事后探测」的那一份登记下来，
 * {@link isSendRefusal} 据此不把它当明确拒收。用 WeakSet 登记、不往错误上挂字段：`FeishuGroupError` 的形状不变，**码也不变**——用户照样看到「飞书机器人未登录，去授权」。
 */
const probeOnlyNotAuthedErrors = new WeakSet<object>();

const mapExternalError = async (err: unknown): Promise<FeishuGroupError> => {
  if (err instanceof FeishuGroupError) return err;
  if (err instanceof MeegleError) {
    if (err.kind === "not_installed") {
      return new FeishuGroupError(
        "meegle_not_installed",
        "meegle CLI 未安装，请先在设置页安装并授权飞书项目",
      );
    }
    if (err.kind === "not_authed") {
      return new FeishuGroupError(
        "meegle_not_authed",
        "飞书项目未登录，请先在设置页完成 meegle 授权",
      );
    }
    return new FeishuGroupError("meegle_error", err.message);
  }
  if (err instanceof LarkApiError) {
    const msg = err.message || "飞书 API 调用失败";
    // 原始响应进日志：message 常常是「field validation failed」这种无信息量文案，
    // 只有 raw 里的 code / field_violations / log_id 才查得动（2026-07-27 踩过）
    console.error(
      `[feishu-group] 飞书调用失败 api=${err.api ?? "?"} code=${err.code ?? "?"} log_id=${err.logId ?? "?"}:`,
      msg,
      err.raw ?? "",
    );
    if (await isLarkNotAuthedError(err)) {
      const notAuthed = new FeishuGroupError(
        "lark_not_authed",
        "飞书机器人未登录，请先在设置页完成 lark-cli 授权（bot 身份）",
      );
      // 错误本身不是拒收、「没登录」全靠事后查出来的：登记下来，shareToRequirementGroup 据此不把它当「明确拒收、没落群」（见 probeOnlyNotAuthedErrors）
      if (!isRefusalByErrorItself(err)) probeOnlyNotAuthedErrors.add(notAuthed);
      return notAuthed;
    }
    if (err.permissionViolations || err.consoleUrl) {
      const hint = err.consoleUrl
        ? `（可在开放平台补权限：${err.consoleUrl}）`
        : "";
      return new FeishuGroupError(
        "lark_permission",
        `飞书权限不足：${describeLarkError(err)}${hint}`,
      );
    }
    return new FeishuGroupError("lark_error", describeLarkError(err));
  }
  return new FeishuGroupError(
    "lark_error",
    err instanceof Error ? err.message : String(err),
  );
};

// ----------------- 群管理 -----------------

/**
 * 建群拉谁：工作项角色成员邮箱 → 注册表反查 open_id / bot app_id（日常任务无工作项 → 只拉发起人本人）。
 *
 * **绝不抛**——注册表是增强路径。meegle 查角色挂了 / 团队库没同步下来 / 一个人都
 * 没命中，一律退回「只拉发起人本人」（老行为），绝不因此挡住建群。
 */
const resolveGroupInvites = async (
  story: ResolvedStory | null,
  ownerOpenId: string,
  ownBotAppId: string,
): Promise<GroupCreationTargets> => {
  const ownerOnly = (): GroupCreationTargets =>
    pickGroupCreationTargets({
      ownerOpenId,
      ownBotAppId,
      roleEmails: [],
      registry: emptyGroupMemberRegistry(),
    });
  // 日常任务没有工作项 = 没有角色成员可查：只拉发起人本人（和上面「查不到」同一个退路）
  if (!story) return ownerOnly();

  try {
    const emails = await getDeps().fetchRoleMemberEmails(
      story.workItemId,
      story.projectKey,
    );
    if (emails.length === 0) return ownerOnly();

    const registry = await getDeps().readMemberRegistry();
    const picked = pickGroupCreationTargets({
      ownerOpenId,
      ownBotAppId,
      roleEmails: emails,
      registry,
    });
    if (picked.missedEmails.length > 0) {
      // 「同事还没用过 Flowship 群功能」是常态、不是错误——但要留痕，
      // 否则事后没人说得清「为什么老王没被拉进群」
      getDeps().warn(
        `建群按注册表命中 ${picked.matchedEmails.length} 人、跳过 ${picked.missedEmails.length} 位未注册成员（${picked.missedEmails.join("、")}）——他们用一次 Flowship 群功能就会自动登记`,
      );
    }
    if (picked.crossAppEmails.length > 0) {
      // open_id 应用级隔离：别的 Flowship 应用名下的 open_id 不能跨应用拉人建群、
      // 飞书会报「open_id cross app」整次建群失败——跳过本人、他们的 bot 仍随群加入
      getDeps().warn(
        `建群跳过 ${picked.crossAppEmails.length} 位跨应用成员（${picked.crossAppEmails.join("、")}）——open_id 属于其它 Flowship 应用、不能跨应用拉人；这些人的 bot 已加入群`,
      );
    }
    return picked;
  } catch (err) {
    getDeps().warn(
      `读取需求群成员注册表失败、本次只拉发起人：${err instanceof Error ? err.message : String(err)}`,
    );
    return ownerOnly();
  }
};

// ----------------- 已绑定群的「死绑定」检测 -----------------

const errText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** 已绑定群的可用性快照（三态：能用 / 确定不能用 / 判不了） */
interface BoundGroupHealth {
  /** 真实群名（读到才有） */
  chatName?: string;
  /** 确定不能用 → 调用方直接抛这个结构化错误，前端据此引导重建 */
  dead?: FeishuGroupError;
  /** 本人在不在群没查出来——不阻断、但要透到回执 */
  membershipUnknown?: boolean;
}

/**
 * 复用当前关联的群之前，校验它对**发起人本人**还有没有意义（本任务自带关联 / 项目群回落都走这里）。
 *
 * 治的是这个 P0：用户退了那个群（或被踢 / 群被解散换群），但关联还指着它，
 * 而 bot 仍在群里 → 卡片发得出去 → 前端提示「分享成功」→ 用户什么都看不到。
 *
 * 两层探测，都**绝不主动抛**（除非确诊死绑定）：
 * 1. `fetchChatInfo`（bot 身份）：拿真实群名（回执要用），顺带识别「群已解散」
 * 2. `probeSelfInChat`（**user 身份**）：本人在不在群——这是唯一直接的判据。
 *    群成员列表那条路免审 scope 下走不通（缺 `im:chat.members:read`、实测 99991672），
 *    所以只能问「我自己在不在」
 *
 * ⚠️ **查不出来时不猜**：`membershipUnknown` 标记 + 一条 warn，本次照常发。
 * 免审 scope 下这两个接口能不能用还没有实测结论，宁可漏检也不能把正常分享挡掉。
 */
const inspectBoundGroup = async (
  chatId: string,
): Promise<BoundGroupHealth> => {
  let chatName: string | undefined;
  try {
    chatName = (await getDeps().fetchChatInfo(chatId)).name?.trim() || undefined;
  } catch (err) {
    if (isChatGoneError(err)) {
      return {
        dead: new FeishuGroupError(
          "group_unreachable",
          "原来的需求群已经不在了，重建一个再分享",
          { chatId },
        ),
      };
    }
    getDeps().warn(
      `读群信息失败（不影响本次分享、回执少个群名）chat=${chatId}：${errText(err)}`,
    );
  }

  const named = chatName ? { chatName } : {};
  try {
    if (await getDeps().probeSelfInChat(chatId)) return named;
  } catch (err) {
    getDeps().warn(
      `没查出本人还在不在需求群、本次照常发 chat=${chatId}：${errText(err)}`,
    );
    return { ...named, membershipUnknown: true };
  }
  return {
    ...named,
    dead: new FeishuGroupError(
      "owner_not_in_group",
      chatName
        ? `你已不在需求群「${chatName}」，重建一个再分享`
        : "你已不在这个需求群，重建一个再分享",
      { chatId, ...named },
    ),
  };
};

export interface EnsureGroupOptions {
  /**
   * 允许在没群时建群（默认 true）。
   *
   * 自动播报传 false：它是后台行为，不能因为跑完一个 action 就悄悄给全组人拉个群。
   * 播报侧自己也先 `getBoundGroupChatId` 预筛过，但那次读和这里的建群之间隔着
   * 「读产物 + 占坑」几个 await——期间别人可能刚解绑 / meegle 刚好抖一下（TOCTOU）。
   * 真正的闸必须贴在 `createChat` 紧前，也就是这个开关。
   */
  allowCreate?: boolean;
  /**
   * 复用已绑定的群之前，校验发起人本人还在不在群里（默认 false）+ 顺带取群名。
   *
   * **只有「用户显式分享」才开**（API / MCP / UI 分享按钮）——那条路的目标读者就是
   * 发起人自己，他看不见 = 这次分享没有意义。反过来，群内推进的产物回执和自动播报
   * 是**群里的人**要的东西，属主在不在群不影响该不该发，开了反而会把同事的产物挡掉；
   * 而且它们跑在热路径 / 后台，不该白付两次 CLI 往返。
   */
  verifyOwnerMembership?: boolean;
  /**
   * 用户已确认失效的群 id：复用快路径对它视而不见，直接走建群重建。
   * 只对**当前仍是这一条**的关联生效；期间已经被换成别的群就当普通复用（照常校验）。
   */
  recreateFrom?: string;
  /**
   * 建群成功后的本地落盘（调用方注入：`setTaskGroupAssociation` 的薄包）。
   *
   * feishu-group 不静态 import task-fs（依赖图太重，沿用 group-route 动态连接的同款理由），
   * 所以建群链只负责建、不管存。**没传 = 这条调用路径不许自建群**（agent 工具 share_to_group）：
   * 走到建群前直接抛 `no_group`（带可行动文案 {@link NO_BOUND_GROUP_TOOL_MESSAGE}），一个群都不建。
   * 落盘失败绝不能吞：群建好了没存住，下次又建一个，攒的全是没人进得去的孤儿群——
   * 所以失败会抛带 chat_id 的错误，并把该群记进内存「已建未落盘」表，同一任务重试复用它。
   */
  persistLocalGroup?: (
    chatId: string,
    chatName: string | undefined,
  ) => Promise<void>;
}

/** 工具路径（没有本地持久化入口）走到「需要建群」时的提示——agent / 用户都能照着做 */
export const NO_BOUND_GROUP_TOOL_MESSAGE =
  "该任务还没有绑定需求群，工具无法自动建群；请先在任务页的飞书协作入口创建/绑定需求群后再分享";

// ----------------- 「已建未落盘」补偿表 -----------------

/** 建群成功但本地落盘失败的群：同一任务重试复用，别再建一个 */
interface UnpersistedGroup {
  chatId: string;
  chatName?: string;
  at: number;
}

const UNPERSISTED_TTL_MS = 24 * 60 * 60 * 1000;
const UNPERSISTED_MAX = 200;
const UNPERSISTED_KEY = "__flowshipUnpersistedGroupsV1__";

/** 挂 globalThis：route chunk / HMR 分裂后各份模块实例共用同一张表 */
const getUnpersistedMap = (): Map<string, UnpersistedGroup> => {
  const g = globalThis as unknown as Record<
    string,
    Map<string, UnpersistedGroup> | undefined
  >;
  if (!g[UNPERSISTED_KEY]) g[UNPERSISTED_KEY] = new Map();
  return g[UNPERSISTED_KEY]!;
};

const getUnpersistedGroup = (taskId: string): UnpersistedGroup | null => {
  const m = getUnpersistedMap();
  const cur = m.get(taskId);
  if (!cur) return null;
  if (Date.now() - cur.at > UNPERSISTED_TTL_MS) {
    m.delete(taskId);
    return null;
  }
  return cur;
};

const rememberUnpersistedGroup = (
  taskId: string,
  chatId: string,
  chatName: string | undefined,
): void => {
  const m = getUnpersistedMap();
  m.delete(taskId); // 重新插入 = 排到最新
  m.set(taskId, { chatId, chatName, at: Date.now() });
  while (m.size > UNPERSISTED_MAX) {
    const oldest = m.keys().next();
    if (oldest.done) break;
    m.delete(oldest.value);
  }
};

/** 单测重置「已建未落盘」表 */
export const __resetUnpersistedGroupsForTest = (): void => {
  getUnpersistedMap().clear();
};

// ----------------- 按 task.id 索引的在途建群互斥表 -----------------

interface InFlightEnsureGroup {
  recreateFrom: string | undefined;
  verifyOwnerMembership: boolean;
  promise: Promise<EnsureGroupResult>;
}

const ENSURE_IN_FLIGHT_KEY = "__flowshipEnsureGroupInFlightV1__";

const getEnsureInFlightMap = (): Map<string, InFlightEnsureGroup> => {
  const g = globalThis as unknown as Record<
    string,
    Map<string, InFlightEnsureGroup> | undefined
  >;
  if (!g[ENSURE_IN_FLIGHT_KEY]) g[ENSURE_IN_FLIGHT_KEY] = new Map();
  return g[ENSURE_IN_FLIGHT_KEY]!;
};

/** 单测重置按 task.id 索引的在途建群表 */
export const __resetEnsureGroupInFlightForTest = (): void => {
  getEnsureInFlightMap().clear();
};

/**
 * 把刚建（或上次已建未落盘）的群落盘到本任务。
 * 成功 → 清补偿表；失败 → 记补偿表 + 日志 + 抛带 chat_id 的错误（重试会复用该群）。
 */
const persistCreatedGroup = async (
  taskId: string,
  persist: NonNullable<EnsureGroupOptions["persistLocalGroup"]>,
  chatId: string,
  chatName: string | undefined,
): Promise<void> => {
  try {
    await persist(chatId, chatName);
  } catch (err) {
    rememberUnpersistedGroup(taskId, chatId, chatName);
    getDeps().warn(
      `需求群已建成但落盘到任务失败 task=${taskId} chat=${chatId}：${errText(err)}（已记内存，重试将复用该群、不再建群）`,
    );
    throw new FeishuGroupError(
      "lark_error",
      `需求群已建成（chat_id=${chatId}）但关联到本任务失败：${errText(err)}。重试会复用该群、不会重复建群`,
      { chatId },
    );
  }
  getUnpersistedMap().delete(taskId);
};

const runEnsureRequirementGroup = async (
  task: Task,
  opts: EnsureGroupOptions,
): Promise<EnsureGroupResult> => {
  try {
    const story = await resolveOptionalTaskStory(task);
    // 用户已在引导弹窗里确认「我不在这个群、重建一个」——只对**当前仍是这一条**的
    // 关联生效；期间已经被换成别的群就当普通复用（照常校验），别白建一个
    const staleId = opts.recreateFrom?.trim() || undefined;

    // —— 1) 本任务自带的关联优先（飞书项目碰都不碰） ——
    const local = getTaskLocalGroup(task);
    if (local && local.chatId !== staleId) {
      const health = opts.verifyOwnerMembership
        ? await inspectBoundGroup(local.chatId)
        : {};
      if (health.dead) throw health.dead;
      return {
        chatId: local.chatId,
        created: false,
        source: "task" as const,
        // 新读到的真名优先，读不到回落任务上存的快照
        ...((health.chatName ?? local.chatName)
          ? { chatName: (health.chatName ?? local.chatName)! }
          : {}),
        ...(health.membershipUnknown ? { membershipUnknown: true } : {}),
      };
    }
    if (local && staleId === local.chatId) {
      getDeps().warn(`按用户确认重建需求群：丢弃本任务失效关联 ${local.chatId}`);
    }

    // —— 2) 回落读项目群（只读）——日常任务没有工作项、没有项目群可回落 ——
    const existing = story
      ? await getDeps().fetchGroupType(story.workItemId, story.projectKey)
      : null;
    const existingId = existing?.groupId?.trim();
    if (existingId && (existing?.value === "auto" || existing?.value === "bind")) {
      if (staleId === existingId) {
        getDeps().warn(
          `按用户确认重建需求群：跳过失效的项目群 ${existingId}（只跳过、不改工作项）`,
        );
      } else {
        const health = opts.verifyOwnerMembership
          ? await inspectBoundGroup(existingId)
          : {};
        if (health.dead) throw health.dead;
        return {
          chatId: existingId,
          created: false,
          source: "project" as const,
          ...(health.chatName ? { chatName: health.chatName } : {}),
          ...(health.membershipUnknown ? { membershipUnknown: true } : {}),
        };
      }
    }

    // —— 无群：建 ——
    // 不许建群的调用方（自动播报）到此为止：闸贴在建群这条路的入口、不是调用方
    // 几个 await 之前的那次预筛（TOCTOU）
    if (opts.allowCreate === false) {
      throw new FeishuGroupError(
        "no_group",
        "这个需求还没有需求群、本次不建群",
      );
    }

    // 持久化入口必须在 createChat 之前校验：建群是不可逆的外部副作用，先建后查
    // 会在漏传入口时每次调用都真建一个群（飞书里攒孤儿群）。
    // 没传 = 工具路径（agent 的 share_to_group）：产品语义是工具不自建群，只往任务已绑定的群发；
    // 所以这里是「用户 / agent 可行动」的结构化错误（no_group），不是内部错误，更不建群。
    const persist = opts.persistLocalGroup;
    if (!persist) {
      throw new FeishuGroupError("no_group", NO_BOUND_GROUP_TOOL_MESSAGE);
    }

    // 补偿：上一次「建群成功但落盘失败」留下了已建未落盘的群——同一任务重试直接复用，
    // 只补落盘，不再建第二个（否则每次落盘抖一下都多一个没人进得去的孤儿群）
    let myChatId: string;
    let chatName: string | undefined;
    const orphan = getUnpersistedGroup(task.id);
    if (orphan) {
      getDeps().warn(
        `复用上次已建未落盘的需求群 chat=${orphan.chatId}（task=${task.id}），补落盘、不再建群`,
      );
      myChatId = orphan.chatId;
      chatName = orphan.chatName;
    } else {
      // 建群是**唯一**能带人 / 带 bot 的时机（事后拉人拉 bot 免审 scope 下全不可用），
      // 所以这一次要尽量带齐：发起人本人（bot 建群自己自动入群、但不带人的话建群人
      // 自己都看不见这个群）+ 注册表命中的角色成员 + 他们各自的 bot。
      const botInfo = await getDeps().getBotInfo();
      const ownerOpenId = botInfo.ownerOpenId.trim();

      // 日常任务没有工作项：群名用任务标题（标题也空才退到任务 id，群名不能是「需求群」三个字光杆）
      const workitemName = story
        ? await getDeps().fetchWorkitemName(story.workItemId, story.projectKey)
        : "";

      // 逐个 trim 再取第一个非空：纯空白的标题（truthy）不能把后面的兜底挡掉
      const reqName =
        [workitemName, task.title, story?.workItemId, task.id]
          .map((v) => (v ?? "").trim())
          .find(Boolean) ?? "";
      chatName = `${reqName}需求群`;

      const invites = await resolveGroupInvites(
        story,
        ownerOpenId,
        botInfo.appId?.trim() ?? "",
      );
      const created = await getDeps().createChat({
        name: chatName,
        userIdList: invites.userIdList,
        // 一个都没命中时不塞空数组：载荷干净、也不动老调用方的断言
        ...(invites.botIdList.length > 0 ? { botIdList: invites.botIdList } : {}),
      });
      myChatId = created.chat_id;
    }

    // 新群只记本任务本地（工作项碰都不碰）：存不住 = 下次又建一个攒孤儿群，
    // 所以 persist 失败直接抛，不吞（与当年保工作项 bind 的吞错正好反过来——
    // 那时群是全组共享的、吞了卡还能发出去；现在群只归本任务，没存住就是没关联上）。
    // 抛之前先把已建出的群记进内存「已建未落盘」表：同一任务的重试复用它、不再建群；
    // 错误信息 / 日志带上 chat_id，进程重启后内存表丢了也能人工去飞书里找到这个群。
    // persist 缺失已在建群前拦掉（见上），这里只会是执行失败。
    await persistCreatedGroup(task.id, persist, myChatId, chatName);
    // 关联变了：群反查缓存整清（旧映射也在里面；review 十三轮-1/十三轮-2，
    // 新关联群 60 秒内 @ 不再撞 miss 说“没关联”）。
    // 动态 import：group-route 静态边太重（连着 task-runner），运行时再连。
    // 清缓存失败要留痕（否则“旧群还能 @ 回任务”一段时间，极难排查）。
    await import("@/lib/server/feishu-bridge/group-route")
      .then((m) => m.invalidateGroupChatCache())
      .catch((cacheErr) => {
        getDeps().warn(
          `关联群后清群反查缓存失败（旧群 @ 可能一段时间内仍指向本任务）chat=${myChatId}：${errText(cacheErr)}`,
        );
      });
    // 刚建的群名是本机拼的、无需再查一次；建群人自己必在群里，不用校验
    return {
      chatId: myChatId,
      created: true,
      ...(chatName ? { chatName } : {}),
      source: "task" as const,
    };
  } catch (err) {
    throw await mapExternalError(err);
  }
};

/**
 * 幂等取/建本任务关联的群。
 * 1) 本任务自带的关联优先：过一道可用性校验（`verifyOwnerMembership`），
 *    本人已不在群 / 群没了就抛结构化错误让前端引导重建，否则直接返回
 * 2) 无本地关联 → 回落读工作项 `group_type` 的项目群（**只读**，从不写；日常任务没有工作项、无此步）
 * 3) 都没有（或用户确认重建）→ bot 建群（带发起人 + 注册表命中的角色成员和他们的 bot；日常任务只带发起人本人 + 本机 bot，群名用任务标题）
 *    并经 `persistLocalGroup` 存到本任务（`allowCreate: false` 时到此为止、抛 `no_group`）
 *
 * 项目群绑定永远不动：新建的群只记在任务本地，别人的机器、别人的任务不受影响。
 */
export const ensureRequirementGroup = async (
  task: Task,
  opts: EnsureGroupOptions = {},
): Promise<EnsureGroupResult> => {
  // 用到群协作 = 本机身份该进注册表（后台跑、静默失败、不阻塞本次建群）
  getDeps().scheduleSelfRegister();

  const staleId = opts.recreateFrom?.trim() || undefined;
  const local = getTaskLocalGroup(task);
  const mayCreate =
    !(local && local.chatId !== staleId) &&
    opts.allowCreate !== false &&
    Boolean(opts.persistLocalGroup);

  if (!mayCreate) {
    return runEnsureRequirementGroup(task, opts);
  }

  const inFlightMap = getEnsureInFlightMap();
  while (true) {
    const existing = inFlightMap.get(task.id);
    if (!existing) break;
    if (existing.recreateFrom === staleId) {
      const res = await existing.promise;
      if (!res.created && opts.verifyOwnerMembership && !existing.verifyOwnerMembership) {
        const health = await inspectBoundGroup(res.chatId);
        if (health.dead) throw health.dead;
        return {
          ...res,
          created: false,
          ...((health.chatName ?? res.chatName)
            ? { chatName: (health.chatName ?? res.chatName)! }
            : {}),
          ...(health.membershipUnknown ? { membershipUnknown: true } : {}),
        };
      }
      return { ...res, created: false };
    }
    await existing.promise.catch(() => {});
  }

  const promise = runEnsureRequirementGroup(task, opts);
  const entry: InFlightEnsureGroup = {
    recreateFrom: staleId,
    verifyOwnerMembership: Boolean(opts.verifyOwnerMembership),
    promise,
  };
  inFlightMap.set(task.id, entry);
  try {
    return await promise;
  } finally {
    if (inFlightMap.get(task.id) === entry) {
      inFlightMap.delete(task.id);
    }
  }
};

/**
 * 手动换绑：从用户粘贴的任意文本里提取 `oc_` 开头的群 ID。
 *
 * 用户是从飞书群设置里复制的，粘过来的可能是纯 `oc_xxx`、也可能是带前后空格 /
 * “群ID：oc_xxx” / 整条群分享链接。命中恰好 1 个才认；0 个或 ≥2 个都抛
 * `invalid_input`（前端据此做输入框内联报错，不进全局 toast）——粘了
 * “从 oc_A 换到 oc_B”这种话术不猜第一个，一猜就可能绑错群。
 *
 * ⚠️ 正则与前端 `requirement-group-dialog.tsx` 里的 `CHAT_ID_PATTERN` 是同一份拷贝
 * （client 不能 import server 模块，只能复制）：字符集 = `oc_` 后跟字母数字
 * （飞书 chat_id 实测形状，暂未见下划线/连字符）；两边改动时必须同步，否则
 * 前端回显的“将绑定”与服务端实际绑的会不一致。
 */
export const extractBindChatId = (raw: unknown): string => {
  const text = typeof raw === "string" ? raw : "";
  const hits = text.match(/oc_[A-Za-z0-9]+/g) ?? [];
  if (hits.length > 1) {
    throw new FeishuGroupError(
      "invalid_input",
      "检测到多个群 ID，一次只贴目标群的一段",
    );
  }
  const hit = hits[0];
  if (!hit) {
    throw new FeishuGroupError(
      "invalid_input",
      "没找到 oc_ 开头的群 ID，请检查是否复制完整（群设置右下角“复制群 ID”）",
    );
  }
  return hit;
};

export interface BindExistingGroupResult extends EnsureGroupResult {
  /** 本次是否覆盖了旧绑定（无旧绑定 / 同群重复绑为 false） */
  overwritten: boolean;
  /** 被覆盖掉的旧群 id（overwritten 为 true 时一定有） */
  previousChatId?: string;
}

export interface BoundGroupStatus {
  chatId: string;
  chatName?: string;
  /** 当前关联的来源：本任务自带，还是项目群默认（只读回落） */
  source: GroupAssocSource;
  /** 本人还在当前关联的群里（fail-open 查不出时为 undefined） */
  ownerStillIn?: boolean;
  /** 本人在不在群没查出来——展示“未确认”态，不阻断换绑 */
  membershipUnknown?: boolean;
  /** 关联指向的群已不在（解散 / chat_id 失效） */
  unreachable?: boolean;
}

/**
 * 只读描述当前关联（绝不建群、不写任何东西）——需求群设置弹窗的“当前绑定”卡用。
 *
 * 与 getBoundGroupChatId 的分工：那个是回流热路径的轻量 id 查询（失败返 null）；
 * 这个是用户主动打开设置时的一次性富查询（群名 + 本人在不在群），失败 fail-open
 * 尽量返回（群名读不到就不带，本人在不在查不出就标 membershipUnknown）。
 * 本任务无自带关联、项目群也没有 → 返回 null（日常任务没有工作项、没有项目群可回落，同样返回 null）；
 * 飞书链接非空却解析不出工作项 id 时抛 `no_story`（前端据此展示“未关联工作项”态）。
 */
export const describeBoundRequirementGroup = async (
  task: Pick<Task, "feishuStoryUrl" | "feishuGroupChatId" | "feishuGroupChatName">,
): Promise<BoundGroupStatus | null> => {
  getDeps().scheduleSelfRegister();
  // 本任务自带的关联优先——它不需要工作项，清掉飞书链接后本地关联照常可读可取消，
  // 不留隐形状态（口径与 getBoundGroupChatId 对齐：本地免 story，只有项目回落才要 story）。
  const local = getTaskLocalGroup(task);
  let id: string | undefined;
  let source: GroupAssocSource;
  let snapshotName: string | undefined;
  if (local) {
    id = local.chatId;
    source = "task";
    snapshotName = local.chatName;
  } else {
    const story = await resolveOptionalTaskStory(task);
    // 日常任务（无工作项）又没有本地关联：没有项目群可回落 = 还没关联（不是错误，弹窗照常给「自动创建 / 绑定已有群」）
    if (!story) return null;
    let existing: WorkitemGroupType | null;
    try {
      existing = await getDeps().fetchGroupType(story.workItemId, story.projectKey);
    } catch (err) {
      throw await mapExternalError(err);
    }
    const pid = existing?.groupId?.trim();
    if (!pid || (existing?.value !== "auto" && existing?.value !== "bind")) {
      return null;
    }
    id = pid;
    source = "project";
  }
  let chatName: string | undefined;
  try {
    chatName = (await getDeps().fetchChatInfo(id)).name?.trim() || undefined;
  } catch (err) {
    if (isChatGoneError(err)) {
      return { chatId: id, source, unreachable: true };
    }
    getDeps().warn(`读当前关联群信息失败 chat=${id}：${errText(err)}`);
  }
  // 真名优先，读不到回落任务上存的快照（仅 task 来源有）
  const named = (chatName ?? snapshotName) ? { chatName: (chatName ?? snapshotName)! } : {};
  try {
    const inside = await getDeps().probeSelfInChat(id);
    return { chatId: id, source, ...named, ownerStillIn: inside };
  } catch (err) {
    getDeps().warn(`没查出本人还在不在当前关联群 chat=${id}：${errText(err)}`);
    return { chatId: id, source, ...named, membershipUnknown: true };
  }
};

/**
 * 手动关联到一个**已有的群**：同群短路 → 校验目标群 → 经 `persist` 存到本任务 → 清群反查缓存。
 *
 * 工作项碰都不碰：只读本任务自带关联做比对，不读更不写 `group_type`。
 * 因此“与项目群默认相同”也会落成一条本地副本（多一次写、无害：同 id 行为完全一致；
 * 不为此多读一次 meegle）。
 *
 * 0. 同群重复绑直接返回（`overwritten: false`，零飞书调用、不写任何东西）——
 *    放最前：重复绑连目标群校验都不该跑，否则机器人不在群时会误报 `bot_not_in_group`，
 *    明明什么都不用做。代价是这条返回不带群名（省一次读群调用），前端 toast 用群 ID 展示。
 * 1. `fetchChatInfo`（bot 身份）：群不存在/已解散 → `invalid_input`；bot 不在群 →
 *    `bot_not_in_group`（带准确 bot 名，前端引导先加机器人再绑）；其它失败走通用映射。
 *    ⚠️ `bot_not_in_group` 的码表（230002 一族）是按**发消息失败**实测的，读群信息接口
 *    机器人不在群时是否同码**尚未真机验证**——若实测码不同，真机上会走到 502 通用错误
 *    而不是 409 引导。验证后把真实 code 补到 `feishu-bridge/lark-errors` 的 `BOT_NOT_IN_GROUP_LARK_CODES` 并更新此处注释。
 * 2. `probeSelfInChat`（user 身份）：本人不在目标群 → `owner_not_in_group` 直接拦
 *   （否则一绑就是新的死绑定）；鉴权/权限失败（user 未登录、缺 scope）→ 按
 *    `lark_not_authed` / `lark_permission` 直接抛（换绑是用户主动操作，拦一下是对的，
 *    与分享链路 `inspectBoundGroup` 的“宁可漏检”不同）；只有网络抖动等未知错误才
 *    标 `membershipUnknown` 照常绑。
 *
 * `persist` 失败**必须抛**（没存住就是没关联上，吞了只会让用户以为换好了）。
 * 调用方（bind route）负责 persist 落盘 + 回读最新 task。
 */
export const bindExistingRequirementGroup = async (
  task: Task,
  rawChatId: unknown,
  persist: (chatId: string, chatName: string | undefined) => Promise<void>,
): Promise<BindExistingGroupResult> => {
  getDeps().scheduleSelfRegister();
  try {
    // 手动绑定本来就不读工作项：这里只是「飞书链接写坏了就先拦下」。日常任务（链接为空）直接放行
    await resolveOptionalTaskStory(task);
    const chatId = extractBindChatId(rawChatId);
    const local = getTaskLocalGroup(task);

    // 同群重复绑：零副作用短路（见头注释 0）
    if (local?.chatId === chatId) {
      return { chatId, created: false, source: "task" as const, overwritten: false };
    }

    let chatName: string | undefined;
    try {
      chatName = (await getDeps().fetchChatInfo(chatId)).name?.trim() || undefined;
    } catch (err) {
      if (isChatGoneError(err)) {
        throw new FeishuGroupError(
          "invalid_input",
          "这个群不存在或已解散，请检查群 ID 是否复制完整",
          { chatId },
        );
      }
      if (isBotNotInGroupSendError(err)) {
        const botLabel = await resolveBotDisplayLabel();
        throw new FeishuGroupError(
          "bot_not_in_group",
          `你的机器人「${botLabel}」还不在这个群里，先在群设置里把它加进群再绑定`,
          { botLabel, chatId },
        );
      }
      throw await mapExternalError(err);
    }
    const named = chatName ? { chatName } : {};

    let membershipUnknown = false;
    try {
      if (!(await getDeps().probeSelfInChat(chatId))) {
        throw new FeishuGroupError(
          "owner_not_in_group",
          chatName
            ? `你还不在「${chatName}」里，先加入这个群再绑定`
            : "你还不在这个群里，先加入这个群再绑定",
          { chatId, ...named },
        );
      }
    } catch (err) {
      if (err instanceof FeishuGroupError) throw err;
      // 鉴权/权限失败直接抛（401/403 引导补登录/补权限），不吞成“照常绑”：
      // user 身份没登录、缺 scope 时绑过去就是新的死绑定，用户主动操作拦一下是对的。
      // probeSelfInChat 用的是 user 身份，不能绕经按 botAvailable 判定的 mapExternalError。
      if (err instanceof LarkApiError && (err.permissionViolations || err.consoleUrl)) {
        throw await mapExternalError(err);
      }
      if (err instanceof LarkApiError && NOT_AUTHED_MESSAGE.test(err.message ?? "")) {
        throw new FeishuGroupError(
          "lark_not_authed",
          "飞书用户身份未登录，请先在设置页完成 lark-cli 授权（user 身份）",
        );
      }
      getDeps().warn(`没查出本人在不在目标群、本次照常绑 chat=${chatId}：${errText(err)}`);
      membershipUnknown = true;
    }
    const unknown = membershipUnknown ? { membershipUnknown: true as const } : {};

    // 只记本任务本地（工作项碰都不碰）；存不住直接抛，不吞
    await persist(chatId, chatName);
    // 换绑前后旧映射必须作废：失败要留痕（否则“旧群还能 @ 回任务”一段时间，极难排查）
    await import("@/lib/server/feishu-bridge/group-route")
      .then((m) => m.invalidateGroupChatCache())
      .catch((cacheErr) => {
        getDeps().warn(
          `换绑后清群反查缓存失败（旧群 @ 可能一段时间内仍指向本任务）chat=${chatId}：${errText(cacheErr)}`,
        );
      });
    const previous = local?.chatId;
    return {
      chatId,
      created: false,
      source: "task" as const,
      overwritten: !!previous,
      ...(previous ? { previousChatId: previous } : {}),
      ...named,
      ...unknown,
    };
  } catch (err) {
    throw await mapExternalError(err);
  }
};

/**
 * 取消本任务自带的群关联（回落读项目群默认）。工作项碰都不碰。
 * 清掉本地字段 + 清群反查缓存（旧映射作废）。任务本来就没自带关联时直接返回 `false`。
 */
export const clearTaskGroupAssociation = async (
  task: Task,
  clear: () => Promise<void>,
): Promise<{ cleared: boolean; chatId?: string }> => {
  const local = getTaskLocalGroup(task);
  if (!local) return { cleared: false };
  await clear();
  await import("@/lib/server/feishu-bridge/group-route")
    .then((m) => m.invalidateGroupChatCache())
    .catch((cacheErr) => {
      getDeps().warn(
        `取消关联后清群反查缓存失败 chat=${local.chatId}：${errText(cacheErr)}`,
      );
    });
  return { cleared: true, chatId: local.chatId };
};

/**
 * **只读**取本任务关联的群 id（绝不建群、不写任何东西）。
 *
 * 本任务自带的关联优先；没有才回落读工作项的项目群（只读）。
 * 与 ensureRequirementGroup 的分工：ensure 是「分享时保证有群」（可能建群、有副作用）；
 * 本函数是「群消息回流反查 chatId ↔ task」用的纯查询——回流链每条群消息
 * 都会走，绝不能顺手建群。任何失败（无飞书链接 / meegle 挂）一律返 null、不抛。
 */
export const getBoundGroupChatId = async (
  task: Pick<Task, "feishuStoryUrl" | "feishuGroupChatId" | "feishuGroupChatName">,
): Promise<string | null> => {
  // 群消息回流 / 播报 gate 都会走这里 = 本机在用群协作 → 顺带确保自己在注册表里
  // （同步零 IO 快路径，本进程注册到位后直接 return）
  getDeps().scheduleSelfRegister();
  const local = getTaskLocalGroup(task);
  if (local) return local.chatId;
  try {
    const story = await resolveTaskStory(task);
    const existing = await getDeps().fetchGroupType(
      story.workItemId,
      story.projectKey,
    );
    const id = existing?.groupId?.trim();
    if (!id) return null;
    if (existing?.value !== "auto" && existing?.value !== "bind") return null;
    return id;
  } catch {
    // 反查是增强路径：未关联工作项 / meegle 未登录 / 超时都当「没绑群」
    return null;
  }
};

// ----------------- 卡片构建 -----------------

const KIND_META: Record<
  ShareKind,
  { label: string; template: string }
> = {
  artifact: { label: "产物", template: "blue" },
  message: { label: "消息", template: "wathet" },
  question: { label: "疑问", template: "orange" },
};

const CONTENT_MAX = 2000;

/** 调用方链接按钮上限（2026-09-03 用户拍板放到 10：多仓一次提 10 个也全列） */
const LINK_BUTTON_MAX = 10;

/** 仅允许合法的 http:// / https:// 外链（过滤 javascript:、相对路径、畸形 URL 等） */
export const isSafeHttpUrl = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

/** 正文截断（飞书卡片 markdown 不宜过长） */
export const truncateShareContent = (
  content: string,
  max = CONTENT_MAX,
): string => {
  const t = content.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
};

/**
 * 构建需求群分享互动卡（纯函数、无副作用）。
 * 复用 bridge 卡片 schema 2.0 壳：header + markdown + 外链按钮 + footer。
 *
 * **kind=artifact 不渲染正文**（2026-07-27 用户拍板）：整份产物的正文改由紧跟其后的
 * md 文件消息承载，卡片只留身份信息（需求名 · action 标题 + 链接按钮 + 署名）。
 * 摘要既说不清内容又占版面，md 文件点开即看。message / question 是短内容、照旧进正文。
 */
export const buildShareCardJson = (opts: {
  requirementName: string;
  kind: ShareKind;
  title?: string;
  content: string;
  links?: ShareLink[];
  /** 已废弃：需求群内都知道工作项，不再渲染按钮，传了也会被忽略 */
  storyUrl?: string;
  senderName: string;
}): Record<string, unknown> => {
  const meta = KIND_META[opts.kind];
  const headerTitle = opts.title?.trim()
    ? `${opts.requirementName} · ${opts.title.trim()}`
    : opts.requirementName;
  const elements: unknown[] = [];
  if (opts.kind !== "artifact") {
    // kind 徽标：只在有正文时当正文上方的标签用。artifact 没正文了，
    // 再放一行「**产物**」就是跟 header subtitle 重复占版面
    elements.push({
      tag: "markdown",
      element_id: "md_kind",
      content: `**${meta.label}**`,
    });
    elements.push({
      tag: "markdown",
      element_id: "md_body",
      content: truncateShareContent(opts.content),
    });
  }

  const buttons: unknown[] = [];
  let btnIdx = 0;
  const pushLink = (label: string, url: string) => {
    const trimmed = url.trim();
    if (!isSafeHttpUrl(trimmed)) return;
    btnIdx += 1;
    buttons.push({
      tag: "button",
      element_id: `btn_l${btnIdx}`,
      text: { tag: "plain_text", content: label.slice(0, 20) || "链接" },
      type: "default",
      size: "medium",
      // 只给 default_url：pc/ios/android 是「分端覆盖」可选项，
      // 没有分端差异就省略，别塞空串（语义是「该端跳空链接」）
      behaviors: [{ type: "open_url", default_url: trimmed }],
    });
  };

  // 调用方给的链接按钮封顶：产物正文里可能挖出十几条 MR，全挂上卡片会糊成一片。
  // 2026-09-03 用户拍板：需求群内分享不再带「查看工作项」（群里人都知道是哪个需求）。
  for (const link of opts.links ?? []) {
    if (buttons.length >= LINK_BUTTON_MAX) break;
    pushLink(link.label || "链接", link.url);
  }
  if (buttons.length > 0) {
    // 分割线只在上方真有内容时加——artifact 卡没正文，开头顶一条 hr 是条孤零零的横线
    if (elements.length > 0) {
      elements.push({ tag: "hr", element_id: "hr_links" });
    }
    elements.push(...buttons);
  }

  elements.push({ tag: "hr", element_id: "hr_foot" });
  elements.push({
    tag: "markdown",
    element_id: "md_footer",
    content: `来自 ${opts.senderName} · Flowship`,
  });

  return {
    schema: "2.0",
    config: { ...CARD_BASE_CONFIG },
    header: {
      title: { tag: "plain_text", content: headerTitle.slice(0, 50) },
      template: meta.template,
      subtitle: { tag: "plain_text", content: meta.label },
    },
    body: { elements },
  };
};

/**
 * 本机用户展示名（卡片 footer 署名单一来源）。
 * 群答题卡等其它群内卡片复用它、别各自再拼一份署名。
 */
export const resolveShareSenderName = (): Promise<string> =>
  getDeps().resolveSenderName();

const resolveLocalSenderName = async (): Promise<string> => {
  const id = await fetchMyIdentity();
  if (id?.name) return id.name;
  // meegle 没登录时退 lark 侧本人姓名（auth status 自带、零 API）——
  // 这里要的是**人**的名字，别拿 bot 的应用名来冒充署名
  return (await getLarkLocalIdentity())?.userName?.trim() || "未知用户";
};

// ----------------- 整份产物的 md 文件 -----------------

/** md 文件名主体上限（中文按字计；留足余量避开文件系统 255 字节上限） */
const DOC_NAME_MAX = 60;

/**
 * 洗一段文件名素材：去不可见字符、路径分隔符 / 各平台保留符换成 `-`、压掉多余空白。
 * 需求名和 action 标题都是人写的自由文本，直接当文件名会拼出非法路径。
 */
const sanitizeDocNamePart = (raw: string): string =>
  raw
    // 换行 / tab 先压成空格（放在丢控制字符之前，否则「标题\n换行」会粘成一个词）
    .replace(/\s+/g, " ")
    .replace(/\p{C}/gu, "")
    .replace(/[\\/:*?"<>|]/g, "-")
    .trim()
    // 别拼出 `.xxx` 隐藏文件
    .replace(/^\.+/, "")
    .trim();

/**
 * 整份产物的 md 文件名——**群里显示的就是它**，所以要一眼看得出是哪个需求的哪一步。
 * 形如 `登录优化-方案 (Plan).md`；两段都洗不出内容时退 `产物.md`。
 */
export const buildShareDocFilename = (opts: {
  requirementName: string;
  title?: string;
}): string => {
  const base =
    [sanitizeDocNamePart(opts.requirementName), sanitizeDocNamePart(opts.title ?? "")]
      .filter(Boolean)
      .join("-")
      .slice(0, DOC_NAME_MAX)
      .trim() || "产物";
  return `${base}.md`;
};

// ----------------- 通用 @ -----------------

/** 邮箱格式检查（与 tester-notify 侧同口径） */
const asAtEmail = (raw: unknown): string => {
  if (typeof raw !== "string") return "";
  const v = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : "";
};

/** 卡片正文里的 @ 标签。飞书会把它渲染成 `@名字` 并推送，后面不要再拼名字。 */
export const atEmailTag = (email: string): string => `<at email=${email}></at>`;

type AtCandidate = { email: string; name?: string };

/**
 * 名字 → 邮箱（通用 @ 的公共解析，两阶段、每次现查、不落表）。
 *
 * - 传进来的就是邮箱：直接用，不查。
 * - 第一阶段：工作项角色成员（精确比名字；日常任务无工作项则跳过这一源）+ 本地注册表反查（精确比名字），命中唯一邮箱即收。
 * - 第二阶段：第一阶段没命中的名字，打包调一次 meegle `user search` 再比一轮。
 * - 精确才 @：一个名字对出 0 个邮箱 → not_found，对出 2+ 个 → ambiguous，一律不@、只报。
 * - 任何一步挂了（meegle 没登录 / 超时 / 注册表读不到）：当没命中处理，绝不抛、不挡发送。
 */
export const resolveShareAts = async (
  names: string[],
  story: Pick<ResolvedStory, "workItemId" | "projectKey"> | null,
): Promise<{ emails: string[]; notified: string[]; unresolved: ShareAtResult["unresolved"] }> => {
  const notified: string[] = [];
  const unresolved: ShareAtResult["unresolved"] = [];
  const byEmail = new Map<string, true>();
  const emails: string[] = [];
  const claim = (email: string, name: string): void => {
    notified.push(name);
    if (!byEmail.has(email)) {
      byEmail.set(email, true);
      emails.push(email);
    }
  };

  const seen = new Set<string>();
  const wanted: string[] = [];
  for (const raw of names ?? []) {
    const name = raw?.trim() ?? "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const direct = asAtEmail(name);
    if (direct) {
      claim(direct, name);
      continue;
    }
    wanted.push(name);
  }
  if (wanted.length === 0) return { emails, notified, unresolved };

  let roles: AtCandidate[] = [];
  // 日常任务没有工作项 = 没有角色成员可比：只靠本地注册表 + user search
  if (story) {
    try {
      roles = await getDeps().fetchRoleMembersFull(story.workItemId, story.projectKey);
    } catch {
      roles = [];
    }
  }
  let registry: GroupMemberRegistry | null = null;
  try {
    registry = await getDeps().readMemberRegistry();
  } catch {
    registry = null;
  }

  // 一个名字在三处来源里精确命中的邮箱（去重）。名字比精确相等，邮箱比小写。
  const collect = (
    want: string,
    extra: Record<string, { email: string; name?: string }> = {},
  ): string[] => {
    const out: string[] = [];
    for (const r of roles) {
      if (r.name?.trim() === want || asAtEmail(r.email) === want.toLowerCase()) {
        const e = asAtEmail(r.email);
        if (e) out.push(e);
      }
    }
    if (registry) {
      for (const [email, entry] of Object.entries(registry.members)) {
        if (entry.name?.trim() === want) {
          const e = asAtEmail(email);
          if (e) out.push(e);
        }
      }
    }
    for (const v of Object.values(extra)) {
      if (v.name?.trim() === want || asAtEmail(v.email) === want.toLowerCase()) {
        const e = asAtEmail(v.email);
        if (e) out.push(e);
      }
    }
    return [...new Set(out)];
  };

  const pending: string[] = [];
  for (const want of wanted) {
    const hits = collect(want);
    if (hits.length === 1) claim(hits[0]!, want);
    else if (hits.length > 1) unresolved.push({ name: want, reason: "ambiguous" });
    else pending.push(want);
  }
  if (pending.length > 0) {
    // meegle `--user-keys` 单次最多收 20 个：超了切片串调再合并（通用 at 一次 @ 几十人撞得上）。
    // 片级 try：某片挂了只丢该片、其余照用（全丢比半丢更难排）。
    let searched: Record<string, { email: string; name?: string }> = {};
    for (let i = 0; i < pending.length; i += 20) {
      try {
        const part = await getDeps().parseSearchMap(
          await getDeps().searchUsers(pending.slice(i, i + 20)),
        );
        searched = { ...searched, ...part };
      } catch {
        /* 该片丢掉，继续下一片 */
      }
    }
    for (const want of pending) {
      const hits = collect(want, searched);
      if (hits.length === 1) claim(hits[0]!, want);
      else if (hits.length > 1) unresolved.push({ name: want, reason: "ambiguous" });
      else unresolved.push({ name: want, reason: "not_found" });
    }
  }
  return { emails, notified, unresolved };
};

// ----------------- 分享闭环 -----------------

const parseShareKind = (raw: ShareToGroupInput["kind"]): ShareKind => {
  const kind = raw ?? "message";
  if (kind === "artifact" || kind === "message" || kind === "question") {
    return kind;
  }
  throw new FeishuGroupError(
    "invalid_input",
    "kind 必须是 artifact / message / question",
  );
};

/** 发送失败按错误码事后判定「bot 不在群」（发卡片失败时调用） */
const rethrowIfBotNotInGroup = async (
  sendErr: unknown,
  chatId: string,
): Promise<never> => {
  if (isBotNotInGroupSendError(sendErr)) {
    const botLabel = await resolveBotDisplayLabel();
    throw new FeishuGroupError(
      "bot_not_in_group",
      `群里还没有你的机器人「${botLabel}」，在群设置里添加一次即可`,
      { botLabel, chatId },
    );
  }
  throw sendErr;
};

/**
 * 发卡片那一步的错误里，本身就说明「飞书明确拒收、没落群」的错误码：bot 不在群（230002）、权限不足（API 返回了权限违规 / 控制台链接）、
 * bot 没登录。其余的发送期错误（lark-cli 超时、回执丢了、`lark_error`）结果不明，见 {@link FeishuGroupError.maybeDelivered}。
 * 这张表按**映射之后**的错误码判；按**原始错误**能证明没落群的另见 {@link provesNotDelivered}。
 *
 * ⚠️ `lark_not_authed` 在这里是**有条件**的（第 41 轮评审 (c)）：只有错误本身就是拒收（措辞明说没登录 / 带权限违规字段）才算；
 * 仅凭**事后**查 auth status 判出来的（{@link probeOnlyNotAuthedErrors}）证明不了发送那一刻的事，经 {@link isSendRefusal} 剔除、按结果不明。
 */
const SEND_REFUSED_CODES: ReadonlySet<FeishuGroupError["code"]> = new Set(["bot_not_in_group", "lark_permission", "lark_not_authed"]);

/** 映射之后的错误是不是「飞书明确拒收、没落群」：码在 {@link SEND_REFUSED_CODES} 里，且不是「`lark_not_authed` 全靠事后探测」的那一种 */
const isSendRefusal = (mapped: FeishuGroupError): boolean =>
  SEND_REFUSED_CODES.has(mapped.code) && !probeOnlyNotAuthedErrors.has(mapped);

/**
 * 飞书「发送消息」接口对请求体本身的明确拒收码：HTTP 400 的请求校验失败，消息一条都没创建
 *（官方错误码表 https://open.feishu.cn/document/server-docs/im-v1/message/create ，响应体 `code` 非 0 = 失败）。
 * - `230025`：消息体长度超出限制（文本 150 KB / 卡片·富文本 30 KB）。
 *
 * 刻意只收这一个（第 40 轮评审 P3-2 点名的）：同一张表里同样是拒收的码（230001 参数错 / 230020 限流 / 230022 敏感内容 / 230099 卡片内容创建失败…）
 * 这次没被点名、也没有真机样例，先不收——宁可挡住一次重调，也不双 @；要收时在这里加一行并补用例。
 * **不能**一刀切成「带业务码的错 = 拒收」：同一张表里的 230049「消息正在发送中」是同 uuid 的请求撞上了在途那条，消息很可能马上就落群。
 * 默认路径下发消息一步只带 card_id（几十字节），正常不会触发 230025；它更可能出现在别的 sendCard 实现里，或将来改成直接带整卡 JSON 发送之后。
 * 这里不把话说满：飞书服务端会不会按「card_id 展开后的卡片」去校验体积，仓库里没有真机样例——收着它是兜底，不是断言默认实现今天遇不到。
 */
const SEND_REJECTED_LARK_CODES: ReadonlySet<string> = new Set(["230025"]);

/**
 * 发卡片那一步（`sendCard`）抛的错，能不能**证明**消息没落群（第 40 轮评审 P3-2）：
 * ① 出在默认 sendCard 的「建卡实体」阶段（{@link isCardCreateStageError}）：建卡只产出 card_id、不往群里落消息——lark-cli 超时 / 飞书拒收 /
 *    win32 命令行预检（`ARGV_TOO_LONG`）/ 回包缺 card_id …都算；
 * ② 飞书发消息接口的明确拒收码（{@link SEND_REJECTED_LARK_CODES}）。
 * 证明不了的（发消息那一步的 lark-cli 超时 / 回包丢了 / 缺 message_id / 认不出的业务码 / 别的 sendCard 实现抛的、没带阶段记号的错）一律保守按结果不明。
 */
const provesNotDelivered = (sendErr: unknown): boolean =>
  isCardCreateStageError(sendErr) ||
  (sendErr instanceof LarkApiError && SEND_REJECTED_LARK_CODES.has(String(sendErr.code)));

/**
 * ensure → 发卡片到需求群（`kind=artifact` 再紧跟一条 md 文件装全文）；发送失败按错误码事后判定「bot 不在群」。
 *
 * `opts.allowCreate: false` = 只往已有的群发、没群直接抛 `no_group`（播报 / 提测 @）。
 * `opts.verifyOwnerMembership: true` = 显式分享专用，复用已绑定群前先确认
 * 「本人还在这个群里」，死绑定直接抛 `owner_not_in_group` / `group_unreachable`。
 *
 * 返回 { chatId, messageId, created, docMessageId? }。
 */
export const shareToRequirementGroup = async (
  task: Task,
  input: ShareToGroupInput,
  opts: EnsureGroupOptions = {},
): Promise<ShareToGroupResult> => {
  const content = (input.content ?? "").trim();
  if (!content) {
    throw new FeishuGroupError("invalid_input", "分享内容不能为空");
  }

  // 发消息那一步是否可能已经开始：之后的错误结果不明（卡片可能已落群），之前的一定没发出去——抛出的错误按它标 `maybeDelivered`。
  // 一进 sendCard 就先按「可能已开始」记（注入的 sendCard 是黑盒，认不出内部走到哪一步）；它抛的错若能证明没落群（见 provesNotDelivered）再改回 false。
  let sendStarted = false;
  try {
    // allowCreate 原样透传——自动播报 / 提测 @ 靠它拿到「贴着 createChat 的那道闸」
    const ensured = await ensureRequirementGroup(task, opts);

    const cardKind = parseShareKind(input.kind);
    const story = await resolveOptionalTaskStory(task);
    let requirementName = task.title;
    // 日常任务没有工作项：需求名就是任务标题
    if (story) {
      try {
        const workitemName = await getDeps().fetchWorkitemName(
          story.workItemId,
          story.projectKey,
        );
        if (workitemName?.trim()) requirementName = workitemName.trim();
      } catch {
        /* 标题用 task.title 兜底 */
      }
    }

    const senderName = await getDeps().resolveSenderName();
    // 通用 @：只在有正文的卡片上拼标签；artifact 无正文渲染不出来，如实报 unsupported
    const atNames = [...new Set((input.at ?? []).map((n) => n?.trim()).filter(Boolean))];
    let atResult: ShareAtResult | undefined;
    let cardContent = content;
    if (atNames.length > 0) {
      if (cardKind === "artifact") {
        atResult = {
          notified: [],
          unresolved: atNames.map((name) => ({ name, reason: "unsupported" as const })),
        };
      } else {
        const resolved = await resolveShareAts(atNames, story);
        atResult = { notified: resolved.notified, unresolved: resolved.unresolved };
        if (resolved.emails.length > 0) {
          cardContent = `${resolved.emails.map(atEmailTag).join(" ")}\n${content}`;
        }
      }
    }
    const card = buildShareCardJson({
      requirementName,
      kind: cardKind,
      title: input.title,
      content: cardContent,
      links: input.links,
      senderName,
    });

    // 建群人本次 create 时本机 bot 已自动入群；后来者的 bot 可能还没被拉进群。
    // 事前查群成员在免审权限下不可行（member_id_type 不收 app_id + 缺 scope）→
    // 直接发、失败按错误码判「bot 不在群」，带准确 bot 名让用户手动加一次，
    // 前端按 code=bot_not_in_group 弹引导弹窗（名称一键复制 + 加完重试发送）。
    let sent;
    try {
      sendStarted = true;
      sent = await getDeps().sendCard(ensured.chatId, card);
    } catch (sendErr) {
      // 建卡那一步就失败 / 飞书对请求体的明确拒收：能证明没落群，不算「发消息已经开始」（第 40 轮评审 P3-2；此前一进 sendCard 就一律算）
      if (provesNotDelivered(sendErr)) sendStarted = false;
      return await rethrowIfBotNotInGroup(sendErr, ensured.chatId);
    }

    // 整份产物：卡片只是索引、正文全在这条 md 文件消息里（不截断）
    const docMessageId =
      cardKind === "artifact"
        ? await sendShareDoc(ensured.chatId, requirementName, input.title, content)
        : undefined;

    return {
      chatId: ensured.chatId,
      messageId: sent.message_id,
      created: ensured.created,
      source: ensured.source,
      // 回执带群名：用户一眼能看出「发到哪个群了」——这条本身就能让发错群暴露出来
      ...(ensured.chatName ? { chatName: ensured.chatName } : {}),
      ...(ensured.membershipUnknown ? { membershipUnknown: true } : {}),
      ...(docMessageId ? { docMessageId } : {}),
      ...(atResult ? { at: atResult } : {}),
    };
  } catch (err) {
    const mapped = await mapExternalError(err);
    mapped.maybeDelivered = sendStarted && !isSendRefusal(mapped);
    throw mapped;
  }
};

/**
 * 发整份产物的 md 文件；**绝不抛**——卡片已经发出去了，文件挂了只是「少一份附件」，
 * 不该把整次分享判失败（用户会以为没发、重复点，群里就攒出一堆重复卡）。
 * 失败留一条 warn 日志，前端按 `docMessageId` 缺失也能看出来。
 */
const sendShareDoc = async (
  chatId: string,
  requirementName: string,
  title: string | undefined,
  content: string,
): Promise<string | undefined> => {
  const filename = buildShareDocFilename({ requirementName, title });
  try {
    const sent = await getDeps().sendDoc(chatId, filename, content);
    return sent.message_id;
  } catch (err) {
    getDeps().warn(
      `完整产物发送失败（卡片已发出、不影响本次分享）file=${filename}：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return undefined;
  }
};
