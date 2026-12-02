/**
 * 地址栏记忆：前端 store ↔ 真路由的联调（第 29 轮评审 P2-E）。
 *
 * 为什么要有这一份：`browser-history-store.test.ts` 里服务端回包是每个用例手写的，路由那边的测试又只看路由——两边谁改了字段名 / 形状，
 * 各自的单测都不红。更糟的是记录器（`typed-visit-recorder`）吞掉 `record` 的所有错误：回包字段一改名，运行时 `record` 抛错被静默吞掉，
 * 整个「记住你敲过的网址」悄悄不工作，用户和测试都看不出来。
 * 这里让 store 的 fetch 直接打真的路由处理函数（GET / POST / DELETE，落到临时数据目录），钉住两边的字段名与形状对得上。
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DELETE, GET, POST } from "@/app/api/browser/history/route";
import { createHistoryStore } from "@/components/browser/history-store";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "fe-history-store-route-"));
  process.env.FLOWSHIP_DATA_DIR = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** store 的 fetch：同源路径 → 真路由处理函数（和浏览器里 fetch 同一个 URL / 方法 / body） */
const routeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const req = new Request(`http://127.0.0.1:8876${input}`, init);
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "POST") return POST(req);
  if (method === "DELETE") return DELETE(req);
  return GET();
};

describe("store ↔ 真路由", () => {
  it("record：路由的回包（entry / created）store 认得出来——回包改了字段名这条会红，而不是运行时悄悄不记", async () => {
    const store = createHistoryStore(routeFetch);
    const first = await store.record({ url: "https://example.com/a", title: "A" });
    expect(first.created).toBe(true);
    expect(first.entry).toMatchObject({ url: "https://example.com/a", title: "A", visitCount: 1 });
    expect(typeof first.entry.id).toBe("string");
    expect(first.entry.id).not.toBe("");

    // 同一个地址再记：同一个 id、次数 +1、created=false；快照里是同一条（不是新增一条）
    const second = await store.record({ url: "https://example.com/a", title: "A2" });
    expect(second.created).toBe(false);
    expect(second.entry).toMatchObject({ id: first.entry.id, visitCount: 2, title: "A2" });
  });

  it("load：路由的列表 store 能解析；记过的访问都在、最近的在最前；与 record 之后的本地快照一致", async () => {
    const store = createHistoryStore(routeFetch);
    await store.load();
    expect(store.getSnapshot()).toMatchObject({ status: "ready", history: [], error: null });

    await store.record({ url: "https://example.com/a", title: "A" });
    await new Promise((r) => setTimeout(r, 5));
    await store.record({ url: "https://example.com/b", title: "B" });
    const local = store.getSnapshot().history.map((e) => e.url);

    // 另一个 store 实例（= 另一个窗口 / 重启后）从路由读到的，和这个实例 record 之后的本地快照一样
    const other = createHistoryStore(routeFetch);
    await other.load();
    expect(other.getSnapshot().status).toBe("ready");
    expect(other.getSnapshot().history.map((e) => e.url)).toEqual(["https://example.com/b", "https://example.com/a"]);
    expect(local).toEqual(other.getSnapshot().history.map((e) => e.url));
  });

  it("remove：删一条后路由里真的没了；再删一次（路由 404）store 当成功", async () => {
    const store = createHistoryStore(routeFetch);
    const { entry } = await store.record({ url: "https://example.com/a", title: "A" });
    await store.remove(entry.id);
    expect(store.getSnapshot().history).toEqual([]);

    const fresh = createHistoryStore(routeFetch);
    await fresh.load();
    expect(fresh.getSnapshot().history).toEqual([]);
    await expect(store.remove(entry.id)).resolves.toBeUndefined();
  });

  it("clear：路由回的 removed 条数与 other 个数 store 原样交出来；清完路由里是空的", async () => {
    const store = createHistoryStore(routeFetch);
    await store.record({ url: "https://example.com/a" });
    await store.record({ url: "https://example.com/b" });
    await expect(store.clear()).resolves.toEqual({ removed: 2, other: 0 });
    const fresh = createHistoryStore(routeFetch);
    await fresh.load();
    expect(fresh.getSnapshot().history).toEqual([]);
  });

  it("不可记录的地址：路由的 400 error（中文）原样成为 store 抛出的错误——不是笼统的「请求失败（400）」", async () => {
    const store = createHistoryStore(routeFetch);
    const err = await store.record({ url: "javascript:alert(1)" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/^请求失败（/);
    expect((err as Error).message.trim()).not.toBe("");
    expect(store.getSnapshot().history).toEqual([]);
  });
});
