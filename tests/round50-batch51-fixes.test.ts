/* eslint-disable @typescript-eslint/no-explicit-any -- 假 tab / 假会话与被测 .mjs 无类型声明 */
/**
 * 第 50 轮审计回归测试（Batch 51 · 活动日志、录制策略与闲置标签回收）：
 *  - [P1-1] ops/record.mjs：probeFocusSecretCdp 返回 "unknown" 时严格 fail-closed 丢帧，不再被 mergeVerdicts 降级为 "safe"
 *  - [P2-1] activity-log.mjs：滚动与输入合并校验 last.id > seenCursor，已读条目不再原地合并导致新操作静默丢失
 *  - [P2-2] record-policy.mjs：selectRecordingsToPrune 预扣受保护录制的 keep 与 maxTotalBytes 配额
 *  - [P3-1] tab-lifecycle.mjs：matchKeepAlive 剥离主机名末尾点号并忽略大小写；tick 中途切换档位立即中止旧计划
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createActivityLog } from "../electron-app/browser/activity-log.mjs";
import { OP_HELPERS } from "../electron-app/browser/index.mjs";
import { createHandlers, normalize } from "../electron-app/browser/ops/record.mjs";
import { selectRecordingsToPrune } from "../electron-app/browser/record-policy.mjs";
import { BrowserSession } from "../electron-app/browser/session.mjs";
import { createTabLifecycleScheduler, matchKeepAlive } from "../electron-app/browser/tab-lifecycle.mjs";

const jpeg = (tag = 1) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, tag), Buffer.from([0xff, 0xd9])]);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const makeRecEnv = async (focusMode: "unknown" | "secret" | "safe") => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "r50-rec-"));
  const clock = { now: 1_700_000_000_000 };
  const activityLog = createActivityLog({ now: () => clock.now });
  const listeners = new Set<(m: string, p: any, sid?: string | null) => void>();
  const destroyHooks = new Set<() => void>();
  const acks: unknown[] = [];
  const pageUrl = ["http:", "", "127.0.0.1:1", "login"].join("/");

  const tab: any = {
    id: "t1",
    url: pageUrl,
    title: "登录页",
    ready: Promise.resolve(),
    opener: null,
    pendingDialog: null,
    hadRecentGesture: vi.fn(() => true),
    navigate: vi.fn(async () => ({ url: pageUrl, title: "登录页", status: 200 })),
    setInputIgnored: vi.fn(async () => {}),
    releaseHeldButtons: vi.fn(async () => {}),
    overlaySetActive: vi.fn(async () => {}),
    overlayHide: vi.fn(async () => {}),
    moveToMain: vi.fn(),
    moveToParking: vi.fn(),
    setBounds: vi.fn(),
    setVisible: vi.fn(),
    capturePlaceholder: vi.fn(async () => ""),
    ensureCdp: vi.fn(async () => {}),
    cdpSessionIds: () => [null],
    onCdpEvent: (fn: (m: string, p: any, sid?: string | null) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    addDestroyHook: (fn: () => void) => {
      destroyHooks.add(fn);
      return () => destroyHooks.delete(fn);
    },
    destroy: vi.fn(() => {
      for (const h of [...destroyHooks]) h();
    }),
    info: (isActive: boolean) => ({
      id: "t1",
      url: pageUrl,
      title: "登录页",
      favicon: null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      isActive,
    }),
    send: vi.fn(async (method: string, params: any = {}) => {
      if (method === "Page.screencastFrameAck") {
        acks.push(params);
        return {};
      }
      if (method === "Runtime.evaluate") {
        // 焦点复核（probeFocusSecretCdp）查 document.activeElement
        if (params?.expression === "document.activeElement") {
          if (focusMode === "safe") return { result: { type: "object", subtype: "null", value: null } };
          return { result: { type: "object", subtype: "node", objectId: "node-1" } };
        }
        // 页内可见探针返回 safe，进入 closed-shadow 焦点复核分支
        return { result: { value: { state: "safe", opaque: 0, opaqueVisible: 0 } } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (focusMode === "unknown") {
          // 模拟 CDP 复核异常，使 probeFocusSecretCdp 返回 "unknown"
          throw new Error("closed shadow probe timeout");
        }
        // IS_FRAME_FN → false; NEXT_FOCUS_OPEN_FN → null; SECRET_ELEMENT_PROBE_SOURCE → true
        if (String(params?.functionDeclaration ?? "").includes("isFrameLikeTag") && params?.returnByValue === true) {
          return { result: { value: false } };
        }
        if (params?.returnByValue === false) {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return { result: { value: focusMode === "secret" } };
      }
      if (method === "DOM.describeNode") {
        return { node: { shadowRoots: [] } };
      }
      return {};
    }),
  };

  const host: any = {
    createTab: () => tab,
    getMainWindow: () => ({}),
    getParkingWindow: () => ({}),
    onChange: vi.fn(),
    emitEvent: vi.fn(),
    emitPicked: vi.fn(),
    startPicker: vi.fn(),
  };
  const session = new BrowserSession({ taskId: "task-r50", host, activityLog, graceMs: 8_000, now: () => clock.now });
  await session.openTab({});
  const handlers = createHandlers({
    requireSession: () => session,
    getConfig: () => ({}),
    scheduleState: vi.fn(),
    app: { getPath: () => userData },
    electron: { isAppUrl: () => false },
    addStateContributor: () => {},
    registerExt: () => {},
    log: () => {},
    now: () => clock.now,
    recordLimits: {},
    execFile: vi.fn(),
  } as any);
  cleanups.push(() => fs.rmSync(userData, { recursive: true, force: true }));

  const pushFrame = async (buf: Buffer) => {
    const before = acks.length;
    for (const l of [...listeners]) l("Page.screencastFrame", { data: buf.toString("base64"), sessionId: 1, metadata: {} }, null);
    await vi.waitFor(() => expect(acks.length).toBe(before + 1));
  };

  return {
    call: (args: Record<string, unknown>) => (handlers as any).record("task-r50", normalize("record", args, OP_HELPERS as any)),
    pushFrame,
  };
};

describe("Round 50 (Batch 51) · P1-1 ops/record probeSecret 对 closed-shadow unknown 严格 fail-closed", () => {
  it("probeFocusSecretCdp 返回 unknown 时必须丢弃该帧并记录 probe-unknown，绝不降级为 safe 写盘", async () => {
    const env = await makeRecEnv("unknown");
    await env.call({ action: "start" });
    await env.pushFrame(jpeg(1));
    const res = await env.call({ action: "stop" });

    expect(res.frames).toBe(0);
    expect(res.redactedFrames).toBe(1);
    const tl = JSON.parse(fs.readFileSync(res.timelineFile, "utf8"));
    expect(tl.markers.find((m: any) => m.type === "redacted-gap")?.text).toContain("probe-unknown");
  });

  it("probeFocusSecretCdp 返回 secret 时丢帧；返回 safe 时正常写盘", async () => {
    const secretEnv = await makeRecEnv("secret");
    await secretEnv.call({ action: "start" });
    await secretEnv.pushFrame(jpeg(2));
    const secretRes = await secretEnv.call({ action: "stop" });
    expect(secretRes.frames).toBe(0);
    expect(secretRes.redactedFrames).toBe(1);

    const safeEnv = await makeRecEnv("safe");
    await safeEnv.call({ action: "start" });
    await safeEnv.pushFrame(jpeg(3));
    const safeRes = await safeEnv.call({ action: "stop" });
    expect(safeRes.frames).toBe(1);
    expect(safeRes.redactedFrames).toBe(0);
  });
});

describe("Round 50 (Batch 51) · P2-1 activity-log 已读条目不原地合并，避免新操作静默丢失", () => {
  it("连续滚动在 markSeen 之前合并，在 markSeen 之后另起新条目并被 unseenUserEntries 捕获", () => {
    let t = 10_000;
    const log = createActivityLog({ now: () => t });
    const pageUrl = ["https:", "", "site.test", "doc"].join("/");

    const e1 = log.ingest({ type: "scroll", tabId: "t1", url: pageUrl, scroll: { ratio: 0.2 }, ts: t });
    t += 200;
    const e2 = log.ingest({ type: "scroll", tabId: "t1", url: pageUrl, scroll: { ratio: 0.4 }, ts: t });
    expect(e2.id).toBe(e1.id);
    expect(log.pendingCount()).toBe(1);

    // AI 标记已读
    log.markSeen();
    expect(log.pendingCount()).toBe(0);

    // 紧接着用户继续滚动同一 tab：不得原地合并到已读的 e1
    t += 200;
    const e3 = log.ingest({ type: "scroll", tabId: "t1", url: pageUrl, scroll: { ratio: 0.8 }, ts: t });
    expect(e3.id).toBeGreaterThan(e1.id);
    expect(log.pendingCount()).toBe(1);
    expect(log.unseenUserEntries().map((x: { id: number }) => x.id)).toEqual([e3.id]);
  });

  it("同一输入框 1.5s 内连续输入在 markSeen 之前合并，在 markSeen 之后另起新条目", () => {
    let t = 20_000;
    const log = createActivityLog({ now: () => t });
    const pageUrl = ["https:", "", "site.test", "form"].join("/");
    const target = { tag: "input", role: "textbox", name: "搜索", fieldName: "q", inputType: "text" };

    const e1 = log.ingest({ type: "input", tabId: "t1", url: pageUrl, target, valueLength: 2, ts: t });
    t += 300;
    const e2 = log.ingest({ type: "input", tabId: "t1", url: pageUrl, target, valueLength: 4, ts: t });
    expect(e2.id).toBe(e1.id);
    expect(log.pendingCount()).toBe(1);

    log.markSeen();
    expect(log.pendingCount()).toBe(0);

    // 仍在 1500ms 窗口内，但 last 已被 AI 读过 → 必须另起新条目
    t += 300;
    const e3 = log.ingest({ type: "input", tabId: "t1", url: pageUrl, target, valueLength: 7, ts: t });
    expect(e3.id).toBeGreaterThan(e1.id);
    expect(log.pendingCount()).toBe(1);
    expect(log.unseenUserEntries().map((x: { id: number }) => x.id)).toEqual([e3.id]);
  });
});

describe("Round 50 (Batch 51) · P2-2 record-policy selectRecordingsToPrune 预扣受保护录制配额", () => {
  it("较旧的受保护录制先占用 keep 与 maxTotalBytes，确保最终保留总数与总字节不超限", () => {
    const entries = [
      { name: "rec-20261219-100003-aaaaaa", mtimeMs: 3000, bytes: 60 },
      { name: "rec-20261219-100002-bbbbbb", mtimeMs: 2000, bytes: 60 },
      { name: "rec-20261219-100001-cccccc", mtimeMs: 1000, bytes: 50 }, // 最旧但受保护
    ];

    // keep=2, maxTotalBytes=100：受保护的 cccccc（50B）预扣 1 个名额 + 50B，剩余配额 1 个名额 + 50B；
    // 两个 60B 的新录制均会超出 maxTotalBytes，必须全部删除
    const prunedByBytes = selectRecordingsToPrune(entries, {
      keep: 2,
      maxTotalBytes: 100,
      protect: ["rec-20261219-100001-cccccc"],
    });
    expect(prunedByBytes).toEqual(["rec-20261219-100002-bbbbbb", "rec-20261219-100003-aaaaaa"]);

    // keep=2, maxTotalBytes=200：受保护的 cccccc 预扣 1 个名额，仅保留最新的 aaaaaa，删掉 bbbbbb
    const prunedByKeep = selectRecordingsToPrune(entries, {
      keep: 2,
      maxTotalBytes: 200,
      protect: ["rec-20261219-100001-cccccc"],
    });
    expect(prunedByKeep).toEqual(["rec-20261219-100002-bbbbbb"]);
  });
});

describe("Round 50 (Batch 51) · P3-1 tab-lifecycle 保活主机名末尾点号与档位切换中止旧计划", () => {
  it("matchKeepAlive 剥离 URL 主机名末尾点号，并兼容未规整的大小写清单项", () => {
    const trailingDotUrl = ["https:", "", "site.test.", "dashboard"].join("/");
    const subTrailingDotUrl = ["https:", "", "app.site.test.", "settings"].join("/");
    const portUrl = ["https:", "", "Sub.Site.TEST.:8443", "x"].join("/");

    expect(matchKeepAlive(trailingDotUrl, ["site.test"])).toBe(true);
    expect(matchKeepAlive(trailingDotUrl, [".site.test"])).toBe(true);
    expect(matchKeepAlive(subTrailingDotUrl, ["SITE.TEST"])).toBe(true);
    expect(matchKeepAlive(subTrailingDotUrl, [".SITE.TEST"])).toBe(false);
    expect(matchKeepAlive(portUrl, ["SITE.TEST:8443"])).toBe(true);
  });

  it("tick() 中途将档位从 aggressive 切为 balanced 时立即中止旧计划，不再继续回收后续标签", async () => {
    let mode: "aggressive" | "balanced" = "aggressive";
    const now = 1_000_000_000;
    // 两个标签都闲置 7 分钟：aggressive（5 分钟）会选中两个，balanced（15 分钟）一个都不该选
    const idle7Min = now - 7 * 60_000;
    const discardedKeys: string[] = [];
    const pageA = ["https:", "", "a.site.test", ""].join("/");
    const pageB = ["https:", "", "b.site.test", ""].join("/");

    const scheduler = createTabLifecycleScheduler({
      now: () => now,
      getMode: () => mode,
      getKeepAlive: () => [],
      listSnapshots: () => [
        {
          key: "tab-a",
          url: pageA,
          discarded: false,
          visible: false,
          lastUsedAt: idle7Min - 10_000,
          pid: 101,
          blockers: [],
          discard: async () => {
            discardedKeys.push("tab-a");
            // 回收第一个标签的过程中，用户把档位放宽为 balanced
            mode = "balanced";
            return { ok: true };
          },
        },
        {
          key: "tab-b",
          url: pageB,
          discarded: false,
          visible: false,
          lastUsedAt: idle7Min,
          pid: 102,
          blockers: [],
          discard: async () => {
            discardedKeys.push("tab-b");
            return { ok: true };
          },
        },
      ],
    });

    const result = await scheduler.tick();
    expect(discardedKeys).toEqual(["tab-a"]);
    expect(result.discarded).toEqual([{ key: "tab-a", reason: "idle" }]);
  });
});
