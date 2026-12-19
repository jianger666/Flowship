import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHandlers as createReadHandlers, SAVE_HTML_SOURCE } from "../electron-app/browser/ops/read.mjs";
import { createHandlers as createPerfHandlers, createCappedWriter, PERF_LIMITS, readTraceStream, summarizeHeapFile } from "../electron-app/browser/ops/perf.mjs";
import { createTraceAnalyzer } from "../electron-app/browser/perf-summary.mjs";
import { revokeEvaluateApproval } from "../electron-app/browser/evaluate-approval.mjs";

const makeUrl = (...parts: string[]) => ["https:", "", "site.test", ...parts].join("/");

describe("Round 53 (Batch 54) fixes", () => {
  describe("[P1-1] ops/read.mjs save(kind: 'html') redacts sensitive inputs & hidden tokens", () => {
    it("SAVE_HTML_SOURCE strips hidden/password/OTP/cc/text-security values and sensitive textarea bodies on cloned DOM, and fails closed on clone mismatch", () => {
      interface FakeEl {
        nodeType: number;
        localName: string;
        tagName: string;
        attrs: Map<string, string>;
        textContent: string;
        children: FakeEl[];
        computedTextSecurity?: string;
        getAttribute: (name: string) => string | null;
        removeAttribute: (name: string) => void;
        attributes: Array<{ name: string; value: string }>;
        querySelectorAll: (sel: string) => FakeEl[];
        cloneNode: (deep: boolean) => FakeEl;
        readonly outerHTML: string;
      }

      const makeEl = (
        tag: string,
        attrs: Record<string, string> = {},
        opts: { text?: string; children?: FakeEl[]; textSecurity?: string; dropCloneChild?: boolean } = {},
      ): FakeEl => {
        const map = new Map(Object.entries(attrs));
        const el: FakeEl = {
          nodeType: 1,
          localName: tag.toLowerCase(),
          tagName: tag.toUpperCase(),
          attrs: map,
          textContent: opts.text ?? "",
          children: opts.children ?? [],
          computedTextSecurity: opts.textSecurity,
          getAttribute: (name: string) => map.get(name.toLowerCase()) ?? map.get(name) ?? null,
          removeAttribute: (name: string) => {
            for (const k of [...map.keys()]) {
              if (k.toLowerCase() === name.toLowerCase()) map.delete(k);
            }
          },
          get attributes() {
            return [...map.entries()].map(([name, value]) => ({ name, value }));
          },
          querySelectorAll: () => {
            const out: FakeEl[] = [];
            const walk = (kids: FakeEl[]) => {
              for (const k of kids) {
                out.push(k);
                walk(k.children);
              }
            };
            walk(el.children);
            return out;
          },
          cloneNode: () => {
            const kids = opts.dropCloneChild ? [] : el.children.map((c) => c.cloneNode(true));
            // Cloned nodes do not inherit computedTextSecurity (just like detached clones in Chromium)
            return makeEl(tag, Object.fromEntries(map.entries()), { text: el.textContent, children: kids });
          },
          get outerHTML() {
            const attrStr = [...map.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
            if (el.localName === "input") return `<input${attrStr}>`;
            const inner = el.children.length > 0 ? el.children.map((c) => c.outerHTML).join("") : el.textContent;
            return `<${el.localName}${attrStr}>${inner}</${el.localName}>`;
          },
        };
        return el;
      };

      const csrf = makeEl("input", { type: "hidden", name: "csrf", value: "csrf-secret-999" });
      const pw = makeEl("input", { type: "password", name: "pw", value: "hunter2" });
      const otp = makeEl("input", { type: "text", autocomplete: "one-time-code", value: "654321" });
      const masked = makeEl("input", { type: "text", name: "pin", value: "8899" }, { textSecurity: "disc" });
      const maskedTa = makeEl("textarea", { name: "note" }, { text: "secret-pin-note", textSecurity: "disc" });
      const normal = makeEl("input", { type: "text", name: "user", value: "alice" });
      const normalTa = makeEl("textarea", { name: "bio" }, { text: "hello world" });
      const docEl = makeEl("html", {}, { children: [csrf, pw, otp, masked, maskedTa, normal, normalTa] });

      const gcs = (node: FakeEl) => ({
        webkitTextSecurity: node.computedTextSecurity ?? "none",
        getPropertyValue: (p: string) => (p.includes("text-security") ? (node.computedTextSecurity ?? "none") : ""),
      });
      const fakeWin = { getComputedStyle: gcs };
      const run = new Function("document", "window", "getComputedStyle", `return (${SAVE_HTML_SOURCE}).call(null);`);
      const out = run({ doctype: { name: "html" }, documentElement: docEl }, fakeWin, gcs) as string;

      expect(out).toContain("<!DOCTYPE html>");
      expect(out).not.toContain("csrf-secret-999");
      expect(out).not.toContain("hunter2");
      expect(out).not.toContain("654321");
      expect(out).not.toContain("8899");
      expect(out).not.toContain("secret-pin-note");
      expect(out).toContain('value="alice"');
      expect(out).toContain("hello world");

      // Fail-closed when clone node count mismatches original DOM
      const mismatchDoc = makeEl("html", {}, { children: [pw], dropCloneChild: true });
      const mismatchOut = run({ doctype: { name: "html" }, documentElement: mismatchDoc }, fakeWin, gcs);
      expect(mismatchOut).toBeNull();
    });

    it("main-process save(kind: 'html') applies redactHtmlInputValues as defense-in-depth before writing to disk", async () => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "r53-save-html-"));
      try {
        const userData = path.join(rootDir, "ud");
        fs.mkdirSync(path.join(userData, "data", "tasks", "t1"), { recursive: true });
        const rawHtml =
          '<!DOCTYPE html><html><body>' +
          '<input type="hidden" value="csrf-leak-123">' +
          '<input type="password" value="pw-leak-456">' +
          '<input type="text" autocomplete="one-time-code" value="998877">' +
          '<input type="text" value="visible-ok">' +
          "</body></html>";

        const tab = {
          id: "t1",
          url: makeUrl("login"),
          title: "Login",
          mainFrameId: "F1",
          ensureCdp: async () => {},
          send: async (m: string) => {
            if (m === "Page.createIsolatedWorld") return { executionContextId: 1 };
            if (m === "Runtime.evaluate") return { result: { value: rawHtml } };
            return {};
          },
        };
        const handlers = createReadHandlers({
          requireSession: () => ({ getTab: () => tab, activityLog: { addAI: vi.fn() } }),
          getConfig: () => ({ networkBodyRead: true }),
          abortable: <T>(p: Promise<T>) => p,
          scheduleState: vi.fn(),
          app: { getPath: () => userData },
          now: () => new Date(2026, 11, 19, 10, 0, 0),
          actions: { callOnNode: vi.fn() },
        });

        const res = (await handlers.save("t1", { kind: "html", fullPage: true }, undefined)) as { path: string };
        const disk = fs.readFileSync(res.path, "utf8");
        expect(disk).not.toContain("csrf-leak-123");
        expect(disk).not.toContain("pw-leak-456");
        expect(disk).not.toContain("998877");
        expect(disk).toContain('value="visible-ok"');
      } finally {
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    });
  });

  describe("[P1-2] ops/perf.mjs heap_snapshot re-checks authorization inside runAction", () => {
    it("throws DENIED and does not take heap snapshot if approval was revoked while queued for runAction", async () => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "r53-heap-auth-"));
      try {
        const sentMethods: string[] = [];
        const tab = {
          id: "t1",
          url: makeUrl("app"),
          ensureCdp: async () => {},
          onCdpEvent: () => () => {},
          send: async (m: string) => {
            sentMethods.push(m);
            return {};
          },
        };

        const exts = new Map<string, unknown>();
        const session = {
          taskId: "t-heap",
          controller: "ai",
          host: { isEvaluateEnabled: () => false },
          getTab: () => tab,
          getExt: <T>(k: string, factory: () => T): T => {
            if (!exts.has(k)) exts.set(k, factory());
            return exts.get(k) as T;
          },
          prompts: {
            request: async () => ({ action: "task" }),
          },
          activityLog: { addAI: vi.fn(), addSystem: vi.fn() },
          runAction: async (_meta: unknown, fn: (ctx: { tab: typeof tab; check: () => void; describe: () => void }) => Promise<unknown>) => {
            // Simulate user clicking "Revoke approval" while heap_snapshot was queued waiting for runAction
            revokeEvaluateApproval(session);
            return fn({ tab, check: () => {}, describe: () => {} });
          },
        };

        const handlers = createPerfHandlers({
          requireSession: () => session,
          scheduleState: vi.fn(),
          app: { getPath: () => rootDir },
        });

        await expect(handlers.perf("t-heap", { action: "heap_snapshot", topN: 5, gc: false }, undefined)).rejects.toMatchObject({
          code: "DENIED",
        });
        expect(sentMethods).not.toContain("HeapProfiler.takeHeapSnapshot");
      } finally {
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    });
  });

  describe("[P2-1] ops/perf.mjs abortTrace immediately unblocks finalizeTrace waiting on tracingComplete", () => {
    it("rejects stop_trace immediately with CANCELLED when tab closes during Tracing.tracingComplete wait", async () => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "r53-trace-abort-"));
      try {
        const destroyHooks: Array<() => void> = [];
        let endSent!: () => void;
        const endReached = new Promise<void>((r) => {
          endSent = r;
        });

        const tab = {
          id: "t1",
          url: makeUrl("perf"),
          ensureCdp: async () => {},
          onCdpEvent: () => () => {},
          addDestroyHook: (fn: () => void) => {
            destroyHooks.push(fn);
            return () => {};
          },
          send: async (m: string) => {
            if (m === "Tracing.end") endSent();
            return {};
          },
        };

        const exts = new Map<string, unknown>();
        const session = {
          taskId: "t-trace",
          controller: "ai",
          getTab: () => tab,
          getExt: <T>(k: string, factory: () => T): T => {
            if (!exts.has(k)) exts.set(k, factory());
            return exts.get(k) as T;
          },
          activityLog: { addAI: vi.fn() },
          runAction: async (_meta: unknown, fn: (ctx: { tab: typeof tab; check: () => void; describe: () => void }) => Promise<unknown>) =>
            fn({ tab, check: () => {}, describe: () => {} }),
        };

        const handlers = createPerfHandlers({
          requireSession: () => session,
          scheduleState: vi.fn(),
          app: { getPath: () => rootDir },
        });

        await handlers.perf("t-trace", { action: "start_trace", preset: "default" }, undefined);

        const t0 = Date.now();
        const stopPromise = handlers.perf("t-trace", { action: "stop_trace" }, undefined);
        await endReached;

        // Tab closes while finalizeTrace is awaiting Tracing.tracingComplete
        for (const fn of destroyHooks) fn();

        await expect(stopPromise).rejects.toMatchObject({ code: "CANCELLED" });
        expect(Date.now() - t0).toBeLessThan(2000);
      } finally {
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    });
  });

  describe("[P2-2] perf-summary.mjs count merging & ops/perf.mjs UTF-8 byte offset / decoder.end()", () => {
    it("preserves real event counts in topEvents and sums function counts across threads in topFunctions", () => {
      const a = createTraceAnalyzer();
      a.onEvent({ name: "thread_name", ph: "M", pid: 1, tid: 10, args: { name: "CrRendererMain" } });
      a.onEvent({ name: "thread_name", ph: "M", pid: 1, tid: 11, args: { name: "CrRendererMain" } });

      // 3 Layout events on tid 10 and 2 Layout events on tid 11 -> total count must be 5
      for (let i = 0; i < 3; i++) a.onEvent({ name: "Layout", ph: "X", pid: 1, tid: 10, ts: 1000 + i * 100, dur: 1000 });
      for (let i = 0; i < 2; i++) a.onEvent({ name: "Layout", ph: "X", pid: 1, tid: 11, ts: 2000 + i * 100, dur: 2000 });

      // FunctionCall 'render' called 3 times on tid 10 and 4 times on tid 11 -> total count must be 7
      for (let i = 0; i < 3; i++) {
        a.onEvent({ name: "FunctionCall", ph: "X", pid: 1, tid: 10, ts: 3000 + i * 100, dur: 500, args: { data: { functionName: "render", url: makeUrl("app.js"), lineNumber: 12 } } });
      }
      for (let i = 0; i < 4; i++) {
        a.onEvent({ name: "FunctionCall", ph: "X", pid: 1, tid: 11, ts: 4000 + i * 100, dur: 500, args: { data: { functionName: "render", url: makeUrl("app.js"), lineNumber: 12 } } });
      }

      const summary = a.finish();
      const layout = summary.topEvents.find((e: { name: string }) => e.name === "Layout");
      expect(layout?.count).toBe(5);
      const fnCall = summary.topEvents.find((e: { name: string }) => e.name === "FunctionCall");
      expect(fnCall?.count).toBe(7);
      const renderFn = summary.topFunctions.find((f: { fn: string }) => f.fn === "render");
      expect(renderFn?.count).toBe(7);
    });

    it("readTraceStream keeps truncation byte offset aligned with written UTF-8 bytes even with invalid UTF-8 bytes and flushes decoder.end()", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r53-trace-utf8-"));
      try {
        // Construct a trace whose first event contains an invalid UTF-8 byte (0xFF -> U+FFFD, 3 bytes)
        // followed by a second event that pushes total size over traceMaxBytes
        const prefix = Buffer.from('{"traceEvents":[{"name":"Layout","ph":"X","pid":1,"tid":1,"ts":1,"dur":10,"args":{"note":"', "utf8");
        const badByte = Buffer.from([0xff]);
        const mid = Buffer.from('"}},{"name":"Paint","ph":"X","pid":1,"tid":1,"ts":20,"dur":10,"args":{"pad":"', "utf8");
        const pad = Buffer.from("a".repeat(200), "utf8");
        const suffix = Buffer.from('"}}]}', "utf8");
        const chunk1 = Buffer.concat([prefix, badByte, mid]);
        const chunk2 = pad;
        const chunk3 = suffix;

        let idx = 0;
        const chunks = [chunk1, chunk2, chunk3];
        const tab = {
          send: async (m: string) => {
            if (m === "IO.read") {
              const b = chunks[idx++];
              if (!b) return { data: "", base64Encoded: true, eof: true };
              return { data: b.toString("base64"), base64Encoded: true, eof: idx >= chunks.length };
            }
            return {};
          },
        };

        const writer = createCappedWriter({ dir, prefix: "trace", ext: ".json" });
        const res = await readTraceStream({
          tab,
          handle: "h1",
          writer,
          limits: { ...PERF_LIMITS, traceMaxBytes: chunk1.length + 50 },
          isAppUrl: () => false,
          onProgress: () => {},
        });

        expect(res.truncated).toBe(true);
        const written = fs.readFileSync(res.path, "utf8");
        // Must be valid JSON despite the invalid UTF-8 byte earlier in the stream
        const parsed = JSON.parse(written) as { traceEvents: Array<{ name: string }> };
        expect(parsed.traceEvents).toHaveLength(1);
        expect(parsed.traceEvents[0].name).toBe("Layout");

        // Also test summarizeHeapFile with a trailing split UTF-8 byte sequence (decoder.end() flush)
        const heapFile = path.join(dir, "sample.heapsnapshot");
        const heapJson = JSON.stringify({
          snapshot: { meta: { node_fields: ["type", "name", "id", "self_size"], node_types: [["hidden", "object", "string"]] } },
          nodes: [1, 1, 1, 128],
          edges: [],
          strings: ["", "测试对象"],
        });
        fs.writeFileSync(heapFile, heapJson, "utf8");
        const heapSum = await summarizeHeapFile({ filePath: heapFile, topN: 5, chunk: 7 });
        expect(heapSum.ok).toBe(true);
        expect(heapSum.top[0].name).toBe("测试对象");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
