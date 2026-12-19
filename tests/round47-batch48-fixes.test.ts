import { describe, expect, it, vi } from "vitest";

import { MAX_BREAKPOINTS, pausedMessage } from "../electron-app/browser/debug-policy.mjs";
import { decideDownload } from "../electron-app/browser/download-policy.mjs";
import { createDownloadRegistry, sanitizeDownloadUrl } from "../electron-app/browser/downloads.mjs";
import { createHandlers } from "../electron-app/browser/ops/debug.mjs";
import { BrowserError } from "../electron-app/browser/server-channel.mjs";

const APP_ORIGIN = ["http:", "", "127.0.0.1:8876"].join("/");
const SITE_ORIGIN = ["https:", "", "site.example.test"].join("/");

const abortable = <T,>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new BrowserError("CANCELLED", "aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new BrowserError("CANCELLED", "aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
};

type FakeTab = {
  id: string;
  url: string;
  ext: Map<string, unknown>;
  debugPause: Record<string, unknown> | null;
  getExt: <T>(key: string, factory: () => T) => T;
  send: ReturnType<typeof vi.fn>;
  onCdpEvent: (fn: (method: string, params: Record<string, unknown>, sid?: string | null) => void) => () => void;
  addSessionHook: (fn: (sid: string | null) => Promise<void> | void) => () => void;
  cdpSessionIds: () => Array<string | null>;
  emitCdp: (method: string, params: Record<string, unknown>, sid?: string | null) => void;
  ensureCdp: () => Promise<void>;
};

const makeDebugEnv = (opts?: {
  evaluateEnabled?: boolean;
  promptRequest?: (spec: Record<string, unknown>) => Promise<Record<string, unknown>>;
  sendImpl?: (method: string, params: Record<string, unknown>, sid?: string | null) => Promise<unknown>;
}) => {
  const cdpListeners = new Set<(method: string, params: Record<string, unknown>, sid?: string | null) => void>();
  const sessionHooks = new Set<(sid: string | null) => Promise<void> | void>();
  const ext = new Map<string, unknown>();
  const send = vi.fn(async (method: string, params: Record<string, unknown> = {}, sid: string | null = null) => {
    if (opts?.sendImpl) return opts.sendImpl(method, params, sid);
    if (method === "Debugger.enable") return {};
    return {};
  });

  const tab: FakeTab = {
    id: "t1",
    url: `${SITE_ORIGIN}/app`,
    ext,
    debugPause: null,
    getExt<T>(key: string, factory: () => T): T {
      if (!ext.has(key)) ext.set(key, factory());
      return ext.get(key) as T;
    },
    send,
    onCdpEvent: (fn) => {
      cdpListeners.add(fn);
      return () => cdpListeners.delete(fn);
    },
    addSessionHook: (fn) => {
      sessionHooks.add(fn);
      return () => sessionHooks.delete(fn);
    },
    cdpSessionIds: () => [null],
    emitCdp: (method, params, sid = null) => {
      for (const fn of [...cdpListeners]) fn(method, params, sid);
    },
    ensureCdp: async () => {},
  };

  const sessionExt = new Map<string, unknown>();
  const session = {
    taskId: "task-r47",
    controller: "ai",
    tabs: [tab],
    activeTabId: tab.id,
    activeTab: tab,
    getTab: () => tab,
    getExt<T>(key: string, factory: () => T): T {
      if (!sessionExt.has(key)) sessionExt.set(key, factory());
      return sessionExt.get(key) as T;
    },
    activityLog: { addAI: vi.fn(), addSystem: vi.fn() },
    host: {
      isEvaluateEnabled: () => opts?.evaluateEnabled ?? true,
      onChange: vi.fn(),
    },
    prompts: {
      request: opts?.promptRequest ?? (async () => ({ action: "task" })),
    },
  };

  const handlers = createHandlers({
    requireSession: () => session,
    abortable,
    scheduleState: vi.fn(),
    electron: {
      isAppUrl: (u: string) => typeof u === "string" && u.startsWith(APP_ORIGIN),
    },
    log: () => {},
  });

  return { handlers, session, tab, send };
};

