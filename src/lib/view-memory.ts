/**
 * 视图记忆（v1.1.x、用户拍板「切走再切回要记住」）——轻量记忆点的单一收口。
 *
 * 三档存储、按「该记多久」选：
 * - sessionStorage：最后浏览的对话 / 输入草稿 / 看板时间范围——重启 app 即忘（符合预期、
 *   不产生陈旧状态）；Electron 单窗口、session 生命周期 = app 生命周期
 * - localStorage：输入条拖过的高度 / 侧栏分组折叠与置顶序 / 推进弹窗「高级选项」是否展开——用户的全局偏好、跨重启保留
 * - 模块级内存 Map：输入条附件快照（图 File 对象不可序列化、也不进配额）——
 *   SPA 路由切换组件会卸载、但模块常驻；reload 即忘无妨
 */

// SSR / 存储被禁时兜底 null（客户端组件在 server 也会跑一遍首渲）
const ss = (): Storage | null => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

// sessionStorage 写入兜底：配额满 / 存储被禁时 setItem / removeItem 会抛（saveDraft 每次按键都调，
// 抛出去会把输入框 / effect 带崩）。记忆点丢了无妨、不能影响主流程，统一吞掉
const ssSet = (key: string, value: string): void => {
  try {
    ss()?.setItem(key, value);
  } catch {
    /* 配额满 / 存储被禁：记忆丢了无妨 */
  }
};
const ssRemove = (key: string): void => {
  try {
    ss()?.removeItem(key);
  } catch {
    /* 同上 */
  }
};

// ---------- 最后浏览的对话（胶囊切回「对话」时优先落它、不是最近活跃那条） ----------

const LAST_CHAT_KEY = "flowship:last-chat-id";

/** 记住「最后浏览的对话」task id；切到胶囊其它页再切回时优先落它 */
export const rememberLastChat = (taskId: string) => {
  ssSet(LAST_CHAT_KEY, taskId);
};

/** 读回最后浏览的对话 task id；没记过或存储不可用返回 null */
export const getLastChatId = (): string | null =>
  ss()?.getItem(LAST_CHAT_KEY) ?? null;

// ---------- 最后浏览的工作台视图（胶囊切回「工作台」时恢复它：任务 or 甘特） ----------

const LAST_WORK_KEY = "flowship:last-work-id";
const LAST_WORK_KIND_KEY = "flowship:last-work-kind";

/** 记住「最后浏览的工作台任务」task id；切到对话再切回时按 kind 决定回任务还是甘特 */
export const rememberLastWork = (taskId: string) => {
  ssSet(LAST_WORK_KEY, taskId);
  ssSet(LAST_WORK_KIND_KEY, "task");
};

/** 记住「最后停在甘特」；切到对话再切回时回到甘特、而不是被拽到老任务 */
export const rememberWorkBoard = () => {
  ssSet(LAST_WORK_KIND_KEY, "board");
};

/** 读回最后浏览的工作台任务 task id；没记过或存储不可用返回 null */
export const getLastWorkId = (): string | null =>
  ss()?.getItem(LAST_WORK_KEY) ?? null;

/** 读回上次离开工作台时是在任务还是甘特；没记过返回 null（首进按甘特） */
export const getLastWorkKind = (): "board" | "task" | null => {
  const v = ss()?.getItem(LAST_WORK_KIND_KEY);
  return v === "board" || v === "task" ? v : null;
};

/**
 * 清掉工作台任务记忆、退回看板（删任务时调）。
 * 不清的话：下次点工作台胶囊、`loaded=false` 会乐观跳到已删 id，
 * 详情页闪一下空态才回甘特——多余的一跳。
 */
export const clearLastWork = () => {
  ssRemove(LAST_WORK_KEY);
  ssSet(LAST_WORK_KIND_KEY, "board");
};

// ---------- 输入草稿（按 task 记、发送后清；打了半段切页不丢） ----------

