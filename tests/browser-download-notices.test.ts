/**
 * 下载状态变化的提示（用户反馈：Flowship 里无法下载文件——页面上点了下载按钮「没反应」）：
 * 此前下载被拦只写进「操作记录」、下载成功只多出一个工具栏按钮，用户根本不知道发生了什么。现在拦截 / 完成 / 中断都弹 toast。
 *  - showDownloadNotice：三种 toast 的文案 / 类型 / id / 停留时间 / 「显示」动作；
 *  - useDownloadNotices：盯着下载表，只提示「变化」——历史下载不弹、同一状态不重复弹、状态没到之前不登记、换任务重新登记、StrictMode 双挂载不重复。
 * hook 用 tests/helpers/react-hook-stub 在受控 dispatcher 下真跑（本仓 vitest 是 node 环境，没有 jsdom），toast 用 vi.mock("sonner") 换成桩。
 * 纯 diff 逻辑（diffDownloadNotices）与 SSR 渲染见 tests/browser-v4-ui.test.ts。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toastMock = vi.hoisted(() => {
  const fn = vi.fn() as ReturnType<typeof vi.fn> & Record<"warning" | "success" | "error", ReturnType<typeof vi.fn>>;
  fn.warning = vi.fn();
  fn.success = vi.fn();
  fn.error = vi.fn();
  return fn;
});
vi.mock("sonner", () => ({ toast: toastMock }));

import { showDownloadNotice, useDownloadNotices, type DownloadToastApi } from "@/components/browser/browser-downloads";
import type { DownloadInfo } from "@/lib/browser-bridge-types";

import { createHookHarness } from "./helpers/react-hook-stub";

const REASON = "页面没有经过用户操作就自动发起了下载（已拦截；需要下载请再点一次页面上的下载按钮）";

const dl = (over: Partial<DownloadInfo> = {}): DownloadInfo => ({
  id: 1,
  fileName: "report.pdf",
  path: "/tmp/report.pdf",
  url: "https://example.com/report.pdf",
  state: "completed",
  receivedBytes: 2048,
  totalBytes: 2048,
  startedAt: 1000,
  ...over,
});
const blocked = (over: Partial<DownloadInfo> = {}): DownloadInfo =>
  dl({ id: 9, fileName: "x.bin", path: "", state: "blocked", receivedBytes: 0, totalBytes: 0, reason: REASON, ...over });

beforeEach(() => {
  toastMock.mockClear();
  toastMock.warning.mockClear();
  toastMock.success.mockClear();
  toastMock.error.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("showDownloadNotice：拦截 / 完成 / 中断的一次性提示", () => {
  const makeApi = () => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }) satisfies DownloadToastApi;

  it("blocked：warning「下载被拦截」，描述就是拦截原因（要告诉用户再点一次），多停留 10 秒；id 只含任务（同一任务的拦截提示合并，见下一条）", () => {
    const api = makeApi();
    showDownloadNotice("t1", { kind: "blocked", id: 9, fileName: "x.bin", reason: REASON }, api);
    expect(api.warning).toHaveBeenCalledTimes(1);
    expect(api.warning).toHaveBeenCalledWith("下载被拦截", { id: "browser-download-t1-blocked", description: REASON, duration: 10_000 });
    expect(api.success).not.toHaveBeenCalled();
    expect(api.error).not.toHaveBeenCalled();
  });

  it("同一任务的多次拦截共用一个 toast id（页面循环触发被拦下载时就地更新、不叠一摞）；不同任务互不合并；完成 / 中断的 id 仍按下载区分（评审 r63 P3-3）", () => {
    const api = makeApi();
    showDownloadNotice("t1", { kind: "blocked", id: 3, fileName: "a.bin", reason: REASON }, api);
    showDownloadNotice("t1", { kind: "blocked", id: 4, fileName: "b.bin", reason: REASON }, api);
    showDownloadNotice("t2", { kind: "blocked", id: 3, fileName: "a.bin", reason: REASON }, api);
    const ids = api.warning.mock.calls.map((c) => (c[1] as { id: string }).id);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    showDownloadNotice("t1", { kind: "completed", id: 5, fileName: "r1.pdf" }, api);
    showDownloadNotice("t1", { kind: "completed", id: 6, fileName: "r2.pdf" }, api);
    const doneIds = api.success.mock.calls.map((c) => (c[1] as { id: string }).id);
    expect(new Set(doneIds).size).toBe(2); // 两个文件的「已下载」不能互相顶掉
  });

  it("completed：success「已下载：文件名」+ 用户选的保存路径 + 「显示」动作（走 revealDownload，只传任务与下载 id、不传路径）", () => {
    const api = makeApi();
    showDownloadNotice("t1", { kind: "completed", id: 5, fileName: "report.pdf", path: "/Users/me/docs/report.pdf" }, api);
    expect(api.success).toHaveBeenCalledTimes(1);
    const [msg, opts] = api.success.mock.calls[0] as [string, { id: string; description: string; action: { label: string; onClick: () => void } }];
    expect(msg).toBe("已下载：report.pdf");
    expect(opts).toMatchObject({ id: "browser-download-t1-5-completed", description: "保存在 /Users/me/docs/report.pdf", action: { label: "显示" } });
    const reveal = vi.fn(async () => ({ ok: true as const }));
    vi.stubGlobal("window", { __browser: { revealDownload: reveal } });
    opts.action.onClick();
    expect(reveal).toHaveBeenCalledWith("t1", 5);
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it("completed 的「显示」：没有 revealDownload（老壳）→ 报错 toast，不抛", () => {
    const api = makeApi();
    showDownloadNotice("t1", { kind: "completed", id: 5, fileName: "report.pdf" }, api);
    const opts = api.success.mock.calls[0][1] as { action: { onClick: () => void } };
    vi.stubGlobal("window", { __browser: {} });
    expect(() => opts.action.onClick()).not.toThrow();
    expect(toastMock.error).toHaveBeenCalledWith("无法在文件夹中显示");
  });

  it("interrupted：error「下载中断：文件名」", () => {
    const api = makeApi();
    showDownloadNotice("t1", { kind: "interrupted", id: 3, fileName: "big.zip" }, api);
    expect(api.error).toHaveBeenCalledWith("下载中断：big.zip", { id: "browser-download-t1-3-interrupted" });
    expect(api.warning).not.toHaveBeenCalled();
    expect(api.success).not.toHaveBeenCalled();
  });

  it("文件名来自页面：展示前剥格式字符（U+202E 不能把 report.exe 反向显示成别的样子），剥完为空给占位名", () => {
    const api = makeApi();
    showDownloadNotice("t1", { kind: "completed", id: 1, fileName: "re\u202Eport.pdf" }, api);
    expect(api.success.mock.calls[0][0]).toBe("已下载：report.pdf");
    showDownloadNotice("t1", { kind: "interrupted", id: 2, fileName: "\u202E\u200B" }, api);
    expect(api.error.mock.calls[0][0]).toBe("下载中断：未命名文件");
  });

  it("默认走 sonner 的 toast：blocked → toast.warning", () => {
    showDownloadNotice("t1", { kind: "blocked", id: 1, fileName: "x.bin", reason: REASON });
    expect(toastMock.warning).toHaveBeenCalledWith("下载被拦截", expect.objectContaining({ description: REASON }));
  });
});

describe("useDownloadNotices：盯着下载表，只提示「变化」", () => {
  const setup = (initial: { taskId?: string; downloads: DownloadInfo[]; ready?: boolean }) => {
    const h = createHookHarness();
    let props = { taskId: "t1", ready: true, ...initial };
    const run = (next: Partial<typeof props> = {}) => {
      props = { ...props, ...next };
      h.render(() => useDownloadNotices(props.taskId, props.downloads, props.ready));
      h.flushEffects();
    };
    return { h, run };
  };

  it("首次挂载：表里已有的历史下载（含已拦的、已完成的）不弹；之后新出现的被拦下载弹一次，同一份数据再渲染不重复", () => {
    const history = [dl({ id: 1 }), blocked({ id: 2 })];
    const { run } = setup({ downloads: history });
    run();
    expect(toastMock.warning).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
    run({ downloads: [...history, blocked({ id: 3, fileName: "y.bin" })] });
    expect(toastMock.warning).toHaveBeenCalledTimes(1);
    expect(toastMock.warning).toHaveBeenCalledWith("下载被拦截", expect.objectContaining({ id: "browser-download-t1-blocked", description: REASON }));
    run({ downloads: [...history, blocked({ id: 3, fileName: "y.bin" })] }); // 新数组、同内容（状态推送每次都是新引用）
    expect(toastMock.warning).toHaveBeenCalledTimes(1);
  });

  it("进行中 → 完成：弹一次「已下载」；进行中 → 中断：弹「下载中断」；被取消 / 刚开始下载不弹", () => {
    const { run } = setup({ downloads: [] });
    run();
    const running = [dl({ id: 1, state: "progressing", receivedBytes: 10, totalBytes: 100 }), dl({ id: 2, fileName: "big.zip", state: "progressing", receivedBytes: 10, totalBytes: 100 })];
    run({ downloads: running });
    expect(toastMock.success).not.toHaveBeenCalled(); // 刚开始下载不弹
    run({ downloads: [dl({ id: 1, state: "completed" }), dl({ id: 2, fileName: "big.zip", state: "interrupted" }), dl({ id: 3, state: "cancelled" })] });
    expect(toastMock.success).toHaveBeenCalledTimes(1);
    expect(toastMock.success.mock.calls[0][0]).toBe("已下载：report.pdf");
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(toastMock.error.mock.calls[0][0]).toBe("下载中断：big.zip");
    expect(toastMock.warning).not.toHaveBeenCalled();
  });

  it("第一次看到的就是已完成的小文件（还没来得及推过进行中）也算新下载：弹「已下载」", () => {
    const { run } = setup({ downloads: [dl({ id: 1 })] });
    run();
    run({ downloads: [dl({ id: 1 }), dl({ id: 2, fileName: "tiny.txt" })] });
    expect(toastMock.success).toHaveBeenCalledTimes(1);
    expect(toastMock.success.mock.calls[0][0]).toBe("已下载：tiny.txt");
  });

  it("状态还没到（ready=false）：不登记也不提示——状态一到，表里的历史下载不会被当成新出现一股脑弹出来", () => {
    const { run } = setup({ downloads: [], ready: false });
    run();
    run({ downloads: [dl({ id: 1 }), blocked({ id: 2 })] }); // 仍未 ready：什么都不做
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.warning).not.toHaveBeenCalled();
    run({ ready: true }); // 状态到了：这一次只登记
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.warning).not.toHaveBeenCalled();
    run({ downloads: [dl({ id: 1 }), blocked({ id: 2 }), blocked({ id: 4, fileName: "z.bin" })] }); // 之后的新变化照常提示
    expect(toastMock.warning).toHaveBeenCalledTimes(1);
  });

  it("换任务：重新登记、不提示（新任务表里已有的下载不是新发生的）", () => {
    const { run } = setup({ downloads: [dl({ id: 1 })] });
    run();
    run({ taskId: "t2", downloads: [dl({ id: 5 }), blocked({ id: 6 })] });
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.warning).not.toHaveBeenCalled();
    run({ downloads: [dl({ id: 5 }), blocked({ id: 6 }), blocked({ id: 7 })] });
    expect(toastMock.warning).toHaveBeenCalledTimes(1);
    expect(toastMock.warning).toHaveBeenCalledWith("下载被拦截", expect.objectContaining({ id: "browser-download-t2-blocked" }));
  });

  it("StrictMode 双挂载（装 → 拆 → 再装）不重复提示", () => {
    const { h, run } = setup({ downloads: [dl({ id: 1 })] });
    run();
    h.strictRemount(); // 首次挂载后的双挂载：只是重新登记同一份表
    expect(toastMock.warning).not.toHaveBeenCalled();
    run({ downloads: [dl({ id: 1 }), blocked({ id: 2 })] });
    expect(toastMock.warning).toHaveBeenCalledTimes(1);
    h.strictRemount();
    expect(toastMock.warning).toHaveBeenCalledTimes(1);
  });
});
