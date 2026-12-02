/**
 * 「清除浏览历史」没清干净要如实说（第 39 轮评审 P3-5）。
 *
 * 旁边的 `.corrupt-*` 备份 / `.tmp.*` 残留里**删不掉**的，以前只 console.warn、不计数——回包与 toast 照样说「已清除」，
 * 而那些文件里可能还留着完整的旧历史（降级后版本不认识的文件就是改名备份在那里）。现在：落盘层数出来（`failed`）→ 路由原样回 → store 清洗 → toast 补一句并用警告级。
 * 另外 removed > 0 时 toast 以前完全不提 other（另清掉的无效条目 / 备份），现在补一句。
 *
 * 向后兼容：没有失败时回包 / store 的返回值都不带 `failed`（既有测试里 `{ removed, other }` 的形状不变）；老回包缺它 = 0。
 * 各层既有行为见 browser-history-{server,route,store,flow}.test.ts；这里只管这个新字段在各层的往返、以及 toast 的新文案。
 * 面板里 onSuccess 的接线见 browser-history-ui.test.ts。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, GET, POST } from "@/app/api/browser/history/route";
import { clearHistoryResultToast, clearHistorySuccessMessage } from "@/components/browser/history-flow";
import { createHistoryStore } from "@/components/browser/history-store";
import type { ClearHistoryReport } from "@/lib/browser-history";
import { clearHistory, HISTORY_FILE, recordHistoryVisit } from "@/lib/server/browser-history";

import { hist, readyHistoryStore, reply } from "./helpers/history-fake-fetch";

let dir: string;
const file = () => path.join(dir, HISTORY_FILE);
const STUCK = `${HISTORY_FILE}.corrupt-1700000000000`;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "fe-history-clear-report-"));
  process.env.FLOWSHIP_DATA_DIR = dir;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * 造一个「名字像残留、删不掉」的残留：同名的非空目录——落盘层 `fs.rm(…, { force: true })` 没带 recursive，对目录抛 ERR_FS_EISDIR。
 * 不靠权限（root 下也一样失败），也真的留在磁盘上，不用 mock fs。
 */
const stuck = (name: string) => {
  mkdirSync(path.join(dir, name));
  writeFileSync(path.join(dir, name, "keep.txt"), "x", "utf-8");
};

describe("落盘层 clearHistory：删不掉的残留要数出来（failed）", () => {
  it("某个 .corrupt-* 删不掉：不挡清除（主文件与删得掉的残留照删）、failed 数出来、删不掉的不计入 other、日志照记", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await recordHistoryVisit({ url: "https://a.example/" });
    await recordHistoryVisit({ url: "https://b.example/" });
    writeFileSync(`${file()}.tmp.4242.abcdef`, "{ half written", "utf-8"); // 删得掉的残留
    stuck(STUCK); // 删不掉的残留
    expect(await clearHistory()).toEqual({ removed: 2, other: 1, failed: 1 });
    expect(readdirSync(dir)).toEqual([STUCK]); // 主文件、删得掉的 .tmp.* 都没了，只剩删不掉的那个
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`删残留 ${STUCK} 失败`));
  });

  it("失败按个数累加：两个都删不掉 → failed 2，removed / other 照常（0）", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stuck(STUCK);
    stuck(`${HISTORY_FILE}.corrupt-1700000000001`);
    expect(await clearHistory()).toEqual({ removed: 0, other: 0, failed: 2 });
  });

  it("没有失败 → 返回值不带 failed 键（形状与此前完全一致）", async () => {
    await recordHistoryVisit({ url: "https://a.example/" });
    writeFileSync(`${file()}.corrupt-1`, "x", "utf-8");
    const report = await clearHistory();
    expect(report).toStrictEqual({ removed: 1, other: 1 });
    expect(Object.keys(report)).not.toContain("failed");
  });

  it("残留下次清除时再来：删不掉的原因没了，再清一次就清掉、不再有 failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stuck(STUCK);
    expect(await clearHistory()).toEqual({ removed: 0, other: 0, failed: 1 });
    rmSync(path.join(dir, STUCK), { recursive: true, force: true }); // 用户把占位的东西处理掉了
    writeFileSync(path.join(dir, STUCK), "old backup", "utf-8");
    expect(await clearHistory()).toStrictEqual({ removed: 0, other: 1 });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("路由 DELETE ?all=1：failed 原样透出", () => {
  const del = (query: string) => DELETE(new Request(`http://127.0.0.1:8876/api/browser/history${query}`, { method: "DELETE" }));

  it("有删不掉的残留 → 200 { ok:true, removed, other, failed }", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await recordHistoryVisit({ url: "https://a.example/" });
    stuck(STUCK);
    const res = await del("?all=1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, removed: 1, other: 0, failed: 1 });
  });

  it("没有失败 → 回包没有 failed 键（老前端 / 既有形状不变）", async () => {
    await recordHistoryVisit({ url: "https://a.example/" });
    expect(await (await del("?all=1")).json()).toStrictEqual({ ok: true, removed: 1, other: 0 });
  });
});

describe("store.clear：清洗 failed", () => {
  it("回包带合法的 failed → 原样交出来（removed / other 照旧），本地照样清空", async () => {
    const { store } = await readyHistoryStore([hist(1)], () => reply(200, { ok: true, removed: 1, other: 2, failed: 3 }));
    expect(await store.clear()).toStrictEqual({ removed: 1, other: 2, failed: 3 });
    expect(store.getSnapshot().history).toEqual([]);
  });

  it("没有 / 不合法 / 为 0 的 failed（老服务端、没有失败）→ 不带 failed 键：返回值形状与此前一致", async () => {
    for (const failed of [undefined, 0, -1, "2", null, true, {}]) {
      const { store } = await readyHistoryStore([hist(1)], () => reply(200, { ok: true, removed: 1, other: 0, failed }));
      expect(await store.clear(), String(failed)).toStrictEqual({ removed: 1, other: 0 });
    }
  });
});

describe("落盘层 → 真路由 → store → toast：failed 一路透传", () => {
  /** store 的 fetch：同源路径 → 真路由处理函数（与 browser-history-store-route.test.ts 同一做法） */
  const routeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const req = new Request(`http://127.0.0.1:8876${input}`, init);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST") return POST(req);
    if (method === "DELETE") return DELETE(req);
    return GET();
  };

  it("磁盘上删不掉的备份，到用户看到的 toast 是警告级并说得出来（任何一层的字段改名这条都会红，而不是 toast 悄悄不提）", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = createHistoryStore(routeFetch);
    await store.load();
    await store.record({ url: "https://example.com/a" });
    stuck(STUCK);
    const report = await store.clear();
    expect(report).toStrictEqual({ removed: 1, other: 0, failed: 1 });
    expect(clearHistoryResultToast(report)).toEqual({
      level: "warning",
      message: "已清除浏览历史（1 条）；但有 1 个备份文件没能删掉（里面可能还留着旧记录），请稍后再清一次",
    });
  });
});

