/**
 * 地址栏记忆的交互流程（无 React、可在 node 里测）：联想何时出现、「清除浏览历史」的确认 → 执行流程。
 * 副作用（弹确认框 / 请求 / toast）全由调用方注入，这里只管判定与顺序。
 */
import type { AddressSuggestion, ClearHistoryReport, HistoryEntry } from "@/lib/browser-history";
import { reportCountOf, suggestAddresses } from "@/lib/browser-history";
import type { Bookmark } from "@/lib/browser-bookmarks";
import { isImeComposing, type ImeEventLike } from "@/lib/ime";
import type { PendingTypedVisit } from "./typed-visit";

/**
 * 联想只在「用户正在地址栏里敲字」时出：聚焦后什么都没敲（地址栏里是当前页地址、已被全选）不弹——
 * 否则每次点一下地址栏就有一个下拉盖住页面；也不会用「当前页地址」当查询词去匹配出一堆自己。
 */
export const addressSuggestionsOf = (input: {
  editing: boolean;
  /** 聚焦之后用户是否改过文字（键入 / 粘贴） */
  typed: boolean;
  query: string;
  history: readonly HistoryEntry[];
  bookmarks: readonly Bookmark[];
  now: number;
}): AddressSuggestion[] =>
  input.editing && input.typed ? suggestAddresses({ query: input.query, history: input.history, bookmarks: input.bookmarks, now: input.now }) : [];

/** 联想里一行显示的标题：历史 / 收藏的标题就是页面标题，页面没有标题时存的是主机名；这里再兜一层，空标题不留空行 */
export const suggestionLabel = (s: Pick<AddressSuggestion, "title" | "url">): string => s.title.trim() || s.url;

/**
 * 这一行能不能从联想里删：只有「纯历史」行可以。
 * 同一个地址既在历史里又收藏了时，联想把它们合成一行（historyId 与 bookmarked 同时保留）——这行在用户眼里是一条收藏：
 * 画「×」的话点下去只删了背后的历史、收藏还在、行不消失，用户会以为删除没生效（第 29 轮评审 P2-D）。
 * 从联想里删不掉收藏（删收藏在收藏夹里做），所以合并行不给「×」，Shift+Delete 同口径。
 */
export const canRemoveSuggestion = (s: Pick<AddressSuggestion, "historyId" | "bookmarked">): boolean => s.historyId !== null && !s.bookmarked;

/** 「×」按钮的无障碍名称 */
export const removeSuggestionLabel = (s: Pick<AddressSuggestion, "title" | "url">): string => `从联想中删除「${suggestionLabel(s)}」`;

/** 地址栏输入框的一次按键该做什么（纯判定；副作用——收下拉 / 拦冒泡 / 退出编辑 / 删联想——由 AddressInput 执行） */
export type AddressKeyAction =
  | { type: "none" }
  /** 下拉开着：第一下 Esc 只收下拉（调用方要拦住冒泡，别让全局的 Esc 处理——关面板 / 退出放大——也响应） */
  | { type: "dismiss" }
  /** 下拉没开：Esc = 退出编辑 */
  | { type: "escape" }
  /** Shift+Delete（Mac 键盘上常是 Shift+Backspace）：删当前高亮的那条联想（调用方要 preventDefault） */
  | { type: "remove"; target: AddressSuggestion };

export interface AddressKeyInput {
  /** 键盘事件（原生 / React 合成都行）：要 key 与 shiftKey，输入法判定看 isComposing 与 keyCode 229 */
  event: ImeEventLike & { key: string; shiftKey: boolean };
  /** 下拉此刻是不是开着 */
  open: boolean;
  /** 当前高亮的联想（没有高亮 = undefined） */
  highlighted: AddressSuggestion | undefined;
}

/**
 * 输入法组词期间（macOS 拼音敲到一半按 Esc 取消、Shift+Backspace 删候选……）的键属于输入法：
 * 不能当成「收下拉 / 退出编辑 / 删联想」，否则取消拼音会把草稿一起丢掉（第 29 轮评审 P2-C）。
 * 口径是仓库统一的 {@link isImeComposing}（同时看 isComposing 与 keyCode 229），与 browser-user-logic 的 Esc 处理一致。
 */
