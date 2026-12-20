/**
 * 发送失败恢复时与「发送期间新敲的内容」合并（纯函数；第二轮 review V5-01）
 *
 * 发送条乐观提交：先快照 + 秒清输入框，再 POST；失败才把快照放回去。
 * 旧版 POST 期间编辑器是锁灰的，输入框必为空、恢复可以整个覆盖。
 * V5-01 起编辑器不再锁——POST 飞行的一两分钟里用户可能已经敲了下一句、贴了新图，
 * 失败恢复若整个覆盖，新敲的内容就丢了。规则：被恢复的原文放前、新内容接后，一个字都不丢。
 */

import {
  restoreOptimisticDraft,
  type PendingUploadImage,
} from "./optimistic-submit";
import { splitPickBlocks } from "./pick-blocks";
import type { RichInputPayload } from "./rich-input-payload";
import {
  loadAttachmentSnapshot,
  loadDraft,
  loadDraftPicks,
  saveDraft,
  saveDraftPicks,
  updateAttachmentSnapshot,
  type DraftScope,
} from "./view-memory";

/** 文本：输入框空 → 原文；原文空 → 新内容；两边一样 → 不重复；否则 原文 + 换行 + 新内容 */
export const mergeRestoredText = (restored: string, current: string): string => {
  if (!current.trim()) return restored;
  if (!restored.trim()) return current;
  if (current === restored) return restored;
  return `${restored.replace(/\s+$/, "")}\n${current}`;
};

/**
 * 路径 / 图片 / 页面元素：恢复项在前、当前已有的在后，按 key 去重保序。
 * 未传 max 时保留全部去重项（失败恢复绝不静默丢弃发送期间新增附件，超限交由下次提交前校验提示用户，#6）；
 * 仅在调用方显式传入有限 max 时才截断。
 */
export const mergeRestoredList = <T>(
  restored: readonly T[],
  current: readonly T[],
  keyOf: (item: T) => string,
  max?: number,
): T[] => {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of [...restored, ...current]) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (max !== undefined && out.length >= max) break;
  }
  return out;
};

export interface MergedRestoreSinks {
  /** 编辑器正文（updater 形式：基于「此刻」的内容合并，不是闭包里的陈旧值） */
  setValue: (updater: (current: string) => string) => void;
  /** 此刻的路径附件（读最新值，不能是发送那一刻闭包里的） */
  currentPaths: () => readonly string[];
  /** 此刻的图片附件 */
  currentImages: () => readonly PendingUploadImage[];
  replacePaths: (paths: string[]) => void;
  replaceImages: (images: PendingUploadImage[]) => void;
  /** 兼容保留字段：失败恢复不再按单次发送上限静默截断，超限由提交前校验提示用户（#6） */
  maxPaths?: number;
  maxImages?: number;
  /**
   * 页面元素卡片（内置浏览器点选的结果）。两个都给才生效：发送时它们被拼进了 `p.text`（见 lib/pick-blocks），
   * 恢复时要拆回卡片，而不是把整块原文摊进输入框。不给 = 这个输入条没有卡片能力，文本原样放回（旧行为）。
   */
  currentPicks?: () => readonly string[];
  replacePicks?: (blocks: string[]) => void;
}

/**
 * 乐观提交失败后的恢复：正文 + 路径 + 图片，一律与「发送期间新敲的内容」合并而不是覆盖
 * （第三轮 review R5-01：chat 输入岛原先整体覆盖，飞行中敲的下一句 / 贴的图 / 拖的文件被快照吞掉）。
 *
 * 与 chat / task 共用的输入区（hooks/use-conversation-composer.handleSubmit）同一套规则，只是把「读最新值」的接线抽成纯函数，
 * 便于在 node 里写行为测试。图片按 base64 内容去重（同一张图重复贴不堆叠）。
 */