// scope 区分同一 task 的多个输入位（chat 事件流输入岛 / 任务「跟 AI 说」条 / ask 答题卡单题）
// 只有「常驻输入位」才留草稿——弹窗关掉就该清空、不进这套。
// "ask"：ask_user 内联答题卡是事件流（虚拟列表）里的一项，上滚离开视口会被卸载、
//   组件 state 全丢；它的 id 是 `${taskId}:${askId}:${questionId}`（见 lib/ask-draft），
//   提交成功 / ask 作废后由 ask-draft 的 clear / prune 清掉，不会无限堆积。
// "edit"：chat 用户消息「原地编辑」里的图片（同样住在虚拟列表行里、滚出视口就卸载）。
//   只用附件快照这一半（正文草稿走 useRowViewState）；id 是 `${taskId}:${eventId}`（见 lib/user-edit-images），
//   取消 / 发送后由 clearUserEditImages 清掉。
export type DraftScope = "reply" | "talk" | "ask" | "edit";

const draftKey = (scope: DraftScope, taskId: string) =>
  `flowship:draft:${scope}:${taskId}`;

/** 读指定 scope + task 的输入草稿；无草稿返回空串 */
export const loadDraft = (scope: DraftScope, taskId: string): string =>
  ss()?.getItem(draftKey(scope, taskId)) ?? "";

/** 保存输入草稿；text 为空串时删除该草稿位（发送后清） */
export const saveDraft = (scope: DraftScope, taskId: string, text: string) => {
  if (text) ssSet(draftKey(scope, taskId), text);
  else ssRemove(draftKey(scope, taskId));
};

// ---------- 输入条「页面元素」卡片（拾取结果、切页/切任务不丢） ----------
//
// 拾取结果在输入框里是一张张卡片、不是正文（见 lib/pick-blocks），所以不进上面的正文草稿；
// 每张是一段几千字符以内的纯文本，和正文草稿同档：sessionStorage、同 scope + task 隔离、重启 app 即忘。
// 存成一个 JSON 数组；读到脏数据（被改坏 / 旧版本）一律当没有，不抛。

const draftPicksKey = (scope: DraftScope, taskId: string) =>
  `flowship:draft-picks:${scope}:${taskId}`;

/** 读指定 scope + task 挂着的页面元素卡片原文；没有 / 脏数据返回空数组 */
export const loadDraftPicks = (scope: DraftScope, taskId: string): string[] => {
  const raw = ss()?.getItem(draftPicksKey(scope, taskId));
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
};

/** 保存页面元素卡片；空数组 = 删除该位（发送后 / 全部移除后清） */
export const saveDraftPicks = (scope: DraftScope, taskId: string, blocks: readonly string[]) => {
  if (blocks.length > 0) ssSet(draftPicksKey(scope, taskId), JSON.stringify(blocks));
  else ssRemove(draftPicksKey(scope, taskId));
};

// ---------- 输入条附件快照（图 + 路径、切页/切任务不丢） ----------
//
// 为什么不用 sessionStorage：图附件是 File / base64 dataUrl（单图 10MB、上限 6 张），
// 序列化进 storage 必爆 5MB 配额；File 对象根本不可序列化。模块级内存 Map 跟
// 模块级内存同策略：SPA 切页组件卸载但模块常驻、回来照样在；reload 即忘（正文不受影响、
// 仍走上面的 sessionStorage）。key 按 scope + task 隔离——A 任务的图绝不串进 B。

export interface SnapshotImage {
  id: string;
  // 只存裸 base64 + mime：dataUrl 用时现拼（`data:${mime};base64,${data}`），
  // 不存双份——6 张×10MB×20 快照的最坏内存直接翻倍（v1.9.13 review P0）。
  data: string;
  mimeType: string;
  filename: string;
}

export interface ComposerAttachmentSnapshot {
  images: SnapshotImage[];
  paths: string[];
}

// 防无限膨胀：个数 + 字节双 cap（base64 按字符≈字节估，路径同理）。
// 20 个是“切页/切任务记一个”的经验值；100MB 兜底病态大图（6 张×10MB 全满也只占一小半）。
const ATTACH_SNAP_COUNT_CAP = 20;
let attachSnapBytesCap = 100 * 1024 * 1024;

// key = 输入位：key 里已有 scope + taskId，不再另拼前缀
const attachmentSnapshots = new Map<string, ComposerAttachmentSnapshot>();

const attachSnapKey = (scope: DraftScope, id: string): string =>
  `${scope}:${id}`;

const attachmentSnapBytes = (snap: ComposerAttachmentSnapshot): number =>
  snap.images.reduce((n, im) => n + im.data.length, 0) +
  snap.paths.reduce((n, p) => n + p.length, 0);

/** 测试专用：调字节 cap（默认 100MB，单测里调小验淘汰逻辑） */
export const __setAttachmentSnapBytesCapForTests = (bytes: number): void => {
  attachSnapBytesCap = bytes;
};