export const addressKeyAction = ({ event, open, highlighted }: AddressKeyInput): AddressKeyAction => {
  if (isImeComposing(event)) return { type: "none" };
  if (event.key === "Escape") return { type: open ? "dismiss" : "escape" };
  if (open && event.shiftKey && (event.key === "Delete" || event.key === "Backspace") && highlighted && canRemoveSuggestion(highlighted)) {
    return { type: "remove", target: highlighted };
  }
  return { type: "none" };
};

/**
 * 提交地址栏时，这次导航算不算「用户亲自敲 / 选的网址」（成功打开后要记进地址栏记忆）：只有「改过文本」或「从联想里选了一项」才算。
 * 聚焦地址栏（草稿 = 当前页地址）后什么都没改就回车 = 刷新当前页：当前页可能是 AI 刚打开的（记了就绕过「AI 导航不记」）、
 * 也可能是搜索结果页（地址里带着搜索词，记了就绕过「搜索词不记」）（第 29 轮评审 P2-A·a）。
 */
export const shouldRememberSubmit = ({ typed, picked }: { typed: boolean; picked: boolean }): boolean => typed || picked;

/**
 * 用户改过地址栏的文字吗：草稿与「聚焦那一刻地址栏里的文字」比，不看「收到过输入事件」。
 * 输入法组词按 Esc 取消后浏览器照样发 input / compositionend、文字却没变——按事件置位的粘性标志会把「聚焦后什么都没改就回车 = 刷新」
 * 误判成「亲自敲的」，进而把 AI 刚打开的页面 / 搜索结果页记进地址栏记忆（第 38 轮评审 P3-7）。
 * 敲了又删回原样同样算没改（效果与刷新一样）；联想也据此判断要不要弹（文字回到原样就不再弹）。
 */
export const addressEdited = (draft: string, focusText: string): boolean => draft !== focusText;

/**
 * navigate 回包之后，要不要开始一次「待判定的敲网址访问」（交给 typed-visit-recorder 盯状态推送，成功打开了才记）。
 * 三件事同时成立才开始：这次导航本身要记（remember）；主进程说它是网址（`kind === "url"`，搜索词是 "search"）；回了解析后的地址
 * （老壳不回 kind / url → 不记）。返回 null = 不记。
 * `before` 是提交那一刻的活动标签，由调用方在 await 之前读好传进来——状态推送有去抖，回包之后再读就是新状态了、判不出「有没有离开出发地」。
 */
export const typedVisitStartOf = (input: {
  remember: boolean;
  res: { kind?: unknown; url?: unknown };
  before: { id: string; url: string } | null;
  startedAt: number;
}): PendingTypedVisit | null => {
  const { remember, res, before, startedAt } = input;
  if (!remember || res.kind !== "url" || typeof res.url !== "string") return null;
  return { url: res.url, tabId: before?.id ?? null, startUrl: before?.url ?? "", startedAt };
};

/** 与 `useDialog().confirm` 的 ConfirmOptions 子集同形；这里不 import hook，保持无 React 依赖 */
export interface ClearHistoryConfirmOptions {
  title: string;
  description: string;
  confirmLabel: string;
  destructive: true;
}

export const CLEAR_HISTORY_CONFIRM: ClearHistoryConfirmOptions = {
  title: "清除浏览历史？",
  description: "会清掉地址栏联想里记住的网址。所有任务共用同一份；不影响收藏夹、登录状态和已打开的页面。",
  confirmLabel: "清除",
  destructive: true,
};

/**
 * `other` 在 toast 里怎么称呼。服务端把「文件里没能显示出来的东西」都计进 other：无效条目、重复条目、超出上限被丢掉的（本身有效的）条目、
 * 损坏 / 版本不认识的主文件（算 1）、旁边的 `.corrupt-*` / `.tmp.*` 备份与残留——界面分不出是哪一类，所以统一叫「残留数据」并把几类都列上，不挑一类说：
 * 此前写成「无法识别的数据和备份文件」，第 40 轮评审 P3-5 把「和」改成「或」，第 41 轮评审 P3-4 又指出这个说法对重复 / 超上限的有效条目不准。
 */
const OTHER_LEFTOVER = "残留数据（无效、重复或超出上限的记录，或备份文件）";

