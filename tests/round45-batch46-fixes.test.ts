import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  PDF_TEMPLATE_MAX,
  buildElectronPdfOptions,
  parsePdfOptions,
  sanitizePdfTemplate,
} from "../electron-app/browser/pdf-options.mjs";
import {
  MAX_STORAGE_VALUE_CHARS,
  parseStateFile,
  readStateFile,
  writeStateFile,
} from "../electron-app/browser/storage-policy.mjs";

const EXAMPLE_ORIGIN = ["https:", "", "example.test"].join("/");

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Round 45 / Batch 46 fixes", () => {
  describe("P1-1: readStateFile / writeStateFile directory & fd hardening", () => {
    it("passes O_NONBLOCK to openSync when available", () => {
      const root = makeTempDir("flowship-r45-nonblock-");
      const dir = path.join(root, "browser-state");
      writeStateFile({ dir, base: "snap", text: JSON.stringify({ version: 1, cookies: [] }) });

      const seenFlags: number[] = [];
      const wrappedFs = {
        ...fs,
        constants: fs.constants,
        openSync: (filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
          seenFlags.push(Number(flags));
          return fs.openSync(filePath, flags, mode);
        },
      };

      const content = readStateFile({ fs: wrappedFs as unknown as typeof fs, dir, base: "snap" });
      expect(JSON.parse(content)).toEqual({ version: 1, cookies: [] });
      expect(seenFlags.length).toBe(1);
      if (typeof fs.constants.O_NONBLOCK === "number") {
        expect((seenFlags[0] & fs.constants.O_NONBLOCK) !== 0).toBe(true);
      }
    });

    it("loops over short readSync returns without truncating JSON", () => {
      const root = makeTempDir("flowship-r45-shortread-");
      const dir = path.join(root, "browser-state");
      const payload = JSON.stringify({
        version: 1,
        cookies: [],
        origins: [{ origin: EXAMPLE_ORIGIN, localStorage: [{ name: "k", value: "v".repeat(500) }] }],
      });
      writeStateFile({ dir, base: "chunked", text: payload });

      let readCalls = 0;
      const wrappedFs = {
        ...fs,
        constants: fs.constants,
        readSync: (
          fd: number,
          buffer: NodeJS.ArrayBufferView,
          offset: number,
          length: number,
          position: fs.ReadPosition | null,
        ) => {
          readCalls += 1;
          return fs.readSync(fd, buffer, offset, Math.min(length, 37), position);
        },
      };

      const content = readStateFile({ fs: wrappedFs as unknown as typeof fs, dir, base: "chunked" });
      expect(content).toBe(payload);
      expect(readCalls).toBeGreaterThan(5);
    });

    it("rejects files whose POSIX uid does not match current user", () => {
      if (process.platform === "win32" || typeof process.getuid !== "function") return;
      const root = makeTempDir("flowship-r45-uid-");
      const dir = path.join(root, "browser-state");
      writeStateFile({ dir, base: "owned", text: JSON.stringify({ version: 1, cookies: [] }) });

      const foreignUid = process.getuid() + 1;
      const wrappedFs = {
        ...fs,
        constants: fs.constants,
        fstatSync: (fd: number) => {
          const real = fs.fstatSync(fd);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === "uid") return foreignUid;
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        },
      };

      expect(() =>
        readStateFile({ fs: wrappedFs as unknown as typeof fs, dir, base: "owned" }),
      ).toThrow(/属主不是当前用户/);
    });

    it("rejects symlinked parent directory via ensureSafeDir on both writeStateFile and readStateFile", () => {
      const root = makeTempDir("flowship-r45-symlink-");
      const realTaskDir = path.join(root, "real-task");
      const linkTaskDir = path.join(root, "link-task");
      fs.mkdirSync(path.join(realTaskDir, "browser-state"), { recursive: true, mode: 0o700 });
      fs.symlinkSync(realTaskDir, linkTaskDir);

      const dirViaLink = path.join(linkTaskDir, "browser-state");
      expect(() =>
        writeStateFile({ dir: dirViaLink, base: "s1", text: JSON.stringify({ version: 1, cookies: [] }) }),
      ).toThrow(/不是普通目录/);
      expect(() => readStateFile({ dir: dirViaLink, base: "s1" })).toThrow(/不是普通目录/);
    });
  });

  describe("P2-1: parseStateFile enforces MAX_STORAGE_VALUE_CHARS", () => {
    it("rejects localStorage item whose value exceeds MAX_STORAGE_VALUE_CHARS", () => {
      const text = JSON.stringify({
        version: 1,
        cookies: [],
        origins: [
          {
            origin: EXAMPLE_ORIGIN,
            localStorage: [{ name: "big", value: "a".repeat(MAX_STORAGE_VALUE_CHARS + 1) }],
          },
        ],
      });
      const res = parseStateFile(text, { checkUrl: () => ({ ok: true }) });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toContain("localStorage 值过长");
      }
    });

    it("accepts localStorage item at exactly MAX_STORAGE_VALUE_CHARS", () => {
      const text = JSON.stringify({
        version: 1,
        cookies: [],
        origins: [
          {
            origin: EXAMPLE_ORIGIN,
            localStorage: [{ name: "exact", value: "a".repeat(MAX_STORAGE_VALUE_CHARS) }],
          },
        ],
      });
      const res = parseStateFile(text, { checkUrl: () => ({ ok: true }) });
      expect(res.ok).toBe(true);
    });
  });

  describe("P2-2: sanitizePdfTemplate truncates on atomic unit boundaries", () => {
    it("never splits placeholder <span> tags at PDF_TEMPLATE_MAX boundary", () => {
      const raw = `${"a".repeat(PDF_TEMPLATE_MAX - 10)}<span class="pageNumber"></span>`;
      const out = sanitizePdfTemplate(raw);
      expect(out.length).toBeLessThanOrEqual(PDF_TEMPLATE_MAX);
      expect(out).toBe("a".repeat(PDF_TEMPLATE_MAX - 10));
      expect(out).not.toContain("<span");
    });

    it("never splits HTML entities (&amp;, &lt;, &gt;) at PDF_TEMPLATE_MAX boundary", () => {
      const rawAmp = `${"a".repeat(PDF_TEMPLATE_MAX - 2)}&`;
      const outAmp = sanitizePdfTemplate(rawAmp);
      expect(outAmp.length).toBeLessThanOrEqual(PDF_TEMPLATE_MAX);
      expect(outAmp).toBe("a".repeat(PDF_TEMPLATE_MAX - 2));
      expect(outAmp).not.toContain("&");

      const rawLt = `${"b".repeat(PDF_TEMPLATE_MAX - 1)}<`;
      const outLt = sanitizePdfTemplate(rawLt);
      expect(outLt.length).toBeLessThanOrEqual(PDF_TEMPLATE_MAX);
      expect(outLt).toBe("b".repeat(PDF_TEMPLATE_MAX - 1));
    });

    it("keeps full placeholder spans up to PDF_TEMPLATE_MAX without partial trailing tag", () => {
      const span = '<span class="title"></span>';
      const out = sanitizePdfTemplate(span.repeat(200));
      expect(out.length).toBeLessThanOrEqual(PDF_TEMPLATE_MAX);
      expect(out.length % span.length).toBe(0);
      expect(out).toBe(span.repeat(Math.floor(PDF_TEMPLATE_MAX / span.length)));
    });
  });

  describe("P3-1: buildElectronPdfOptions includes marginType: 'custom'", () => {
    it("sets margins.marginType to 'custom' when margins are configured", () => {
      const parsed = parsePdfOptions({ margins: { top: 0.5, left: 0.75 } }) as {
        options?: Record<string, unknown>;
      };
      const electronOpts = buildElectronPdfOptions(parsed.options);
      expect(electronOpts.margins).toEqual({
        marginType: "custom",
        top: 0.5,
        bottom: 0.4,
        left: 0.75,
        right: 0.4,
      });
    });
  });
});
