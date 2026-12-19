import { describe, expect, it, vi } from "vitest";
import { createHandlers as createStorageHandlers } from "../electron-app/browser/ops/storage.mjs";
import { createHandlers as createInputHandlers, isFatalFillError, peekHeldButtons } from "../electron-app/browser/ops/input.mjs";
import { BrowserError } from "../electron-app/browser/server-channel.mjs";

const makeUrl = (proto: string, host: string, p = "") => [proto, "", host, ...(p ? [p] : [])].join("/");

describe("Round 55 (Batch 56) fixes", () => {
  describe("[P1-1] ops/storage.mjs cookies_set host-only & clear_site same-host app cookie protection", () => {
    const makeStorageSetup = (opts: { tabUrl: string; isAppUrl: (u: string) => boolean; checkAiUrl?: (u: string) => string }) => {
      const setCalls: unknown[] = [];
      const clearStorageCalls: unknown[] = [];
      const jar = {
        get: vi.fn(async () => []),
        set: vi.fn(async (c: unknown) => {
          setCalls.push(c);
        }),
        remove: vi.fn(async () => {}),
      };
      const tab = {
        id: "t1",
        url: opts.tabUrl,
        incognito: false,
        ensureCdp: async () => {},
        send: async (m: string) => {
          if (m === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } };
          if (m === "Storage.getStorageKeyForFrame") return { storageKey: `${opts.tabUrl}/` };
          if (m === "DOMStorage.getDOMStorageItems") return { entries: [] };
          return {};
        },
        wc: {
          session: {
            cookies: jar,
            clearStorageData: vi.fn(async (arg: unknown) => {
              clearStorageCalls.push(arg);
            }),
          },
        },
      };
      const session = {
        taskId: "t-storage",
        controller: "ai",
        getTab: () => tab,
        activityLog: { addAI: vi.fn() },
        runAction: async (_meta: unknown, fn: (ctx: unknown) => Promise<unknown>) =>
          fn({ tab, check: () => {}, describe: () => {}, signal: undefined }),
      };
      const handlers = createStorageHandlers({
        requireSession: () => session,
        getConfig: () => ({ storageAccess: true }),
        abortable: <T>(p: Promise<T>) => p,
        scheduleState: vi.fn(),
        checkAiUrl: opts.checkAiUrl ?? ((u: string) => u),
        electron: { isAppUrl: opts.isAppUrl },
      });
      return { handlers, setCalls, clearStorageCalls, jar };
    };

    it("cookies_set blocks host-only cookie (omitted domain) when baseHost matches app cookie domain (different port)", async () => {
      // Simulate Flowship running on localhost:3000 (isAppCookieDomain probes http://localhost/ & :8676/:8776/:8876)
      // while target URL is localhost:8080 (passes checkAiUrl because port differs from Flowship's port)
      const targetUrl = makeUrl("http:", "localhost:8080", "app");
      const { handlers, setCalls } = makeStorageSetup({
        tabUrl: targetUrl,
        isAppUrl: (u) => {
          try {
            return new URL(u).hostname === "localhost";
          } catch {
            return false;
          }
        },
      });

      await expect(
        handlers.storage(
          "t-storage",
          { action: "cookies_set", cookie: { name: "sid", value: "injected", path: "/", secure: false, httpOnly: false } },
          undefined,
        ),
      ).rejects.toMatchObject({ code: "URL_BLOCKED" });
      expect(setCalls).toHaveLength(0);
    });

    it("clear_site excludes cookies from clearStorageData when site.host matches app cookie domain", async () => {
      const targetUrl = makeUrl("http:", "localhost:8080");
      const { handlers, clearStorageCalls } = makeStorageSetup({
        tabUrl: targetUrl,
        isAppUrl: (u) => {
          try {
            return new URL(u).hostname === "localhost";
          } catch {
            return false;
          }
        },
      });

      await handlers.storage("t-storage", { action: "clear_site" }, undefined);
      expect(clearStorageCalls).toHaveLength(1);
      const arg = clearStorageCalls[0] as { origin: string; storages?: string[] };
      expect(arg.origin).toBe(targetUrl);
      expect(Array.isArray(arg.storages)).toBe(true);
      expect(arg.storages).not.toContain("cookies");
      expect(arg.storages).toContain("localstorage");
      expect(arg.storages).toContain("indexdb");
    });

    it("clear_site clears all storage types (no storages restriction) for non-app hosts", async () => {
      const targetUrl = makeUrl("https:", "example.test");
      const { handlers, clearStorageCalls } = makeStorageSetup({
        tabUrl: targetUrl,
        isAppUrl: () => false,
      });

      await handlers.storage("t-storage", { action: "clear_site" }, undefined);
      expect(clearStorageCalls).toEqual([{ origin: targetUrl }]);
    });
  });

  describe("[P1-2] ops/storage.mjs isAppUrl wrapper fails closed on exception", () => {
    it("rejects cookies_set and excludes cookies in cookies_list when deps.electron.isAppUrl throws", async () => {
      const targetUrl = makeUrl("https:", "site.test");
      const setCalls: unknown[] = [];
      const tab = {
        id: "t1",
        url: targetUrl,
        incognito: false,
        wc: {
          session: {
            cookies: {
              get: vi.fn(async () => [{ name: "a", value: "1", domain: "site.test", path: "/" }]),
              set: vi.fn(async (c: unknown) => {
                setCalls.push(c);
              }),
            },
          },
        },
      };
      const session = {
        taskId: "t-failclosed",
        controller: "ai",
        getTab: () => tab,
        activityLog: { addAI: vi.fn() },
        runAction: async (_meta: unknown, fn: (ctx: unknown) => Promise<unknown>) =>
          fn({ tab, check: () => {}, describe: () => {}, signal: undefined }),
      };
      const handlers = createStorageHandlers({
        requireSession: () => session,
        getConfig: () => ({ storageAccess: true }),
        abortable: <T>(p: Promise<T>) => p,
        scheduleState: vi.fn(),
        checkAiUrl: (u: string) => u,
        electron: {
          isAppUrl: () => {
            throw new Error("boom");
          },
        },
      });

      const listRes = (await handlers.storage("t-failclosed", { action: "cookies_list" }, undefined)) as { cookies: unknown[] };
      expect(listRes.cookies).toEqual([]);

      await expect(
        handlers.storage(
          "t-failclosed",
          { action: "cookies_set", cookie: { name: "a", value: "1", path: "/", secure: false, httpOnly: false } },
          undefined,
        ),
      ).rejects.toMatchObject({ code: "URL_BLOCKED" });
      expect(setCalls).toHaveLength(0);
    });
  });

  describe("[P2-1] ops/storage.mjs ref-counts DOMStorage and IndexedDB CDP domains across concurrent calls", () => {
    it("enables DOMStorage once and disables only after all overlapping calls finish", async () => {
      const targetUrl = makeUrl("https:", "concurrent.test");
      let domEnabled = false;
      const events: string[] = [];
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((r) => {
        releaseSecond = r;
      });
      let getCall = 0;

      const tab = {
        id: "t1",
        url: targetUrl,
        incognito: false,
        ensureCdp: async () => {},
        send: async (m: string) => {
          events.push(m);
          if (m === "DOMStorage.enable") {
            domEnabled = true;
            return {};
          }
          if (m === "DOMStorage.disable") {
            domEnabled = false;
            return {};
          }
          if (m === "DOMStorage.getDOMStorageItems") {
            if (!domEnabled) throw new Error("DOMStorage domain is not enabled");
            getCall += 1;
            if (getCall === 2) {
              await secondGate;
              if (!domEnabled) throw new Error("DOMStorage disabled mid-flight");
            }
            return { entries: [["k", "v"]] };
          }
          return {};
        },
      };
      const session = {
        taskId: "t-conc",
        controller: "ai",
        getTab: () => tab,
        activityLog: { addAI: vi.fn() },
      };
      const handlers = createStorageHandlers({
        requireSession: () => session,
        getConfig: () => ({ storageAccess: false }),
        abortable: <T>(p: Promise<T>) => p,
        scheduleState: vi.fn(),
        checkAiUrl: (u: string) => u,
        electron: { isAppUrl: () => false },
      });

      const p1 = handlers.storage("t-conc", { action: "storage_list", area: "local" }, undefined);
      const p2 = handlers.storage("t-conc", { action: "storage_list", area: "local" }, undefined);

      await p1;
      // After p1 finishes, p2 is still in flight so DOMStorage must remain enabled
      expect(domEnabled).toBe(true);
      expect(events.filter((e) => e === "DOMStorage.enable")).toHaveLength(1);
      expect(events.filter((e) => e === "DOMStorage.disable")).toHaveLength(0);

      releaseSecond();
      await p2;
      expect(domEnabled).toBe(false);
      expect(events.filter((e) => e === "DOMStorage.enable")).toHaveLength(1);
      expect(events.filter((e) => e === "DOMStorage.disable")).toHaveLength(1);
    });

    it("enables IndexedDB once and disables only after all overlapping idb_list calls finish", async () => {
      const targetUrl = makeUrl("https:", "concurrent-idb.test");
      let idbEnabled = false;
      const events: string[] = [];
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((r) => {
        releaseSecond = r;
      });
      let reqCall = 0;

      const tab = {
        id: "t1",
        url: targetUrl,
        incognito: false,
        ensureCdp: async () => {},
        send: async (m: string) => {
          events.push(m);
          if (m === "IndexedDB.enable") {
            idbEnabled = true;
            return {};
          }
          if (m === "IndexedDB.disable") {
            idbEnabled = false;
            return {};
          }
          if (m === "IndexedDB.requestDatabaseNames") {
            if (!idbEnabled) throw new Error("IndexedDB domain is not enabled");
            reqCall += 1;
            if (reqCall === 2) {
              await secondGate;
              if (!idbEnabled) throw new Error("IndexedDB disabled mid-flight");
            }
            return { databaseNames: [] };
          }
          return {};
        },
      };
      const session = {
        taskId: "t-idb",
        controller: "ai",
        getTab: () => tab,
        activityLog: { addAI: vi.fn() },
      };
      const handlers = createStorageHandlers({
        requireSession: () => session,
        getConfig: () => ({ storageAccess: false }),
        abortable: <T>(p: Promise<T>) => p,
        scheduleState: vi.fn(),
        checkAiUrl: (u: string) => u,
        electron: { isAppUrl: () => false },
      });

      const p1 = handlers.storage("t-idb", { action: "idb_list" }, undefined);
      const p2 = handlers.storage("t-idb", { action: "idb_list" }, undefined);

      await p1;
      expect(idbEnabled).toBe(true);
      expect(events.filter((e) => e === "IndexedDB.enable")).toHaveLength(1);
      expect(events.filter((e) => e === "IndexedDB.disable")).toHaveLength(0);

      releaseSecond();
      await p2;
      expect(idbEnabled).toBe(false);
      expect(events.filter((e) => e === "IndexedDB.enable")).toHaveLength(1);
      expect(events.filter((e) => e === "IndexedDB.disable")).toHaveLength(1);
    });
  });

  describe("[P3-1] ops/input.mjs DIALOG_OPEN fatal in fill_form & pressedState not resurrected on concurrent releaseHeld", () => {
    it("isFatalFillError returns true for DIALOG_OPEN and fill_form aborts remaining fields immediately", async () => {
      expect(isFatalFillError(new BrowserError("DIALOG_OPEN", "有对话框"))).toBe(true);

      const typedRefs: string[] = [];
      const tab = {
        id: "t1",
        url: makeUrl("https:", "form.test"),
        ensureCdp: async () => {},
        setAI: async () => {},
        resolveRef: (ref: string) => ({ ref, backendNodeId: 1 }),
      };
      const session = {
        runAction: async (_meta: unknown, fn: (ctx: unknown) => Promise<unknown>) =>
          fn({ tab, check: () => {}, describe: () => {}, signal: undefined }),
      };
      const handlers = createInputHandlers({
        requireSession: () => session,
        actions: {
          modifierBits: () => 0,
          v1Internals: {
            aiScope: async (_t: unknown, fn: () => Promise<unknown>) => fn(),
            beforeState: () => ({}),
            actionResult: () => ({}),
            typeBody: async (_s: unknown, _sub: unknown, a: { ref: string }) => {
              typedRefs.push(a.ref);
              throw new BrowserError("DIALOG_OPEN", "页面弹出了确认框");
            },
          },
        },
      });

      await expect(
        handlers.fill_form(
          "t-form",
          {
            fields: [
              { ref: "e1", value: "a" },
              { ref: "e2", value: "b" },
              { ref: "e3", value: "c" },
            ],
          },
          undefined,
        ),
      ).rejects.toMatchObject({ code: "DIALOG_OPEN" });
      expect(typedRefs).toEqual(["e1"]);
    });

    it("mouse up and click do not resurrect pressedState when releaseHeld runs concurrently during await", async () => {
      let onMouseReleased: (() => Promise<void>) | null = null;
      let onMouseClickAt: (() => Promise<void>) | null = null;

      const tab: {
        id: string;
        navCommitted: number;
        ensureCdp: () => Promise<void>;
        layoutMetrics: () => Promise<{ viewportW: number; viewportH: number }>;
        withAiInput: (fn: () => Promise<void>) => Promise<void>;
        setAI: () => Promise<void>;
        releaseHeldButtons?: () => Promise<void>;
      } = {
        id: "t1",
        navCommitted: 0,
        ensureCdp: async () => {},
        layoutMetrics: async () => ({ viewportW: 1280, viewportH: 800 }),
        withAiInput: async (fn) => fn(),
        setAI: async () => {},
      };
      const session = {
        runAction: async (_meta: unknown, fn: (ctx: unknown) => Promise<unknown>) =>
          fn({ tab, check: () => {}, describe: () => {}, signal: undefined }),
      };
      const handlers = createInputHandlers({
        requireSession: () => session,
        actions: {
          modifierBits: () => 0,
          v1Internals: {
            aiScope: async (_t: unknown, fn: () => Promise<unknown>) => fn(),
            beforeState: () => ({}),
            showAction: async () => {},
            settle: async () => {},
            actionResult: () => ({ ok: true }),
            mouse: async (_t: unknown, ev: { type: string }) => {
              if (ev.type === "mouseReleased" && onMouseReleased) {
                const hook = onMouseReleased;
                onMouseReleased = null;
                await hook();
              }
            },
            mouseClickAt: async () => {
              if (onMouseClickAt) {
                const hook = onMouseClickAt;
                onMouseClickAt = null;
                await hook();
              }
            },
          },
        },
      });

      // 1) Hold left + right, then release left while releaseHeldButtons() fires concurrently
      await handlers.mouse("t-m", { action: "down", x: 10, y: 10, button: "left" }, undefined);
      await handlers.mouse("t-m", { action: "down", x: 10, y: 10, button: "right" }, undefined);
      expect(peekHeldButtons(tab).bits).toBe(3);

      onMouseReleased = async () => {
        await tab.releaseHeldButtons?.();
      };
      await handlers.mouse("t-m", { action: "up", x: 10, y: 10, button: "left" }, undefined);
      expect(peekHeldButtons(tab).bits).toBe(0);

      // 2) Same concurrency check for click branch
      await handlers.mouse("t-m", { action: "down", x: 20, y: 20, button: "left" }, undefined);
      await handlers.mouse("t-m", { action: "down", x: 20, y: 20, button: "right" }, undefined);
      expect(peekHeldButtons(tab).bits).toBe(3);

      onMouseClickAt = async () => {
        await tab.releaseHeldButtons?.();
      };
      await handlers.mouse("t-m", { action: "click", x: 20, y: 20, button: "left" }, undefined);
      expect(peekHeldButtons(tab).bits).toBe(0);
    });
  });
});
