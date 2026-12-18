import { describe, expect, it } from "vitest";

import { LruTtlMap } from "@/lib/server/lru-ttl-map";

describe("LruTtlMap", () => {
  it("超出 maxEntries 时淘汰最久未使用的条目，get 会刷新热度", () => {
    const map = new LruTtlMap<string, number>({ maxEntries: 3 });
    map.set("a", 1);
    map.set("b", 2);
    map.set("c", 3);
    // 访问 a，使其变为最新
    expect(map.get("a")).toBe(1);
    // 插入 d，应淘汰最旧的 b
    map.set("d", 4);

    expect(map.size).toBe(3);
    expect(map.get("b")).toBeUndefined();
    expect(map.get("a")).toBe(1);
    expect(map.get("c")).toBe(3);
    expect(map.get("d")).toBe(4);
  });

  it("TTL 过期后 get/has 自动删除条目", () => {
    const map = new LruTtlMap<string, string>({ maxEntries: 10, ttlMs: 1_000 });
    map.set("k1", "v1", 10_000);
    expect(map.has("k1", 10_500)).toBe(true);
    expect(map.get("k1", 10_999)).toBe("v1");
    expect(map.get("k1", 11_000)).toBeUndefined();
    expect(map.size).toBe(0);
  });

  it("支持按条目覆盖 customTtlMs 与 pruneExpired 批量清扫", () => {
    const map = new LruTtlMap<string, string>({ maxEntries: 10, ttlMs: 5_000 });
    map.set("short", "s", 1_000, 100);
    map.set("long", "l", 1_000);
    expect(map.pruneExpired(1_200)).toBe(1);
    expect(map.size).toBe(1);
    expect(map.get("short", 1_200)).toBeUndefined();
    expect(map.get("long", 1_200)).toBe("l");
  });

  it("非正 maxEntries 抛错", () => {
    expect(() => new LruTtlMap({ maxEntries: 0 })).toThrow();
    expect(() => new LruTtlMap({ maxEntries: -5 })).toThrow();
  });
});