// 淘汰最老的，直到个数/字节都达标；protectKey（刚写入的）永远不被挤掉
// （单条超 cap 的极端情况就留着它、不死循环）
const evictAttachmentSnapshots = (protectKey: string): void => {
  const totalBytes = (): number => {
    let n = 0;
    for (const snap of attachmentSnapshots.values()) n += attachmentSnapBytes(snap);
    return n;
  };
  while (attachmentSnapshots.size > ATTACH_SNAP_COUNT_CAP) {
    const oldest = attachmentSnapshots.keys().next().value;
    if (oldest === undefined || oldest === protectKey) break;
    attachmentSnapshots.delete(oldest);
  }
  while (totalBytes() > attachSnapBytesCap) {
    const oldest = attachmentSnapshots.keys().next().value;
    if (oldest === undefined || oldest === protectKey) break;
    attachmentSnapshots.delete(oldest);
  }
};

/**
 * 原子更新附件快照（图和路径两边都走它，不要各自 load+save）。
 *
 * 背景：addFiles 读文件（async）和 picker 选路径（~1s）都会跨 await，
 * 两边各读一份旧值再全量 save，后写的会把先写的吃掉。这里 updater 在同步临界区里
 * 跑（单线程、无 await 可插队），天然原子。
 *
 * 空即删：updater 返回空快照（图和路径都没了）时直接删条目、不存空占位——
 * 否则 restore() 每次切任务都会给无附件的任务建空条目，连逛 20 个空任务就把
 * 有图的挤出 cap；删到最后一张/一条同理。rich.reset 照常调 clear，不受影响。
 */
export const updateAttachmentSnapshot = (
  scope: DraftScope,
  id: string,
  updater: (
    prev: ComposerAttachmentSnapshot | undefined,
  ) => ComposerAttachmentSnapshot,
): void => {
  const key = attachSnapKey(scope, id);
  const next = updater(attachmentSnapshots.get(key));
  if (next.images.length === 0 && next.paths.length === 0) {
    attachmentSnapshots.delete(key);
    return;
  }
  // 删了重插 = 顶到最新（LRU 语义：刚动过的最后被淘汰）
  attachmentSnapshots.delete(key);
  attachmentSnapshots.set(key, next);
  evictAttachmentSnapshots(key);
};

/** 存输入条附件快照（每次增删图/路径都直写；发送成功后由调用方 clear） */
export const saveAttachmentSnapshot = (
  scope: DraftScope,
  id: string,
  snap: ComposerAttachmentSnapshot,
): void => {
  updateAttachmentSnapshot(scope, id, () => snap);
};

/** 读输入条附件快照；没记过返回 undefined */
export const loadAttachmentSnapshot = (
  scope: DraftScope,
  id: string,
): ComposerAttachmentSnapshot | undefined =>
  attachmentSnapshots.get(attachSnapKey(scope, id));

/** 清输入条附件快照（发送成功后调；切任务/切页不调——回来还要） */
export const clearAttachmentSnapshot = (
  scope: DraftScope,
  id: string,
): void => {
  attachmentSnapshots.delete(attachSnapKey(scope, id));
};

/**
 * 判断某会话输入位是否已有未发送的本地草稿（正文 / 页面元素卡片 / 图片或路径附件）。
 * 新建对话复用空草稿前必须检查，防止把用户已输入的草稿当作空白会话复用（13b）。
 */
export const hasUnsentComposerDraft = (
  scope: DraftScope,
  taskId: string,
): boolean => {
  if (loadDraft(scope, taskId).trim().length > 0) return true;
  if (loadDraftPicks(scope, taskId).length > 0) return true;
  const snap = loadAttachmentSnapshot(scope, taskId);
  if (snap && (snap.images.length > 0 || snap.paths.length > 0)) return true;
  return false;
};

/**
 * 判断某张答题卡（taskId + askId）是否已有用户填写/勾选过的草稿（任意一题选了选项、写了文字或贴了图）。
 * 用于 06e：用户填了一半答题卡却在底部输入框直接发消息时，弹出跳过确认。
 */