describe("clearHistoryResultToast：主句之后如实补 other / failed", () => {
  const tail = (k: number) => `；但有 ${k} 个备份文件没能删掉（里面可能还留着旧记录），请稍后再清一次`;

  it("没有另清掉的东西可补、没有 failed：与主句一模一样、success 级（老服务端不带 other / failed 也一样）", () => {
    const cases: Array<[ClearHistoryReport, string]> = [
      [{ removed: 3, other: 0 }, "已清除浏览历史（3 条）"],
      [{ removed: 0, other: 2 }, "没有可显示的浏览历史，已清掉残留数据（无效、重复或超出上限的记录，或备份文件）"],
      [{ removed: 0, other: 0 }, "没有需要清除的浏览历史"],
    ];
    for (const [report, message] of cases) {
      expect(clearHistoryResultToast(report), JSON.stringify(report)).toEqual({ level: "success", message });
      expect(message).toBe(clearHistorySuccessMessage(report));
    }
  });

  it("清掉了记录、另外还清掉了无效条目 / 备份（other）：在主句后补「另清掉 M 样……」，不吞掉；没有可显示的记录时主句已经说了，不重复补", () => {
    expect(clearHistoryResultToast({ removed: 3, other: 2 })).toEqual({ level: "success", message: "已清除浏览历史（3 条），另清掉 2 样残留数据（无效、重复或超出上限的记录，或备份文件）" });
    expect(clearHistoryResultToast({ removed: 1, other: 1 }).message).toBe("已清除浏览历史（1 条），另清掉 1 样残留数据（无效、重复或超出上限的记录，或备份文件）");
    expect(clearHistoryResultToast({ removed: 0, other: 2 }).message).toBe("没有可显示的浏览历史，已清掉残留数据（无效、重复或超出上限的记录，或备份文件）");
  });

  it("有备份没删掉（failed）：警告级、补「有 K 个备份文件没能删掉……请稍后再清一次」；可以与另清掉的东西同时出现", () => {
    expect(clearHistoryResultToast({ removed: 3, other: 0, failed: 2 })).toEqual({ level: "warning", message: `已清除浏览历史（3 条）${tail(2)}` });
    expect(clearHistoryResultToast({ removed: 3, other: 1, failed: 1 })).toEqual({
      level: "warning",
      message: `已清除浏览历史（3 条），另清掉 1 样残留数据（无效、重复或超出上限的记录，或备份文件）${tail(1)}`,
    });
    expect(clearHistoryResultToast({ removed: 0, other: 2, failed: 1 })).toEqual({
      level: "warning",
      message: `没有可显示的浏览历史，已清掉残留数据（无效、重复或超出上限的记录，或备份文件）${tail(1)}`,
    });
  });

  it("什么都没清掉、只有备份删不掉：主句不能说「没有需要清除的」（后面紧跟「但有 K 个没删掉」会自相矛盾）", () => {
    const only = clearHistoryResultToast({ removed: 0, other: 0, failed: 2 });
    expect(only).toEqual({ level: "warning", message: `没有可显示的浏览历史${tail(2)}` });
    expect(only.message).not.toContain("没有需要清除");
  });

  it("脏数据（缺字段 / 0 / 负数 / 小数 / NaN / 无穷 / 字符串 / null）当 0：不出现怪数字，也不误升警告级、不误补「另清掉」", () => {
    for (const bad of [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null]) {
      const dirty = bad as number;
      expect(clearHistoryResultToast({ removed: 3, other: dirty, failed: dirty }), String(bad)).toEqual({ level: "success", message: "已清除浏览历史（3 条）" });
    }
  });

  it("主句函数 clearHistorySuccessMessage 不受影响：仍然只说条数（other / failed 的补充只在 clearHistoryResultToast 里，免得重复补两遍）", () => {
    expect(clearHistorySuccessMessage({ removed: 2, other: 3, failed: 5 })).toBe("已清除浏览历史（2 条）");
  });
});