describe("Round 47 / Batch 48 fixes", () => {
  describe("P1-1: ops/debug.mjs setBreakpoint concurrency, orphan cleanup & urlRegex app guard", () => {
    it("enforces MAX_BREAKPOINTS under concurrent set_breakpoint calls", async () => {
      let seq = 0;
      const resolvers: Array<() => void> = [];
      const { handlers } = makeDebugEnv({
        sendImpl: async (method) => {
          if (method === "Debugger.setBreakpointByUrl") {
            const id = `cdp-${++seq}`;
            await new Promise<void>((resolve) => {
              resolvers.push(resolve);
            });
            return { breakpointId: id, locations: [] };
          }
          return {};
        },
      });

      const totalCalls = MAX_BREAKPOINTS + 5;
      const settledPromise = Promise.allSettled(
        Array.from({ length: totalCalls }, (_, i) =>
          handlers.debug("task-r47", { action: "set_breakpoint", url: `${SITE_ORIGIN}/f${i}.js`, line: 1 }, undefined),
        ),
      );

      // Wait until the first MAX_BREAKPOINTS calls are in-flight
      await new Promise((r) => setTimeout(r, 20));
      while (resolvers.length > 0) resolvers.shift()?.();

      const results = await settledPromise;
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      expect(fulfilled).toHaveLength(MAX_BREAKPOINTS);
      expect(rejected).toHaveLength(5);
      for (const r of rejected) {
        if (r.status === "rejected") {
          expect(String(r.reason?.message ?? r.reason)).toMatch(/最多 20 个断点/);
        }
      }
    });

    it("removes orphan CDP breakpoint when setBreakpointByUrl resolves after signal abort", async () => {
      let resolveBp!: (v: { breakpointId: string; locations: unknown[] }) => void;
      const { handlers, send } = makeDebugEnv({
        sendImpl: async (method) => {
          if (method === "Debugger.setBreakpointByUrl") {
            return new Promise((resolve) => {
              resolveBp = resolve;
            });
          }
          return {};
        },
      });

      const ac = new AbortController();
      const p = handlers.debug("task-r47", { action: "set_breakpoint", url: `${SITE_ORIGIN}/a.js`, line: 10 }, ac.signal);

      // Allow ensureActive and tab.send("Debugger.setBreakpointByUrl") to start
      await new Promise((r) => setTimeout(r, 10));
      ac.abort(new BrowserError("CANCELLED", "cancelled"));
      await expect(p).rejects.toMatchObject({ code: "CANCELLED" });

      // Now CDP responds late with a breakpointId -> must trigger compensating removeBreakpoint
      resolveBp({ breakpointId: "cdp-orphan-1", locations: [] });
      await new Promise((r) => setTimeout(r, 10));

      expect(send).toHaveBeenCalledWith("Debugger.removeBreakpoint", { breakpointId: "cdp-orphan-1" });
      const list = (await handlers.debug("task-r47", { action: "list_breakpoints" }, undefined)) as { count: number };
      expect(list.count).toBe(0);
    });

    it("blocks urlRegex breakpoint if any bound script location hits isAppUrl and removes the CDP breakpoint", async () => {
      const { handlers, tab, send } = makeDebugEnv({
        sendImpl: async (method) => {
          if (method === "Debugger.setBreakpointByUrl") {
            return {
              breakpointId: "cdp-app-hit",
              locations: [{ scriptId: "s-app", lineNumber: 0, columnNumber: 0 }],
            };
          }
          return {};
        },
      });

      // Prime hub via pause_on_exception so scriptParsed is recorded
      await handlers.debug("task-r47", { action: "pause_on_exception", state: "none" }, undefined);
      tab.emitCdp("Debugger.scriptParsed", { scriptId: "s-app", url: `${APP_ORIGIN}/_next/static/app.js` });

      await expect(
        handlers.debug("task-r47", { action: "set_breakpoint", urlRegex: ".*app\\.js", line: 1 }, undefined),
      ).rejects.toMatchObject({ code: "URL_BLOCKED" });

      expect(send).toHaveBeenCalledWith("Debugger.removeBreakpoint", { breakpointId: "cdp-app-hit" });
      const list = (await handlers.debug("task-r47", { action: "list_breakpoints" }, undefined)) as { count: number };
      expect(list.count).toBe(0);
    });
  });

  describe("P2-1: ops/debug.mjs scope rejects stale pause context after re-pause during approval", () => {
    it("throws TIMEOUT if page resumed and paused at a new location while waiting for scope approval", async () => {
      let resolvePrompt!: (v: { action: string }) => void;
      const { handlers, tab, send } = makeDebugEnv({
        evaluateEnabled: false,
        promptRequest: () =>
          new Promise((resolve) => {
            resolvePrompt = resolve;
          }),
      });

      await handlers.debug("task-r47", { action: "pause_on_exception", state: "none" }, undefined);
      tab.emitCdp("Debugger.scriptParsed", { scriptId: "s1", url: `${SITE_ORIGIN}/a.js` });
      tab.emitCdp("Debugger.paused", {
        reason: "other",
        callFrames: [
          {
            functionName: "oldFn",
            location: { scriptId: "s1", lineNumber: 1, columnNumber: 0 },
            scopeChain: [{ type: "local", object: { objectId: "obj-old" } }],
          },
        ],
      });

      const scopePromise = handlers.debug("task-r47", { action: "scope", frame: 0, depth: 1, maxVars: 20 }, undefined);
      await new Promise((r) => setTimeout(r, 10));

      // Page resumes and pauses at a brand new pause event before approval resolves
      tab.emitCdp("Debugger.resumed", {});
      tab.emitCdp("Debugger.paused", {
        reason: "other",
        callFrames: [
          {
            functionName: "newFn",
            location: { scriptId: "s1", lineNumber: 9, columnNumber: 0 },
            scopeChain: [{ type: "local", object: { objectId: "obj-new" } }],
          },
        ],
      });

      resolvePrompt({ action: "task" });
      await expect(scopePromise).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(send).not.toHaveBeenCalledWith("Runtime.getProperties", expect.anything(), expect.anything());
    });
  });

  describe("P2-2: downloads.mjs sanitizeDownloadUrl fallback & case-insensitive hasPath", () => {
    it("strips userinfo in malformed URLs that fall into the catch branch", () => {
      const malformed = ["https:", "", "alice:supersecret@bad[host]", "a.zip?token=1#frag"].join("/");
      const out = sanitizeDownloadUrl(malformed);
      expect(out).not.toContain("alice");
      expect(out).not.toContain("supersecret");
      expect(out).not.toContain("token=1");
      expect(out).not.toContain("#frag");
      expect(out).toBe(["https:", "", "bad[host]", "a.zip"].join("/"));
    });

    it("detects case-variant path collisions when caseInsensitive is true", () => {
      const regInsensitive = createDownloadRegistry({ caseInsensitive: true });
      regInsensitive.addStarted({ fileName: "Report.pdf", path: "/dl/Report.pdf", url: `${SITE_ORIGIN}/Report.pdf` });
      expect(regInsensitive.hasPath("/dl/report.pdf")).toBe(true);
      expect(regInsensitive.hasPath("/dl/REPORT.PDF")).toBe(true);
      expect(regInsensitive.hasPath("/dl/other.pdf")).toBe(false);

      const regSensitive = createDownloadRegistry({ caseInsensitive: false });
      regSensitive.addStarted({ fileName: "Report.pdf", path: "/dl/Report.pdf", url: `${SITE_ORIGIN}/Report.pdf` });
      expect(regSensitive.hasPath("/dl/report.pdf")).toBe(false);
      expect(regSensitive.hasPath("/dl/Report.pdf")).toBe(true);
    });
  });

  describe("P3-1: decideDownload fail-closed counts & pausedMessage self-redaction", () => {
    it("fails closed when activeCount or recentCount is non-finite", () => {
      const r1 = decideDownload({ hasUserGesture: true, totalBytes: 100, activeCount: Number.NaN, recentCount: 0 });
      expect(r1).toMatchObject({ allow: false, code: "too-many-active" });

      const r2 = decideDownload({ hasUserGesture: true, totalBytes: 100, activeCount: 0, recentCount: Number.NaN });
      expect(r2).toMatchObject({ allow: false, code: "too-frequent" });

      const r3 = decideDownload({
        hasUserGesture: true,
        totalBytes: 100,
        activeCount: Number.POSITIVE_INFINITY,
        recentCount: 0,
      });
      expect(r3).toMatchObject({ allow: false, code: "too-many-active" });
    });

    it("redacts secrets and strips control/bidi characters in pausedMessage", () => {
      const msg = pausedMessage({
        url: `${SITE_ORIGIN}/app.js?token=ghp_1234567890abcdefghijklmnop1234567890\r\n\u202efake`,
        line: 42,
      });
      expect(msg).not.toContain("ghp_1234567890");
      expect(msg).not.toMatch(/[\r\n\u202e]/);
      expect(msg).toContain(":42");
    });
  });
});