export const hasAskDraftWhere = (match: (id: string) => boolean): boolean => {
  const s = ss();
  if (s) {
    const prefix = draftKey("ask", "");
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k && k.startsWith(prefix) && match(k.slice(prefix.length))) {
        if ((s.getItem(k) ?? "").trim().length > 0) return true;
      }
    }
  }
  const snapPrefix = attachSnapKey("ask", "");
  for (const [key, snap] of attachmentSnapshots.entries()) {
    if (
      key.startsWith(snapPrefix) &&
      match(key.slice(snapPrefix.length)) &&
      (snap.images.length > 0 || snap.paths.length > 0)
    ) {
      return true;
    }
  }
  for (const [id, choice] of askChoices.entries()) {
    if (match(id) && (choice.optionId || choice.otherMode)) return true;
  }
  return false;
};

// ---------- ask 答题卡草稿（单题选择态 + 按条件整体清理） ----------
//
// 答题卡每题的「正文 + 图」直接复用上面的通用草稿（scope = "ask"）：正文进 sessionStorage、
// 图进附件快照 Map。这里只补两样通用草稿没有的：
//  1. 选择态（选了哪个选项 / 是否切到「自定义回答」）——体量极小、跟图一样放模块级内存 Map
//  2. 按 id 谓词批量清理——提交成功 / ask 作废时一次清掉某张卡（或某任务名下过期的卡）的全部草稿

/** 答题卡单题的选择态；`optionId` 缺省 = 没选固定选项 */
export interface AskChoiceDraft {
  optionId?: string;
  otherMode: boolean;
}

const askChoices = new Map<string, AskChoiceDraft>();

/** 读单题选择态（id = `${taskId}:${askId}:${questionId}`）；没记过返回 undefined */
export const loadAskChoice = (id: string): AskChoiceDraft | undefined =>
  askChoices.get(id);

/** 存单题选择态（点选项 / 切自定义回答时直写） */
export const saveAskChoice = (id: string, choice: AskChoiceDraft): void => {
  askChoices.set(id, choice);
};

/**
 * 清掉所有满足 `match(id)` 的答题卡草稿：正文（sessionStorage）+ 图快照 + 选择态。
 * id 是 scope="ask" 下的草稿 id（不含 scope 前缀）。
 */
export const clearAskDraftsWhere = (match: (id: string) => boolean): void => {
  const s = ss();
  if (s) {
    const prefix = draftKey("ask", "");
    // 先收集再删：边遍历边删会让 key(i) 下标错位
    const doomed: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k && k.startsWith(prefix) && match(k.slice(prefix.length))) {
        doomed.push(k);
      }
    }
    for (const k of doomed) s.removeItem(k);
  }
  const snapPrefix = attachSnapKey("ask", "");
  for (const key of [...attachmentSnapshots.keys()]) {
    if (key.startsWith(snapPrefix) && match(key.slice(snapPrefix.length))) {
      attachmentSnapshots.delete(key);
    }
  }
  for (const id of [...askChoices.keys()]) {
    if (match(id)) askChoices.delete(id);
  }
};

// 事件流滚动位置**不再记忆**（2026-10-17 用户拍板「切换对话后始终定位到最后一条 / 底部」）：
// 进入对话一律落底并处于「跟随最新」，见 event-stream.tsx 的初始定位。别在这里把它加回来。

// ---------- 任务已读（「待确认」已读即清、用户拍板） ----------
//
// 交卷后侧栏标「待确认」、但用户**点进去看过**之后这个状态就该清掉（否则常亮 = 没信号）。
// localStorage（跨重启保留、丢了会重新全亮很烦）：{ [taskId]: 最后打开详情的时间戳 }。
// 判定在消费方：seenAt >= task.updatedAt = 已读（交卷后没再有新动静）。

const SEEN_KEY = "flowship:task-seen";
// 防无限膨胀：只保留最近 300 个任务的记录
const SEEN_CAP = 300;

// 模块级内存缓存：侧栏每行都问一次 getTaskSeenAt，原先每次都整份 JSON.parse（行数 × 任务数 次解析）。
// 写入（markTaskSeen）同步更新；别的窗口 / 标签写了同一份 localStorage 时靠 storage 事件失效。
// 没有 window / localStorage（SSR、测试）或读盘失败时不缓存（返回 {}、下次再试），不抛。
let seenCache: Record<string, number> | null = null;
let seenInvalidationBound = false;

const bindSeenInvalidation = () => {
  if (seenInvalidationBound) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  seenInvalidationBound = true;
  window.addEventListener("storage", (e: StorageEvent) => {
    // key === null：别处 clear() 了整个 localStorage
    if (e.key === null || e.key === SEEN_KEY) seenCache = null;
  });
};

