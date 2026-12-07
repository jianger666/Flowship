"use client";

/**
 * 公共 hook：输入框里的「页面元素」卡片（内置浏览器点选元素的结果、常驻对话输入条用）
 *
 * 点选结果是一整块文本（首行「来自网页」标注 + 选择器 / 源码位置 / 文本 / HTML 片段 + 末行结束标记），
 * 不摊进输入框正文：这里把它们当「附件」管——一张卡片一块原文，输入框上方画 chip，点开才看得到全文。
 * 发送时由 buildRichInputPayload 用 joinPickBlocks 拼回文本（发给 AI 的字节与原先摊在正文里时相同），
 * 失败恢复 / 引用 / 放回输入框时由 splitPickBlocks 认回来（见 lib/pick-blocks）。
 *
 * 与 use-path-attach 平行，但更简单：全是同步操作（没有 picker / 落盘那种跨 await 的合并问题）。
 * 持久化走 sessionStorage（和正文草稿同档，见 view-memory.saveDraftPicks）；无 persist = 弹窗类输入，关掉就没。
 */

import { useCallback, useRef, useState } from "react";

import { MAX_PICKS, addPickBlock, type PickAddResult } from "@/lib/pick-blocks";
import { loadDraftPicks, saveDraftPicks, type DraftScope } from "@/lib/view-memory";

export interface UsePickAttachReturn {
  /** 挂着的页面元素原文（按加入顺序；每项是 composePickedText 的完整输出） */
  picks: string[];
  /**
   * 加一张。同一份原文已在 → `duplicate`；已满（{@link MAX_PICKS}）→ `full`；都不改列表。
   * 同步读最新列表（不看闭包里的陈旧 state）：同一帧连点两个元素也不会互相覆盖。
   */
  addPick: (block: string) => PickAddResult;
  /** 按原文移除（原文在列表里唯一——加入时已去重——所以不用下标，避免列表变了点错卡） */
  removePick: (block: string) => void;
  /** 发送成功 / 切上下文时清空（restore() 传 skipPersist 只清 UI 不碰存储） */
  reset: (opts?: { skipPersist?: boolean }) => void;
  /** 整单替换（失败恢复 / 切任务回来时用；默认同步写穿存储，restore() 传 skipPersist 做 0 写恢复）；超过上限从后面截断 */
  replaceAll: (blocks: readonly string[], opts?: { skipPersist?: boolean }) => void;
}

export interface UsePickAttachOptions {
  /** 持久化位（scope + task，和正文草稿同 key）。不传 = 不持久化 */
  persist?: { scope: DraftScope; id: string } | null;
}

export const usePickAttach = (options?: UsePickAttachOptions): UsePickAttachReturn => {
  const persist = options?.persist ?? null;
  // 当前存储位的同步镜像：addPick 常从桥（模块级回调）里调、闭包里的 persist 可能是上一个任务的
  const persistRef = useRef(persist);
  persistRef.current = persist;

  const [picks, setPicks] = useState<string[]>(() =>
    persist ? loadDraftPicks(persist.scope, persist.id).slice(0, MAX_PICKS) : [],
  );
  // picks 的同步镜像：回调里读它拿「此刻」的列表，也让副作用（写存储）留在回调里、不进 setState updater
  const picksRef = useRef<string[]>(picks);
  picksRef.current = picks;

  const apply = useCallback((next: string[], skipPersist = false): void => {
    const prev = picksRef.current;
    // 内容没变就不换 state 引用：每次发送都会 reset，没挂卡片时不该白白多一次重渲
    const unchanged = next.length === prev.length && next.every((b, i) => b === prev[i]);
    picksRef.current = next;
    if (!unchanged) setPicks(next);
    const cur = persistRef.current;
    if (!skipPersist && cur) saveDraftPicks(cur.scope, cur.id, next);
  }, []);

  const addPick = useCallback(
    (block: string): PickAddResult => {
      const { list, result } = addPickBlock(picksRef.current, block);
      if (result === "added") apply(list);
      return result;
    },
    [apply],
  );

  const removePick = useCallback(
    (block: string): void => {
      if (!picksRef.current.includes(block)) return;
      apply(picksRef.current.filter((b) => b !== block));
    },
    [apply],
  );

  const reset = useCallback(
    (opts?: { skipPersist?: boolean }): void => apply([], opts?.skipPersist),
    [apply],
  );

  const replaceAll = useCallback(
    (blocks: readonly string[], opts?: { skipPersist?: boolean }): void => {
      // 去重 + 封顶：外部给的列表（失败恢复合并出来的、存储里读出来的）不能假设已经规整
      const next: string[] = [];
      for (const b of blocks) {
        if (b.length === 0 || next.includes(b)) continue;
        next.push(b);
        if (next.length >= MAX_PICKS) break;
      }
      apply(next, opts?.skipPersist);
    },
    [apply],
  );

  return { picks, addPick, removePick, reset, replaceAll };
};
