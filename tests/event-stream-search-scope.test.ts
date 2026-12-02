/**
 * 事件流搜索「只覆盖已加载那段」的范围提示 + 加载更早后的命中稳定。
 *
 * 问题：首屏只加载最近一段事件（tail），更早的在上拉分页里；搜没加载的内容得到 0/0、
 * 没有任何线索说明「不是真没有」。MVP：提示范围 + 复用上拉分页的「加载更早的再搜」入口，
 * 不做服务端全文检索。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  deriveSearchScopeNotice,
} from "../src/lib/event-stream-search";

describe("deriveSearchScopeNotice：什么时候提示", () => {
  const base = {
    filtering: true,
    hasMoreEarlier: true,
    loadedCount: 300,
    canLoadEarlier: true,
  };

  it("搜索中且还有更早未加载 → 提示『仅搜索已加载的最近 N 条』，带加载入口", () => {
    expect(deriveSearchScopeNotice(base)).toEqual({
      text: "仅搜索已加载的最近 300 条",
      canLoadEarlier: true,
    });
  });

  it("N 跟随已加载条数（加载更早后变大）", () => {
    expect(
      deriveSearchScopeNotice({ ...base, loadedCount: 450 })?.text,
    ).toBe("仅搜索已加载的最近 450 条");
  });

  it("没在搜索 / 没有更早未加载 → 不提示（历史已全部加载时 0/0 就是真的没有）", () => {
    expect(deriveSearchScopeNotice({ ...base, filtering: false })).toBeNull();
    expect(deriveSearchScopeNotice({ ...base, hasMoreEarlier: false })).toBeNull();
  });

  it("宿主没接 prepend 能力：只提示、不给加载入口", () => {
    expect(deriveSearchScopeNotice({ ...base, canLoadEarlier: false })).toEqual({
      text: "仅搜索已加载的最近 300 条",
      canLoadEarlier: false,
    });
  });
});

// ---- 接线契约（组件在 node 环境跑不起来，靠源码钉住关键接线） ----

const srcDir = path.resolve(import.meta.dirname, "..", "src");
const read = (...p: string[]) => readFileSync(path.join(srcDir, ...p), "utf-8");
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("搜索范围提示接线契约", () => {
  const stream = stripComments(read("components", "tasks", "event-stream.tsx"));

  it("提示条的『加载更早的再搜』复用现有 loadEarlier，没有另起一套分页", () => {
    expect(stream).toMatch(/onLoadEarlier=\{\(\) => void loadEarlier\(\)\}/);
    expect(stream).toContain("canLoadEarlier: !!onPrependEvents");
    expect(stream).toContain("hasMoreEarlier,");
  });

  it("panel / centered 两种版式都渲染提示条", () => {
    expect(stream).toMatch(/\{!centered && renderSearchScopeNotice\(/);
    expect(stream).toMatch(/\{centered &&\s*renderSearchScopeNotice\(/);
  });

  it("加载状态透传给入口（加载中置灰）", () => {
    expect(stream).toContain("loading={loadingEarlier}");
  });

  it("命中下标按 occurrence 身份稳定，不再只按下标", () => {
    expect(stream).toContain("stabilizeOccurrenceSelection(prevOccurrences, prev, searchOccurrences)");
    expect(stream).not.toContain("stabilizeOccurrenceIndex(prev, searchOccurrences.length)");
  });

  it("与产物面板共用的 EventStreamSearchBar 不受影响（提示条是独立组件）", () => {
    const bar = read("components", "tasks", "event-stream-search-bar.tsx");
    expect(bar).not.toContain("仅搜索已加载");
    expect(bar).not.toContain("EventStreamSearchScopeNotice");
  });
});