/** 直读 localStorage 并解析（不经缓存）；读盘 / 解析失败或不是对象时返回 null */
const readSeenMapFromStorage = (): Record<string, number> | null => {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
};

// 纯读路径走缓存；写路径（markTaskSeen）不能信缓存，见下。读不到（null）时返回 {} 且不缓存、下次再试
const readSeenMap = (): Record<string, number> => {
  if (seenCache) return seenCache;
  const out = readSeenMapFromStorage();
  if (!out) return {};
  bindSeenInvalidation();
  seenCache = out;
  return out;
};

/** 标记任务详情已被打开（写入当前时间戳，超容量按最老裁剪） */
export const markTaskSeen = (taskId: string) => {
  try {
    // 写前先重新读盘再合并：缓存可能是旧的（别的窗口 / 标签刚写过、storage 事件还没到或没触发），
    // 用缓存做「读-改-写」会把对方这次的更新覆盖掉。缓存只服务纯读路径
    const map = readSeenMapFromStorage() ?? {};
    map[taskId] = Date.now();
    const ids = Object.keys(map);
    if (ids.length > SEEN_CAP) {
      // 按时间升序裁掉最老的（早被删的任务记录自然被挤出去）
      ids
        .sort((a, b) => map[a] - map[b])
        .slice(0, ids.length - SEEN_CAP)
        .forEach((id) => delete map[id]);
    }
    localStorage.setItem(SEEN_KEY, JSON.stringify(map));
    // 写盘成功才更新缓存：写失败（配额 / 存储被禁）时缓存仍等于盘上内容、与改前一致
    seenCache = map;
    bindSeenInvalidation();
  } catch {
    /* 存储被禁忽略 */
  }
};

/** 读任务最后被打开的时间戳；从未打开过返回 0 */
export const getTaskSeenAt = (taskId: string): number =>
  readSeenMap()[taskId] ?? 0;

// ---------- 输入条拖过的高度（全局偏好、跨任务共用） ----------

const BOX_HEIGHT_KEY = "flowship:talk-box-height";