/**
 * 清除成功后的 toast：清掉了几条就说几条；本来就是空的也要有个交代（不然用户以为没点上）。
 * 一条能显示的记录都没有、但清掉了解析不出来的东西（文件里被丢弃的条目 / 损坏的文件 / 旁边的备份残留）时，不能说「没有需要清除的」——
 * 那些数据确实被删了（第 38 轮评审 P3-7）。
 * 这只是 toast 的主句：清掉了记录时另清掉的东西、没能删掉的备份文件由 {@link clearHistoryResultToast} 接在后面补。
 */
export const clearHistorySuccessMessage = (report: ClearHistoryReport): string => {
  const removed = reportCountOf(report.removed);
  if (removed > 0) return `已清除浏览历史（${removed} 条）`;
  if (reportCountOf(report.other) > 0) return `没有可显示的浏览历史，已清掉${OTHER_LEFTOVER}`;
  return "没有需要清除的浏览历史";
};

/**
 * 清除成功后弹什么 toast：级别 + 完整文案（面板接线与 `clear-data-flow.ts` 的 `clearResultToast` 同一个模式）。
 * 在 {@link clearHistorySuccessMessage} 的主句后面如实补两件事（第 39 轮评审 P3-5）：
 * - 清掉了能显示的记录、另外还清掉了显示不出来的东西（other，称呼见 {@link OTHER_LEFTOVER}）：补一句「另清掉 M 样……」——没有可显示的记录时主句已经说了，不重复；
 * - 旁边的备份文件有没删掉的（failed）：那里面可能还留着旧历史，补「有 K 个备份文件没能删掉……请稍后再清一次」并用警告级——别让用户把「部分成功」当成「全部清干净」。
 * 没有 other 的补充、没有 failed（老服务端不带）时，文案与主句完全一样、success 级。
 */
export const clearHistoryResultToast = (report: ClearHistoryReport): { level: "success" | "warning"; message: string } => {
  const removed = reportCountOf(report.removed);
  const other = reportCountOf(report.other);
  const failed = reportCountOf(report.failed);
  // 什么都没清掉、只有备份删不掉：主句不能说「没有需要清除的」——后面紧跟「但有 K 个没删掉」会自相矛盾
  let message = failed > 0 && removed === 0 && other === 0 ? "没有可显示的浏览历史" : clearHistorySuccessMessage(report);
  if (removed > 0 && other > 0) message += `，另清掉 ${other} 样${OTHER_LEFTOVER}`;
  if (failed > 0) message += `；但有 ${failed} 个备份文件没能删掉（里面可能还留着旧记录），请稍后再清一次`;
  return { level: failed > 0 ? "warning" : "success", message };
};

export type ClearHistoryOutcome = "cancelled" | "cleared" | "failed";

export interface ClearHistoryDeps {
  /** 弹确认框；resolve true = 用户确认 */
  confirm: (opts: ClearHistoryConfirmOptions) => Promise<boolean>;
  /** 真正清除（history store 的 clear），返回清掉了几条记录、另清掉了几样解析不出来的东西、有几个备份文件没能删掉（见 ClearHistoryReport） */
  clear: () => Promise<ClearHistoryReport>;
  /** 清除成功；入参就是 `clear` 的报告原样，交给 {@link clearHistoryResultToast} 出文案与级别 */
  onSuccess: (report: ClearHistoryReport) => void;
  onError: (message: string) => void;
}

/**
 * 先确认、确认了才清；取消 = 一次 `clear` 都不调。
 * `clear` 同步抛错 / 异步 reject 都落到 onError（不向上抛——调用方是点击处理器，抛出去就是未处理的 rejection）。
 */
export const runClearHistory = async (deps: ClearHistoryDeps): Promise<ClearHistoryOutcome> => {
  const ok = await deps.confirm(CLEAR_HISTORY_CONFIRM);
  if (!ok) return "cancelled";
  let report: ClearHistoryReport;
  try {
    report = await deps.clear();
  } catch (err) {
    deps.onError(historyErrorText(err));
    return "failed";
  }
  // 成功提示放在 try 外：清除已经成功了，提示本身出岔子不能被误报成「清除失败」
  deps.onSuccess(report);
  return "cleared";
};

/** 失败原因 → 给用户看的一句话（store 抛的是中文 Error；别的东西兜底成通用文案，不把 [object Object] 之类透给用户） */
export const historyErrorText = (err: unknown): string => {
  const message = err instanceof Error ? err.message.trim() : "";
  return message || "操作失败，请稍后重试";
};