export const restoreDraftMerged = (
  p: RichInputPayload,
  sinks: MergedRestoreSinks,
): void => {
  // 页面元素卡片：发送时被拼进了 p.text 最前面，恢复时认回成卡片（与「发送期间新点的」合并、恢复项在前）；
  // 剩下的才是要放回输入框的正文。没传卡片 sinks 的输入条原样放回整段文本。
  let payload = p;
  const { currentPicks, replacePicks } = sinks;
  if (currentPicks && replacePicks) {
    const { text, blocks } = splitPickBlocks(p.text);
    if (blocks.length > 0) {
      replacePicks(mergeRestoredList(blocks, currentPicks(), (b) => b));
      payload = { ...p, text };
    }
  }
  restoreOptimisticDraft(
    payload,
    (t) => sinks.setValue((cur) => mergeRestoredText(t, cur)),
    (paths) =>
      sinks.replacePaths(
        mergeRestoredList(paths, sinks.currentPaths(), (x) => x),
      ),
    (imgs) =>
      sinks.replaceImages(
        mergeRestoredList(imgs, sinks.currentImages(), (i) => i.data),
      ),
  );
};

export type DraftRestoreHandler = (payload: RichInputPayload) => void;

const activeDraftHosts = new Map<string, DraftRestoreHandler>();
const draftHostKey = (scope: DraftScope, taskId: string): string =>
  `${scope}:${taskId}`;

/**
 * 注册当前挂载的输入条恢复宿主（按 scope + taskId 隔离，#6）。
 * 清理函数带身份校验：旧实例卸载绝不会误删后挂载的新实例。
 */
export const registerActiveDraftHost = (
  scope: DraftScope,
  taskId: string,
  handler: DraftRestoreHandler,
): (() => void) => {
  const key = draftHostKey(scope, taskId);
  activeDraftHosts.set(key, handler);
  return () => {
    if (activeDraftHosts.get(key) === handler) {
      activeDraftHosts.delete(key);
    }
  };
};

/**
 * 当目标 (scope, taskId) 当前没有挂载的输入条实例时，直接与 view-memory 持久化草稿合并写回（#6）：
 * 绝不从已卸载旧实例的陈旧 ref 写回存储，避免覆盖用户切走再切回后输入的新草稿。
 */
export const restorePersistedDraftMerged = (
  scope: DraftScope,
  taskId: string,
  payload: RichInputPayload,
): void => {
  restoreDraftMerged(payload, {
    setValue: (updater) => {
      const next = updater(loadDraft(scope, taskId));
      saveDraft(scope, taskId, next);
    },
    currentPaths: () => loadAttachmentSnapshot(scope, taskId)?.paths ?? [],
    currentImages: () =>
      (loadAttachmentSnapshot(scope, taskId)?.images ?? []).map((im) => ({
        id: im.id,
        file: new File([], im.filename, { type: im.mimeType }),
        dataUrl: `data:${im.mimeType};base64,${im.data}`,
        data: im.data,
        mimeType: im.mimeType,
      })),
    replacePaths: (paths) =>
      updateAttachmentSnapshot(scope, taskId, (prev) => ({
        images: prev?.images ?? [],
        paths,
      })),
    replaceImages: (imgs) =>
      updateAttachmentSnapshot(scope, taskId, (prev) => ({
        images: imgs.map((im) => ({
          id: im.id,
          data: im.data,
          mimeType: im.mimeType,
          filename: im.file.name,
        })),
        paths: prev?.paths ?? [],
      })),
    currentPicks: () => loadDraftPicks(scope, taskId),
    replacePicks: (blocks) => saveDraftPicks(scope, taskId, blocks),
  });
};

/**
 * 将发送失败的草稿恢复路由到目标 (scope, taskId) 当前活跃的输入条实例；
 * 若当前未挂载（用户停留在其他会话/页面），则直接合并写入持久化草稿（#6）。
 */
export const restoreComposerDraftForTarget = (
  scope: DraftScope,
  taskId: string,
  payload: RichInputPayload,
): void => {
  const active = activeDraftHosts.get(draftHostKey(scope, taskId));
  if (active) {
    active(payload);
    return;
  }
  restorePersistedDraftMerged(scope, taskId, payload);
};