/** 读用户拖过的输入条高度；没存过或值非法返回 null */
export const loadBoxHeight = (): number | null => {
  try {
    const v = Number(localStorage.getItem(BOX_HEIGHT_KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
};

/** 保存输入条拖动后的高度（四舍五入取整） */
export const saveBoxHeight = (h: number) => {
  try {
    localStorage.setItem(BOX_HEIGHT_KEY, String(Math.round(h)));
  } catch {
    /* 存储被禁忽略 */
  }
};

// ---------- 提问时间线：是否显示「定时触发」项（全局偏好、跨任务共用；默认不显示） ----------

const OUTLINE_SHOW_SCHEDULE_KEY = "flowship:outline-show-schedule";

export const loadOutlineShowSchedule = (): boolean => {
  try {
    return localStorage.getItem(OUTLINE_SHOW_SCHEDULE_KEY) === "1";
  } catch {
    return false;
  }
};

export const saveOutlineShowSchedule = (on: boolean) => {
  try {
    localStorage.setItem(OUTLINE_SHOW_SCHEDULE_KEY, on ? "1" : "0");
  } catch {
    /* 存储被禁忽略 */
  }
};

// ---------- 推进弹窗「高级选项」折叠区是否展开（全局偏好、跨任务共用；默认收起） ----------

const ADVANCE_ADVANCED_OPEN_KEY = "flowship:advance-advanced-open";

/** 读推进弹窗高级区上次的开合；没存过 / 存储不可用都按「收起」 */
export const loadAdvanceAdvancedOpen = (): boolean => {
  try {
    return localStorage.getItem(ADVANCE_ADVANCED_OPEN_KEY) === "1";
  } catch {
    return false;
  }
};

/** 保存推进弹窗高级区的开合（用户亲手点触发器时才写；自动强制展开不落盘） */
export const saveAdvanceAdvancedOpen = (open: boolean) => {
  try {
    localStorage.setItem(ADVANCE_ADVANCED_OPEN_KEY, open ? "1" : "0");
  } catch {
    /* 存储被禁忽略 */
  }
};

// ---------- 看板时间范围（会话级：改过区间切页不重置、重启回默认防陈旧日期） ----------

const BOARD_RANGE_KEY = "flowship:board-range";

/** 读看板时间范围；没存过或数据非法（from > to / 类型不对）返回 null */
export const loadBoardRange = (): { from: number; to: number } | null => {
  try {
    const raw = ss()?.getItem(BOARD_RANGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { from?: unknown; to?: unknown };
    if (
      typeof parsed.from === "number" &&
      typeof parsed.to === "number" &&
      parsed.from <= parsed.to
    ) {
      return { from: parsed.from, to: parsed.to };
    }
    return null;
  } catch {
    return null;
  }
};

/** 保存看板时间范围（会话级，重启后回默认防陈旧日期） */
export const saveBoardRange = (range: { from: number; to: number }) => {
  ssSet(BOARD_RANGE_KEY, JSON.stringify(range));
};

// ---------- 侧栏 chat 分组视图（跨重启保留、localStorage） ----------
//
// 对标 grok Dashboard 的 pin reorder / 折叠态——不进 task meta，避免污染业务数据。
// 分组轴固定按仓（不再记「按状态」模式）。

const SIDEBAR_COLLAPSED_KEY = "flowship:sidebar-collapsed-groups";
const SIDEBAR_PINNED_ORDER_KEY = "flowship:sidebar-pinned-order";

/** 折叠中的组 key 集合（repo:… / unbound；置顶一般不折叠但仍可记） */
export const loadSidebarCollapsedGroups = (): Set<string> => {
  try {
    const raw = JSON.parse(
      localStorage.getItem(SIDEBAR_COLLAPSED_KEY) ?? "[]",
    ) as unknown;
    if (!Array.isArray(raw)) return new Set();
    return new Set(
      raw.filter((x): x is string => typeof x === "string" && x.length > 0),
    );
  } catch {
    return new Set();
  }
};

/** 保存折叠中的侧栏分组 key 集合（覆盖写） */
export const saveSidebarCollapsedGroups = (keys: Iterable<string>) => {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, JSON.stringify([...keys]));
  } catch {
    /* 存储被禁忽略 */
  }
};

/** 置顶区手动序（task id 数组）；未出现的 pinned 追加到末尾 */
export const loadSidebarPinnedOrder = (): string[] => {
  try {
    const raw = JSON.parse(
      localStorage.getItem(SIDEBAR_PINNED_ORDER_KEY) ?? "[]",
    ) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
};

/** 保存置顶区手动顺序（整体覆盖）；未出现的 pinned 由消费方追加末尾 */
export const saveSidebarPinnedOrder = (ids: readonly string[]) => {
  try {
    localStorage.setItem(SIDEBAR_PINNED_ORDER_KEY, JSON.stringify([...ids]));
  } catch {
    /* 存储被禁忽略 */
  }
};

// ---------- 对话侧栏粘性序（跨重启保留） ----------
//
// 不跟 meta.updatedAt 走：agent 流式每 5s 节流 bump 一次，并行对话会整组对跳。
// 粘性序只在新建 / 用户发送时往前顶。侧栏订阅事件刷新，不靠轮询。

const SIDEBAR_CHAT_ORDER_KEY = "flowship:sidebar-chat-order";

/** 同页 promote 后派发，驱动侧栏重读 localStorage */
export const SIDEBAR_CHAT_ORDER_EVENT = "flowship:sidebar-chat-order";

/** 对话侧栏粘性 id 序（靠前的组 / 行在上） */
export const loadSidebarChatOrder = (): string[] => {
  try {
    const raw = JSON.parse(
      localStorage.getItem(SIDEBAR_CHAT_ORDER_KEY) ?? "[]",
    ) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
};

/** 保存对话侧栏粘性序（整体覆盖） */
export const saveSidebarChatOrder = (ids: readonly string[]) => {
  try {
    localStorage.setItem(SIDEBAR_CHAT_ORDER_KEY, JSON.stringify([...ids]));
  } catch {
    /* 存储被禁忽略 */
  }
};

/** 用户发送 / 新建：把这条对话顶到粘性序最前，侧栏组也会跟着上来 */
export const promoteSidebarChat = (id: string): void => {
  const tid = id.trim();
  if (!tid) return;
  const prev = loadSidebarChatOrder();
  if (prev[0] === tid) return;
  saveSidebarChatOrder([tid, ...prev.filter((x) => x !== tid)]);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(SIDEBAR_CHAT_ORDER_EVENT));
};
