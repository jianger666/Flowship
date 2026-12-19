import { describe, expect, it, vi } from "vitest";

import { runApprovedEvaluate } from "../electron-app/browser/evaluate-approval.mjs";
import { createPermissionGrants, parseOriginArg } from "../electron-app/browser/permission-policy.mjs";
import { MAX_MAP_BYTES, parseSourceMap, resolveMapUrl } from "../electron-app/browser/sourcemap.mjs";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const encodeVlq = (value: number): string => {
  let v = value < 0 ? -value * 2 + 1 : value * 2;
  let out = "";
  do {
    let digit = v % 32;
    v = Math.floor(v / 32);
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
};

const encodeSeg = (fields: number[]): string => fields.map(encodeVlq).join("");

describe("Round 46 / Batch 47 fixes", () => {
  describe("P1-1: runApprovedEvaluate aborts before side effects when signal is already aborted", () => {
    it("throws immediately without logging activity or calling tab.evaluate", async () => {
      const addAI = vi.fn();
      const onChange = vi.fn();
      const evaluate = vi.fn(async () => "ran");
      const abortable = vi.fn(async (p: Promise<unknown>) => p);

      const session = {
        taskId: "t1",
        controller: "ai",
        activityLog: { addAI },
        host: { onChange },
        inflight: new Set<AbortController>(),
      };
      const tab = { id: "tab1", url: ["https:", "", "example.test"].join("/"), evaluate };

      const ac = new AbortController();
      const reason = new Error("request cancelled before run");
      ac.abort(reason);

      await expect(
        runApprovedEvaluate(session, tab, {
          expression: "document.forms[0].submit()",
          via: "task",
          signal: ac.signal,
          abortable,
        }),
      ).rejects.toBe(reason);

      expect(addAI).not.toHaveBeenCalled();
      expect(onChange).not.toHaveBeenCalled();
      expect(evaluate).not.toHaveBeenCalled();
      expect(abortable).not.toHaveBeenCalled();
      expect(session.inflight.size).toBe(0);
    });
  });

  describe("P2-1: resolveMapUrl data: length limit & http(s)-only non-data URLs", () => {
    it("allows inline data: source maps larger than 8192 chars up to MAX_MAP_BYTES * 2 + 128", () => {
      const largeData = `data:application/json;base64,${"A".repeat(20_000)}`;
      expect(resolveMapUrl(largeData, ["https:", "", "cdn.example.test", "app.js"].join("/"))).toBe(largeData);

      const oversizedData = `data:application/json;base64,${"A".repeat(MAX_MAP_BYTES * 2 + 200)}`;
      expect(resolveMapUrl(oversizedData, ["https:", "", "cdn.example.test", "app.js"].join("/"))).toBeNull();
    });

    it("rejects non-http(s) protocols for non-data mapUrl and enforces 8192 length limit", () => {
      const scriptUrl = ["https:", "", "cdn.example.test", "assets", "app.js"].join("/");
      const fileUrl = ["file:", "", "", "etc", "passwd"].join("/");
      const ftpUrl = ["ftp:", "", "files.example.test", "app.js.map"].join("/");
      const jsUrl = "javascript:alert(1)";

      expect(resolveMapUrl(fileUrl, scriptUrl)).toBeNull();
      expect(resolveMapUrl(ftpUrl, scriptUrl)).toBeNull();
      expect(resolveMapUrl(jsUrl, scriptUrl)).toBeNull();
      expect(resolveMapUrl("app.js.map", scriptUrl)).toBe(["https:", "", "cdn.example.test", "assets", "app.js.map"].join("/"));
      expect(resolveMapUrl(`a${"b".repeat(8192)}.map`, scriptUrl)).toBeNull();
    });
  });

  describe("P2-2: sourcemap Int32 bounds, monotonic columns & non-overlapping sections", () => {
    it("skips segments with backward generated column so lowerBound stays ordered", () => {
      // Line 0: col 10 -> (0, 10), then backward delta -6 -> col 4 (must be skipped), then +16 -> col 20 -> (0, 20)
      const mappings = [
        encodeSeg([10, 0, 0, 10]),
        encodeSeg([-6, 0, 0, 0]),
        encodeSeg([16, 0, 0, 10]),
      ].join(",");

      const sm = parseSourceMap({
        version: 3,
        sources: ["a.ts"],
        mappings,
      });

      expect(sm.skipped).toBe(1);
      expect(sm.segmentCount).toBe(2);
      expect(sm.originalPositionFor(0, 10)).toEqual({ source: "a.ts", line: 0, column: 10 });
      expect(sm.originalPositionFor(0, 20)).toEqual({ source: "a.ts", line: 0, column: 20 });
    });

    it("skips segments whose coordinates exceed Int32 max (0x7fffffff)", () => {
      const overflowCol = 0x7fffffff;
      const mappings = [
        encodeSeg([1, 0, 0, 1]),
        encodeSeg([overflowCol, 0, 0, 1]),
      ].join(",");

      const sm = parseSourceMap({
        version: 3,
        sources: ["a.ts"],
        mappings,
      });

      expect(sm.skipped).toBe(1);
      expect(sm.segmentCount).toBe(1);
      expect(sm.originalPositionFor(0, 1)).toEqual({ source: "a.ts", line: 0, column: 1 });
    });

    it("skips overlapping index map sections whose offset precedes already-ingested segments", () => {
      // Section 1 at (0,0) covers lines 0, 1, 2
      const sec1 = {
        version: 3,
        sources: ["s1.ts"],
        mappings: [
          encodeSeg([0, 0, 0, 0]),
          encodeSeg([0, 0, 1, 0]),
          encodeSeg([5, 0, 1, 5]),
        ].join(";"),
      };
      // Section 2 starts at (1, 0), overlapping Section 1's line 2 -> must be skipped
      const sec2OverlapLine = {
        version: 3,
        sources: ["s2.ts"],
        mappings: encodeSeg([0, 0, 0, 0]),
      };
      // Section 3 starts at (2, 3), earlier than Section 1's last segment (2, 5) -> must be skipped
      const sec3OverlapCol = {
        version: 3,
        sources: ["s3.ts"],
        mappings: encodeSeg([0, 0, 0, 0]),
      };
      // Section 4 starts at (3, 0), strictly after (2, 5) -> accepted
      const sec4Valid = {
        version: 3,
        sources: ["s4.ts"],
        mappings: encodeSeg([0, 0, 0, 0]),
      };

      const sm = parseSourceMap({
        version: 3,
        sections: [
          { offset: { line: 0, column: 0 }, map: sec1 },
          { offset: { line: 1, column: 0 }, map: sec2OverlapLine },
          { offset: { line: 2, column: 3 }, map: sec3OverlapCol },
          { offset: { line: 3, column: 0 }, map: sec4Valid },
        ],
      });

      expect(sm.skipped).toBe(2);
      expect(sm.originalPositionFor(0, 0)?.source).toBe("s1.ts");
      expect(sm.originalPositionFor(1, 0)?.source).toBe("s1.ts");
      expect(sm.originalPositionFor(2, 5)?.source).toBe("s1.ts");
      expect(sm.originalPositionFor(3, 0)?.source).toBe("s4.ts");
    });
  });

  describe("P3-1: permission-policy grant map leak & non-HTTP scheme rejection", () => {
    it("does not leak empty Maps when createPermissionGrants reaches max capacity", () => {
      const grants = createPermissionGrants({ max: 2 });
      const o1 = ["https:", "", "a.example.test"].join("/");
      const o2 = ["https:", "", "b.example.test"].join("/");
      const o3 = ["https:", "", "c.example.test"].join("/");

      expect(grants.allow(o1, "geolocation", "user")).toBe(true);
      expect(grants.allow(o2, "geolocation", "user")).toBe(true);
      expect(grants.allow(o3, "geolocation", "user")).toBe(false);
      expect(grants.size).toBe(2);
      expect(grants.get(o3, "geolocation")).toBeUndefined();
      // Updating an existing entry while at max capacity still works
      expect(grants.deny(o1, "geolocation", "ai")).toBe(true);
      expect(grants.get(o1, "geolocation")?.decision).toBe("deny");
      expect(grants.size).toBe(2);
      // Resetting o3 should find 0 entries
      expect(grants.reset({ origin: o3 })).toBe(0);
    });

    it("rejects non-HTTP schemes with numeric bodies in parseOriginArg while preserving host:port", () => {
      for (const bad of [
        "javascript:123",
        "file:8080",
        "data:123",
        "blob:123",
        "about:80",
        "chrome:9222",
        "mailto:123",
        "tel:10086",
        "JAVASCRIPT:99",
      ]) {
        expect(parseOriginArg(bad), bad).toBeNull();
      }
      expect(parseOriginArg("localhost:3000")).toBe(["https:", "", "localhost:3000"].join("/"));
      expect(parseOriginArg("example.test:8443")).toBe(["https:", "", "example.test:8443"].join("/"));
    });
  });
});
