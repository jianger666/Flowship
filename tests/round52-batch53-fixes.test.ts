import { describe, expect, it, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTabRules, createHandlers } from "../electron-app/browser/ops/net-rules.mjs";
import { buildRuleDef } from "../electron-app/browser/net-rules-engine.mjs";
import { mergeEmulation, toCdpCommands, describeEmulation } from "../electron-app/browser/emulation.mjs";
import { classifyShortcut, registerUserFeatures } from "../electron-app/browser/user-features.mjs";

const makeUrl = (...parts: string[]) => ["https:", "", "site.test", ...parts].join("/");

afterEach(() => {
  vi.useRealTimers();
});

describe("Round 52 (Batch 53) fixes", () => {
  describe("[P2-1] ops/net-rules.mjs Fetch.disable retry & gatherBodies abort", () => {
    it("keeps fetchOn=true when main-session Fetch.disable fails so a subsequent apply retries Fetch.disable", async () => {
      const sent: Array<{ method: string; sid: string | null }> = [];
      let disableAttempts = 0;
      const tab = {
        id: "t1",
        onCdpEvent: () => () => {},
        addSessionHook: () => () => {},
        ensureCdp: async () => {},
        cdpSessionIds: () => [null],
        send: async (method: string, _params: object, sid: string | null) => {
          sent.push({ method, sid });
          if (method === "Fetch.disable") {
            disableAttempts += 1;
            if (disableAttempts === 1) throw new Error("transient CDP error");
          }
          return {};
        },
      };
      const session = { controller: "ai" };
      const tr = createTabRules(tab, session);

      const def = buildRuleDef({ action: "block", pattern: "*api*" });
      await tr.add(def);
      expect(sent.filter((s) => s.method === "Fetch.enable")).toHaveLength(1);

      // User takes over -> wants Fetch.disable, first attempt fails on main session
      session.controller = "user";
      await tr.syncPaused();
      expect(disableAttempts).toBe(1);

      // Clear rules while still paused -> apply() must NOT short-circuit on !want && !fetchOn; it must retry Fetch.disable
      await tr.clear();
      expect(disableAttempts).toBe(2);
      tr.dispose();
    });

    it("stops issuing CDP body fetches in gatherBodies immediately once signal aborts", async () => {
      const ac = new AbortController();
      const fetchedIds: string[] = [];
      const entries = Array.from({ length: 20 }, (_, i) => ({
        id: `req-${i + 1}`,
        url: makeUrl("api", String(i + 1)),
        method: "GET",
        status: 200,
        type: "Fetch",
        startedAt: 1000 + i,
      }));
      const details = new Map(
        entries.map((e) => [
          e.id,
          {
            entry: e,
            detail: {
              requestHeaders: {},
              responseHeaders: {},
              mimeType: "application/json",
            },
          },
        ]),
      );

      let releaseFirstBatch!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirstBatch = resolve;
      });

      const tab = {
        id: "t1",
        url: makeUrl("app"),
        networkRing: { list: () => entries },
        getNetworkEntry: (id: string) => details.get(id),
        fetchNetworkResponseBody: async (id: string) => {
          fetchedIds.push(id);
          await gate;
          return { ok: true, text: "{}" };
        },
        fetchNetworkPostData: async () => undefined,
      };
      const session = {
        taskId: "task-1",
        tabs: [tab],
        getTab: () => tab,
        activityLog: { addAI: vi.fn() },
      };

      const handlers = createHandlers({
        requireSession: () => session,
        getConfig: () => ({ networkBodyRead: true }),
        abortable: <T>(p: Promise<T>, signal?: AbortSignal) =>
          new Promise<T>((resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            const onAbort = () => reject(new Error("aborted"));
            signal?.addEventListener("abort", onAbort, { once: true });
            p.then(
              (v) => {
                signal?.removeEventListener("abort", onAbort);
                resolve(v);
              },
              (e) => {
                signal?.removeEventListener("abort", onAbort);
                reject(e);
              },
            );
          }),
        scheduleState: vi.fn(),
        app: { getPath: () => os.tmpdir() },
      });

      const exportPromise = handlers.net_export("task-1", { includeBodies: true, limit: 500 }, ac.signal);
      // Wait for first batch of workers (up to HAR_BODY_CONCURRENCY = 6) to start
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchedIds.length).toBe(6);

      // Abort and release the in-flight batch
      ac.abort();
      await expect(exportPromise).rejects.toThrow("aborted");
      releaseFirstBatch();

      // Give microtasks a chance to run; workers must NOT pick up any of the remaining 14 items
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchedIds.length).toBe(6);
    });
  });

  describe("[P2-2] emulation.mjs media clear & cpuThrottle=1 cleanup", () => {
    it("sends explicit media: '' when clearing media while keeping colorScheme", () => {
      const prev = mergeEmulation({}, { media: "print", colorScheme: "dark" });
      const next = mergeEmulation(prev, { media: null });
      expect(next).toEqual({ colorScheme: "dark" });

      const cmds = toCdpCommands(next, prev);
      expect(cmds).toHaveLength(1);
      expect(cmds[0].method).toBe("Emulation.setEmulatedMedia");
      expect(cmds[0].params).toHaveProperty("media", "");
    });

    it("omits params.media when neither prev nor next sets media (preserves legacy shape)", () => {
      const next = mergeEmulation({}, { colorScheme: "dark" });
      const cmds = toCdpCommands(next, {});
      expect(cmds).toHaveLength(1);
      expect(cmds[0].method).toBe("Emulation.setEmulatedMedia");
      expect(cmds[0].params).not.toHaveProperty("media");
    });

    it("treats cpuThrottle <= 1 as inactive, cleans state, and emits rate: 1 clear command", () => {
      const active = mergeEmulation({}, { cpuThrottle: 4 });
      expect(active).toEqual({ cpuThrottle: 4 });
      expect(describeEmulation(active)).toContain("CPU 4× 降速");

      const cleared = mergeEmulation(active, { cpuThrottle: 1 });
      expect(cleared).toEqual({});
      expect(describeEmulation(cleared)).toBeNull();

      const cmds = toCdpCommands(cleared, active);
      expect(cmds).toEqual([{ method: "Emulation.setCPUThrottlingRate", params: { rate: 1 } }]);

      // Even if toCdpCommands is called directly with cpuThrottle: 1
      const directCmds = toCdpCommands({ cpuThrottle: 1 }, { cpuThrottle: 4 });
      expect(directCmds).toEqual([{ method: "Emulation.setCPUThrottlingRate", params: { rate: 1 } }]);
    });
  });

  describe("[P2-3] user-features.mjs lstatSync symlink & directory rejection on openDownload", () => {
    it("rejects symlinks and directories with whitelisted extensions in browser:openDownload while allowing regular files", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowship-r52-dl-"));
      try {
        const realPdf = path.join(tmpDir, "real.pdf");
        const targetSh = path.join(tmpDir, "target.sh");
        const symlinkPdf = path.join(tmpDir, "link.pdf");
        const dirPdf = path.join(tmpDir, "folder.pdf");
        fs.writeFileSync(realPdf, "%PDF-1.4");
        fs.writeFileSync(targetSh, "#!/bin/sh\necho hi\n");
        fs.symlinkSync(targetSh, symlinkPdf);
        fs.mkdirSync(dirPdf);

        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        const openPath = vi.fn(async () => "");
        const showItemInFolder = vi.fn();
        const downloads = new Map([
          [1, { id: 1, path: realPdf, state: "completed" }],
          [2, { id: 2, path: symlinkPdf, state: "completed" }],
          [3, { id: 3, path: dirPdf, state: "completed" }],
          [4, { id: 4, path: path.join(tmpDir, "missing.pdf"), state: "completed" }],
        ]);
        const session = {
          taskId: "t-dl",
          destroyed: false,
          getDownload: (id: number) => downloads.get(id) ?? null,
        };

        const feat = registerUserFeatures({
          ipcMain: {
            handle: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn),
            on: () => {},
            removeHandler: () => {},
            removeListener: () => {},
          },
          isTrustedIpcSender: () => true,
          getSession: () => session,
          findOwner: () => null,
          isAppUrl: () => false,
          sendToRenderer: () => {},
          scheduleState: () => {},
          shell: { openPath, showItemInFolder },
        });

        const openHandler = handlers.get("browser:openDownload")!;
        const revealHandler = handlers.get("browser:revealDownload")!;

        // Regular .pdf file succeeds
        const r1 = await openHandler({}, "t-dl", 1);
        expect(r1).toEqual({ ok: true });
        expect(openPath).toHaveBeenCalledWith(realPdf);

        // Symlink .pdf -> .sh is rejected
        const r2 = (await openHandler({}, "t-dl", 2)) as { ok: boolean; error?: string };
        expect(r2.ok).toBe(false);
        expect(r2.error).toContain("普通文件");

        // Directory named folder.pdf is rejected
        const r3 = (await openHandler({}, "t-dl", 3)) as { ok: boolean; error?: string };
        expect(r3.ok).toBe(false);
        expect(r3.error).toContain("普通文件");

        // Missing file returns not found
        const r4 = (await openHandler({}, "t-dl", 4)) as { ok: boolean; error?: string };
        expect(r4.ok).toBe(false);
        expect(r4.error).toContain("不在原位置");

        expect(openPath).toHaveBeenCalledTimes(1);

        // revealDownload uses lstatSync: succeeds on existing regular file & symlink, fails on missing
        expect(await revealHandler({}, "t-dl", 1)).toEqual({ ok: true });
        expect(await revealHandler({}, "t-dl", 2)).toEqual({ ok: true });
        expect(await revealHandler({}, "t-dl", 4)).toEqual({ ok: false, error: "文件已不在原位置" });

        feat.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("[P3-1] user-features.mjs shortcut auto-repeat & found-in-page zeroTimer cleanup", () => {
    it("ignores isAutoRepeat=true for find and reload while keeping zoom repeat intact", () => {
      expect(classifyShortcut({ type: "keyDown", meta: true, key: "r", isAutoRepeat: true }, "darwin")).toBeNull();
      expect(classifyShortcut({ type: "keyDown", meta: true, shift: true, key: "R", isAutoRepeat: true }, "darwin")).toBeNull();
      expect(classifyShortcut({ type: "keyDown", meta: true, key: "f", isAutoRepeat: true }, "darwin")).toBeNull();
      expect(classifyShortcut({ type: "keyDown", control: true, key: "r", isAutoRepeat: true }, "linux")).toBeNull();
      expect(classifyShortcut({ type: "keyDown", control: true, key: "f", isAutoRepeat: true }, "linux")).toBeNull();

      // Non-repeat still works
      expect(classifyShortcut({ type: "keyDown", meta: true, key: "r", isAutoRepeat: false }, "darwin")).toEqual({ kind: "reload", force: false });
      expect(classifyShortcut({ type: "keyDown", meta: true, key: "f", isAutoRepeat: false }, "darwin")).toEqual({ kind: "find" });
      // Zoom allows repeat
      expect(classifyShortcut({ type: "keyDown", meta: true, key: "=", isAutoRepeat: true }, "darwin")).toEqual({ kind: "zoom", action: "in" });
    });

    it("cancels pending found-in-page zeroTimer on stopFind, new find, destroy, or activeTab switch", () => {
      vi.useFakeTimers();
      const onHandlers = new Map<string, (...args: unknown[]) => unknown>();
      const sent: Array<{ ch: string; payload: unknown }> = [];

      const makeWc = () => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        let destroyed = false;
        return {
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            const list = listeners.get(ev) ?? [];
            list.push(fn);
            listeners.set(ev, list);
          },
          once: (ev: string, fn: (...args: unknown[]) => void) => {
            const list = listeners.get(ev) ?? [];
            list.push((...a: unknown[]) => {
              fn(...a);
            });
            listeners.set(ev, list);
          },
          emit: (ev: string, ...args: unknown[]) => {
            for (const fn of listeners.get(ev) ?? []) fn(...args);
          },
          isDestroyed: () => destroyed,
          destroy: () => {
            destroyed = true;
            for (const fn of listeners.get("destroyed") ?? []) fn();
          },
          findInPage: vi.fn(),
          stopFindInPage: vi.fn(),
        };
      };

      const wc1 = makeWc();
      const tab1 = { id: "tab-1", wc: wc1 };
      const tab2 = { id: "tab-2", wc: makeWc() };
      const session: { taskId: string; destroyed: boolean; activeTab: typeof tab1 | typeof tab2 } = {
        taskId: "t-find",
        destroyed: false,
        activeTab: tab1,
      };

      const feat = registerUserFeatures({
        ipcMain: {
          handle: () => {},
          on: (name: string, fn: (...args: unknown[]) => unknown) => onHandlers.set(name, fn),
          removeHandler: () => {},
          removeListener: () => {},
        },
        isTrustedIpcSender: () => true,
        getSession: () => session,
        findOwner: (wc: unknown) => (wc === wc1 ? { session, tab: tab1 } : { session, tab: tab2 }),
        isAppUrl: () => false,
        sendToRenderer: (ch: string, payload: unknown) => sent.push({ ch, payload }),
        scheduleState: () => {},
      });

      feat.bindTab(tab1);

      // Case 1: browser:stopFind cancels pending zeroTimer
      wc1.emit("found-in-page", {}, { activeMatchOrdinal: 0, matches: 0 });
      onHandlers.get("browser:stopFind")!({}, "t-find");
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(0);

      // Case 2: activeTab switches before zeroTimer fires -> suppressed
      wc1.emit("found-in-page", {}, { activeMatchOrdinal: 0, matches: 0 });
      session.activeTab = tab2;
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(0);
      session.activeTab = tab1;

      // Case 3: new browser:find cancels previous pending zeroTimer
      wc1.emit("found-in-page", {}, { activeMatchOrdinal: 0, matches: 0 });
      onHandlers.get("browser:find")!({}, "t-find", "hello", {});
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(0);

      // Case 4: wc destroyed cancels pending zeroTimer
      wc1.emit("found-in-page", {}, { activeMatchOrdinal: 0, matches: 0 });
      wc1.destroy();
      vi.advanceTimersByTime(300);
      expect(sent).toHaveLength(0);

      feat.dispose();
    });
  });
});
