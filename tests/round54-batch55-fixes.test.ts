import { describe, expect, it, vi } from "vitest";
import { createHandlers as createPermissionHandlers } from "../electron-app/browser/ops/permissions.mjs";
import { MAX_GRANT_ENTRIES } from "../electron-app/browser/permission-policy.mjs";
import { getPermissionState } from "../electron-app/browser/permission-gate.mjs";
import { createHandlers as createEnvHandlers } from "../electron-app/browser/ops/env.mjs";
import { createHandlers as createPageEnvHandlers, normalizeEmulate } from "../electron-app/browser/ops/page-env.mjs";
import { OP_HELPERS } from "../electron-app/browser/index.mjs";
import { BrowserError } from "../electron-app/browser/server-channel.mjs";

const makeOrigin = (host: string) => ["https:", "", host].join("/");

describe("Round 54 (Batch 55) fixes", () => {
  describe("[P2-1] ops/permissions.mjs partition isolation & composite media atomicity", () => {
    it("listResult filters emulatedGeolocation by target tab incognito partition", async () => {
      const normalOrigin = makeOrigin("normal.test");
      const incogOrigin = makeOrigin("secret.test");
      const normalTab = { id: "t1", url: normalOrigin, incognito: false };
      const incogTab = { id: "t2", url: incogOrigin, incognito: true };
      const exts = new Map<string, unknown>();
      const session = {
        taskId: "t-perm",
        activeTabId: "t1",
        controller: "ai",
        tabs: [normalTab, incogTab],
        getTab: (id?: string) => (id === "t2" ? incogTab : normalTab),
        getExt: <T>(k: string, factory: () => T): T => {
          if (!exts.has(k)) exts.set(k, factory());
          return exts.get(k) as T;
        },
        activityLog: { addAI: vi.fn() },
      };

      const handlers = createPermissionHandlers({
        requireSession: () => session,
        getConfig: () => ({ pagePermissions: true }),
        scheduleState: vi.fn(),
        permissionGate: {
          emulatedGeolocationOrigins: (tab: { id: string }) => (tab.id === "t1" ? [normalOrigin] : [incogOrigin]),
        },
      });

      const normalList = (await handlers.permissions("t-perm", { action: "list", tabId: "t1" })) as {
        emulatedGeolocation: Array<{ tabId: string; origin: string }>;
      };
      expect(normalList.emulatedGeolocation).toEqual([{ tabId: "t1", origin: normalOrigin }]);

      const incogList = (await handlers.permissions("t-perm", { action: "list", tabId: "t2" })) as {
        emulatedGeolocation: Array<{ tabId: string; origin: string }>;
      };
      expect(incogList.emulatedGeolocation).toEqual([{ tabId: "t2", origin: incogOrigin }]);
    });

    it("grant/deny media rolls back microphone if camera fails due to capacity limit", async () => {
      const targetOrigin = makeOrigin("media.test");
      const tab = { id: "t1", url: targetOrigin, incognito: false };
      const exts = new Map<string, unknown>();
      const session = {
        taskId: "t-cap",
        activeTabId: "t1",
        controller: "ai",
        tabs: [tab],
        getTab: () => tab,
        getExt: <T>(k: string, factory: () => T): T => {
          if (!exts.has(k)) exts.set(k, factory());
          return exts.get(k) as T;
        },
        activityLog: { addAI: vi.fn() },
      };

      const handlers = createPermissionHandlers({
        requireSession: () => session,
        getConfig: () => ({ pagePermissions: true }),
        scheduleState: vi.fn(),
        electron: { isAppUrl: () => false },
      });

      // Case 1: fill to MAX_GRANT_ENTRIES - 1 (only 1 free slot left); grant media needs 2 slots
      const state = getPermissionState(session);
      for (let i = 0; i < MAX_GRANT_ENTRIES - 1; i++) {
        expect(state.grants.allow(makeOrigin(`fill-${i}.test`), "notifications", "ai")).toBe(true);
      }
      expect(state.grants.size).toBe(MAX_GRANT_ENTRIES - 1);

      await expect(
        handlers.permissions("t-cap", { action: "grant", permission: "media", origin: targetOrigin }),
      ).rejects.toMatchObject({ code: "DENIED" });
      expect(state.grants.get(targetOrigin, "microphone")).toBeUndefined();
      expect(state.grants.get(targetOrigin, "camera")).toBeUndefined();
      expect(state.grants.size).toBe(MAX_GRANT_ENTRIES - 1);

      // Case 2: fill the last slot with user-allowed microphone for targetOrigin; deny media must restore it on failure
      expect(state.grants.allow(targetOrigin, "microphone", "user")).toBe(true);
      expect(state.grants.size).toBe(MAX_GRANT_ENTRIES);

      await expect(
        handlers.permissions("t-cap", { action: "deny", permission: "media", origin: targetOrigin }),
      ).rejects.toMatchObject({ code: "DENIED" });
      expect(state.grants.get(targetOrigin, "microphone")).toMatchObject({ decision: "allow", source: "user" });
      expect(state.grants.get(targetOrigin, "camera")).toBeUndefined();
      expect(state.grants.size).toBe(MAX_GRANT_ENTRIES);
    });
  });

  describe("[P2-2] ops/env.mjs upload checks ctx.check() before DOM.setFileInputFiles and after fileChooserOpened", () => {
    const makeGuardFs = (onRecheck?: () => void) => {
      let fileRealpathCalls = 0;
      return {
        realpath: async (p: string) => {
          if (p === "/work/proj/doc.txt") {
            fileRealpathCalls += 1;
            if (fileRealpathCalls > 1) onRecheck?.();
          }
          return p;
        },
        stat: async () => ({ isFile: () => true, size: 12, ino: 42, dev: 1 }),
      };
    };

    it("Path A: aborts before DOM.setFileInputFiles if user takes over during recheck", async () => {
      let tookOver = false;
      const sent: string[] = [];
      const tab = {
        id: "t1",
        url: makeOrigin("upload.test"),
        title: "Upload",
        navCommitted: 0,
        navStarted: 0,
        ensureCdp: async () => {},
        setAI: async () => {},
        resolveRef: () => ({ role: "textbox", name: "file", backendNodeId: 7, sessionId: null }),
        send: async (m: string) => {
          sent.push(m);
          return {};
        },
        mapNodeError: (e: unknown) => e,
      };
      const session = {
        tabSeq: 1,
        tabs: [tab],
        runAction: async (_o: unknown, fn: (ctx: unknown) => Promise<unknown>) =>
          fn({
            tab,
            describe: () => {},
            signal: undefined,
            tabSeqAtStart: 1,
            check: () => {
              if (tookOver) throw new BrowserError("USER_TOOK_OVER", "用户已接管");
            },
          }),
      };
      const handlers = createEnvHandlers({
        app: { getPath: () => "/ud" },
        log: () => {},
        getSession: () => session,
        requireSession: () => session,
        actions: {
          labelOf: () => "文件输入框",
          callOnNode: async () => ({ isFileInput: true, multiple: false, disabled: false, directory: false }),
          locate: async () => {
            throw new Error("unexpected locate");
          },
          settle: async () => {},
        },
        abortable: <T>(p: Promise<T>) => p,
        guardFs: makeGuardFs(() => {
          tookOver = true;
        }),
      });

      await expect(handlers.upload("task_1", { ref: "e1", paths: ["/work/proj/doc.txt"] }, undefined)).rejects.toMatchObject({
        code: "USER_TOOK_OVER",
      });
      expect(sent).not.toContain("DOM.setFileInputFiles");
    });

    it("Path B: aborts right after watch.promise if user takes over before fileChooserOpened resolves", async () => {
      let tookOver = false;
      let recheckCalled = false;
      const sent: Array<[string, unknown]> = [];
      let emitChooser: ((method: string, params: unknown, sessionId: string | null) => void) | null = null;

      const tab = {
        id: "t1",
        url: makeOrigin("upload.test"),
        title: "Upload",
        navCommitted: 0,
        navStarted: 0,
        ensureCdp: async () => {},
        setAI: async () => {},
        withAiInput: async (fn: () => Promise<void>) => {
          await fn();
          // Simulate user takeover right as fileChooserOpened fires
          tookOver = true;
          emitChooser?.("Page.fileChooserOpened", { mode: "selectSingle", backendNodeId: 88 }, null);
        },
        onCdpEvent: (cb: (method: string, params: unknown, sessionId: string | null) => void) => {
          emitChooser = cb;
          return () => {
            emitChooser = null;
          };
        },
        resolveRef: () => ({ role: "button", name: "上传", backendNodeId: 5, sessionId: null }),
        send: async (m: string, p: unknown) => {
          sent.push([m, p]);
          return {};
        },
        mapNodeError: (e: unknown) => e,
      };
      const session = {
        tabSeq: 1,
        tabs: [tab],
        runAction: async (_o: unknown, fn: (ctx: unknown) => Promise<unknown>) =>
          fn({
            tab,
            describe: () => {},
            signal: undefined,
            tabSeqAtStart: 1,
            check: () => {
              if (tookOver) throw new BrowserError("USER_TOOK_OVER", "用户已接管");
            },
          }),
      };
      const handlers = createEnvHandlers({
        app: { getPath: () => "/ud" },
        log: () => {},
        getSession: () => session,
        requireSession: () => session,
        actions: {
          labelOf: () => "上传按钮",
          callOnNode: async () => ({ isFileInput: false }),
          locate: async () => ({ point: { x: 10, y: 10 }, label: "上传按钮" }),
          settle: async () => {},
        },
        abortable: <T>(p: Promise<T>) => p,
        guardFs: makeGuardFs(() => {
          recheckCalled = true;
        }),
      });

      await expect(handlers.upload("task_1", { ref: "e2", paths: ["/work/proj/doc.txt"] }, undefined)).rejects.toMatchObject({
        code: "USER_TOOK_OVER",
      });
      expect(recheckCalled).toBe(false);
      expect(sent.map(([m]) => m)).not.toContain("DOM.setFileInputFiles");
      // Intercept must still be disabled in finally
      expect(sent).toContainEqual(["Page.setInterceptFileChooserDialog", { enabled: false }]);
    });
  });

  describe("[P2-3] ops/page-env.mjs dialog sanitizes and redacts message before activityLog", () => {
    it("strips control/newline/bidi characters, redacts secrets, and clips to 80 chars", async () => {
      const addAI = vi.fn();
      const rawMessage = "Confirm\r\n\u202e\x07 token=super-secret-token-999999 " + "x".repeat(120);
      const tab = {
        id: "t1",
        url: makeOrigin("dialog.test"),
        pendingDialog: null,
        answerDialog: async () => ({ handled: true, dialog: { type: "confirm", message: rawMessage } }),
      };
      const session = {
        controller: "ai",
        getTab: () => tab,
        activityLog: { addAI },
      };
      const handlers = createPageEnvHandlers({
        requireSession: () => session,
        scheduleState: vi.fn(),
      });

      await handlers.dialog("t1", { action: "accept" });
      expect(addAI).toHaveBeenCalledTimes(1);
      const summary = addAI.mock.calls[0][0].summary as string;
      expect(summary).toContain("确定了页面的确认框「");
      expect(summary).not.toContain("\r");
      expect(summary).not.toContain("\n");
      expect(summary).not.toContain("\u202e");
      expect(summary).not.toContain("\x07");
      expect(summary).not.toContain("super-secret-token-999999");
      expect(summary).toContain("[已隐藏]");
      const inner = summary.slice(summary.indexOf("「") + 1, summary.lastIndexOf("」"));
      expect(inner.length).toBeLessThanOrEqual(80);
    });

    it("omits brackets when dialog message is only control/bidi/whitespace characters", async () => {
      const addAI = vi.fn();
      const tab = {
        id: "t1",
        url: makeOrigin("dialog.test"),
        pendingDialog: null,
        answerDialog: async () => ({ handled: true, dialog: { type: "alert", message: " \r\n\t\u202e\u2066\x00 " } }),
      };
      const session = {
        controller: "ai",
        getTab: () => tab,
        activityLog: { addAI },
      };
      const handlers = createPageEnvHandlers({
        requireSession: () => session,
        scheduleState: vi.fn(),
      });

      await handlers.dialog("t1", { action: "dismiss" });
      expect(addAI.mock.calls[0][0].summary).toBe("取消了页面的提示框");
    });
  });

  describe("[P3-1] ops/page-env.mjs normalizeEmulate treats null subfields as omitted for orientation and safeArea", () => {
    it("rejects orientation / safeArea when all subfields are null or undefined", () => {
      expect(() => normalizeEmulate({ orientation: { alpha: null } }, OP_HELPERS)).toThrow(/orientation/);
      expect(() => normalizeEmulate({ orientation: { alpha: null, beta: null, gamma: null } }, OP_HELPERS)).toThrow(/orientation/);
      expect(() => normalizeEmulate({ safeArea: { top: null } }, OP_HELPERS)).toThrow(/safeArea/);
      expect(() => normalizeEmulate({ safeArea: { top: null, right: null, bottom: null, left: null } }, OP_HELPERS)).toThrow(/safeArea/);
    });

    it("accepts orientation / safeArea when at least one valid numeric subfield (including 0) is provided", () => {
      expect(normalizeEmulate({ orientation: { alpha: 0 } }, OP_HELPERS)).toEqual({
        orientation: { alpha: 0, beta: 0, gamma: 0 },
      });
      expect(normalizeEmulate({ orientation: { alpha: null, beta: 45 } }, OP_HELPERS)).toEqual({
        orientation: { alpha: 0, beta: 45, gamma: 0 },
      });
      expect(normalizeEmulate({ safeArea: { top: 0 } }, OP_HELPERS)).toEqual({
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      });
      expect(normalizeEmulate({ safeArea: { top: null, bottom: 34 } }, OP_HELPERS)).toEqual({
        safeArea: { top: 0, right: 0, bottom: 34, left: 0 },
      });
    });
  });
});
