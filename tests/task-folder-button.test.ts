/**
 * 对话页头的「任务文件夹」图标（评审 r54 P2-1）。
 *
 * 背景：AI 存的浏览器截图 / PDF 落在任务数据目录的 `browser-saves/`，聊天里用户只看到路径；
 * 任务页头有「任务文件夹」按钮，对话页头（ChatView）原先没有任何入口。
 * 「打开」的逻辑抽成 `useOpenTaskFolder`，任务页按钮与对话页图标共用——这里真跑 hook（桩 dispatcher + 假 fetch），
 * 再用服务端渲染看图标本身；ChatView 的接线是源码字面断言（整页渲染要拉起一大堆 hook，不值得）。
 */
import fs from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHookHarness } from "./helpers/react-hook-stub";

const h = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: h.toastError } }));

import { TaskFolderIconButton, useOpenTaskFolder } from "@/components/tasks/task-utility-actions";

const DIR = "/Users/me/Library/Application Support/fe-ai-flow/data/tasks/t_1";

type FetchArgs = [input: string, init: { method: string; headers: Record<string, string>; body: string }];

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  h.toastError.mockReset();
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useOpenTaskFolder", () => {
  it("open()：POST /api/system/open-path，body 里是 taskDirPath（去掉首尾空白）", async () => {
    const harness = createHookHarness();
    const api = harness.render(() => useOpenTaskFolder(`  ${DIR}  `));
    expect(api.available).toBe(true);
    await api.open();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as FetchArgs;
    expect(url).toBe("/api/system/open-path");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ path: DIR });
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("没有路径（还没水合 / 取不到）：available=false，open() 什么都不发", async () => {
    for (const value of [undefined, "", "   "]) {
      const harness = createHookHarness();
      const api = harness.render(() => useOpenTaskFolder(value));
      expect(api.available, String(value)).toBe(false);
      await api.open();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("打开中再点不重复发请求；结束后 opening 复位、可以再点", async () => {
    let release: (v: { ok: boolean }) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (release = resolve as typeof release)));
    const harness = createHookHarness();
    const render = () => harness.render(() => useOpenTaskFolder(DIR));
    const first = render();
    const pending = first.open();
    expect(render().opening).toBe(true);
    await render().open(); // 打开中：直接返回
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release({ ok: true });
    await pending;
    expect(render().opening).toBe(false);
    await render().open();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("失败：弹 toast「打开任务文件夹失败：<原因>」，不抛；原因优先取接口返回的 error，其次 HTTP 状态码，其次异常信息", async () => {
    const harness = createHookHarness();
    const run = async () => {
      await harness.render(() => useOpenTaskFolder(DIR)).open();
    };
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: "path 必须是绝对路径" }) });
    await run();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => { throw new Error("not json"); } });
    await run();
    fetchMock.mockRejectedValueOnce(new Error("网络断了"));
    await run();
    expect(h.toastError.mock.calls.map((c) => c[0])).toEqual([
      "打开任务文件夹失败：path 必须是绝对路径",
      "打开任务文件夹失败：HTTP 500",
      "打开任务文件夹失败：网络断了",
    ]);
  });
});

describe("TaskFolderIconButton", () => {
  it("有路径：渲染一个带 aria-label 的图标按钮；没有路径：什么都不渲染", () => {
    const withDir = renderToStaticMarkup(createElement(TaskFolderIconButton, { task: { taskDirPath: DIR } }));
    expect(withDir).toContain('aria-label="打开对话文件夹"');
    expect(withDir).toContain("<svg");
    expect(withDir).not.toMatch(/\sdisabled=""/); // 样式类里有 disabled: 前缀，要认属性本身
    expect(renderToStaticMarkup(createElement(TaskFolderIconButton, { task: {} }))).toBe("");
    expect(renderToStaticMarkup(createElement(TaskFolderIconButton, { task: { taskDirPath: "  " } }))).toBe("");
  });
});

describe("接线（源码字面断言：只管「放在哪」，行为见上）", () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

  it("ChatView 页头右上角挂着它；任务页仍用原来的「任务文件夹」按钮（TaskUtilityActions）", () => {
    const chat = read("src/components/tasks/chat-view.tsx");
    expect(chat).toMatch(/import \{ TaskFolderIconButton \} from "@\/components\/tasks\/task-utility-actions";/);
    expect(chat).toMatch(/<TaskFolderIconButton task=\{task\} \/>\s*\{\/\* 内置浏览器入口/);
    const page = read("src/app/tasks/[id]/page.tsx");
    expect(page).toMatch(/<TaskUtilityActions task=\{task\}/);
    expect(page).not.toContain("TaskFolderIconButton");
  });
});
