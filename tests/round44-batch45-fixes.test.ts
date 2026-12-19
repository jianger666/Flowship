/**
 * 第 44 轮（Batch 45）浏览器隐私隔离、HAR 导出与路径脱敏回归测试：
 * - [P1-1] har.mjs：ensureHarDir 复用 ensureSafeDir，拒绝父目录为符号链接
 * - [P2-1] path-scrub.mjs：roots 大小写不敏感匹配 + 含空格路径不截断泄露 + /users/... 兜底脱敏
 * - [P2-2] incognito.mjs：retain 拒绝 wiping/retired 且从 free 移出，wipe 回调防并发串号
 * - [P3-1] har.mjs：buildHar 单条超限裁剪/回退满足 bytes <= maxBytes；writeHarFile 不覆盖 -99.har
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildHar, writeHarFile } from "../electron-app/browser/har.mjs";
import { createIncognitoManager } from "../electron-app/browser/incognito.mjs";
import { scrubPaths } from "../electron-app/browser/path-scrub.mjs";

let tmpDir = "";
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowship-r44-b45-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("Batch 45 [P1-1]：har.mjs ensureHarDir 复用 ensureSafeDir 校验父目录", () => {
  it("父目录（tasks/<taskId>）是符号链接时，writeHarFile 拒绝写入外部目录", () => {
    const externalDir = path.join(tmpDir, "external-target");
    fs.mkdirSync(externalDir, { recursive: true, mode: 0o700 });
    const symlinkTaskDir = path.join(tmpDir, "task-symlink");
    fs.symlinkSync(externalDir, symlinkTaskDir);

    const harDir = path.join(symlinkTaskDir, "browser-har");
    expect(() =>
      writeHarFile({
        dir: harDir,
        base: "net-20261218-120000",
        text: JSON.stringify({ log: { version: "1.2", entries: [] } }),
      }),
    ).toThrow(/不是普通目录|拒绝使用/);
    expect(fs.existsSync(path.join(externalDir, "browser-har"))).toBe(false);
  });
});

describe("Batch 45 [P2-1]：path-scrub.mjs 大小写不敏感匹配与含空格路径保护", () => {
  it("macOS 大小写差异且含空格的 userData 路径不会在空格处截断泄露 taskId", () => {
    const userData = "/Users/Alice/Library/Application Support/fe-ai-flow";
    const input = "error reading /users/alice/library/application support/fe-ai-flow/data/tasks/t_secret_99/trace.log";
    const out = scrubPaths(input, { roots: [userData] });
    expect(out).toBe("error reading …/trace.log");
    expect(out).not.toContain("t_secret_99");
    expect(out).not.toContain("Support");
    expect(out).not.toContain("alice");
  });

  it("Windows 大小写差异的 userData 路径也能精确脱敏", () => {
    const userData = "C:\\Users\\Alice\\AppData\\Roaming\\fe-ai-flow";
    const input = "open c:\\users\\alice\\appdata\\roaming\\fe-ai-flow\\data\\tasks\\t_win_1\\out.har failed";
    const out = scrubPaths(input, { roots: [userData] });
    expect(out).toBe("open …/out.har failed");
    expect(out).not.toContain("t_win_1");
    expect(out).not.toContain("alice");
  });

  it("通用兜底正则对 /users/... 与 /library/... 大小写不敏感生效，同时不误伤 /api/users", () => {
    expect(scrubPaths("open '/users/bob/private/key.pem'")).toBe("open '…/key.pem'");
    expect(scrubPaths("read /library/keychains/login.keychain-db")).toBe("read …/login.keychain-db");
    expect(scrubPaths("GET /api/users/42 200")).toBe("GET /api/users/42 200");
  });
});

describe("Batch 45 [P2-2]：incognito.mjs retain 与 wipe 异步回调互斥", () => {
  it("wiping 期间调用 retain 被拒绝且不写入 refs，wipe 完成后再按正常流程回收", async () => {
    let resolveWipe: () => void = () => {};
    const logs: string[] = [];
    const mgr = createIncognitoManager({
      wipe: () => new Promise<void>((r) => (resolveWipe = r)),
      log: (m) => logs.push(m),
      nextSeq: () => 1,
    });

    const p = mgr.allocate({ taskId: "t1", tabId: "tab1" });
    mgr.retain(p);
    const job = mgr.release(p);
    expect(mgr.stats()).toEqual({ live: 0, wiping: 1, free: 0, retired: 0 });

    // wiping 期间误调用 retain：应拒绝且不记入 refs
    mgr.retain(p);
    expect(mgr.stats()).toEqual({ live: 0, wiping: 1, free: 0, retired: 0 });
    expect(logs.some((m) => m.includes("拒绝 retain"))).toBe(true);

    // 等待 Promise.resolve().then(() => wipe(name)) 调度执行后再放行
    await Promise.resolve();
    resolveWipe();
    await job;
    expect(mgr.stats()).toEqual({ live: 0, wiping: 0, free: 1, retired: 0 });

    // 若直接 retain 池中已有 partition，应先从 free 移除避免再被 allocate 分配造成串号
    mgr.retain(p);
    expect(mgr.stats()).toEqual({ live: 1, wiping: 0, free: 0, retired: 0 });
  });

  it("retired 的 partition 调用 retain 同样被拒绝", async () => {
    const logs: string[] = [];
    const mgr = createIncognitoManager({
      wipe: vi.fn(async () => {
        throw new Error("wipe failed");
      }),
      log: (m) => logs.push(m),
      nextSeq: () => 2,
    });

    const p = mgr.allocate({ taskId: "t1", tabId: "tab1" });
    mgr.retain(p);
    await mgr.release(p);
    expect(mgr.stats()).toEqual({ live: 0, wiping: 0, free: 0, retired: 1 });

    mgr.retain(p);
    expect(mgr.stats()).toEqual({ live: 0, wiping: 0, free: 0, retired: 1 });
    expect(logs.some((m) => m.includes("拒绝 retain"))).toBe(true);
  });
});

describe("Batch 45 [P3-1]：har.mjs 单条超限裁剪与 -99.har 碰撞不覆盖", () => {
  it("buildHar 在单条条目超出 maxBytes 时裁剪正文/流帧（或清空条目），确保输出 bytes <= maxBytes 且 writeHarFile 不抛错", () => {
    const hugeEntry = {
      startedDateTime: "2026-12-18T00:00:00.000Z",
      time: 12,
      request: {
        method: "POST",
        url: ["https:", "", "example.invalid", "ws"].join("/"),
        postData: { mimeType: "text/plain", text: "A".repeat(4000) },
      },
      response: {
        status: 200,
        content: { size: 4000, mimeType: "text/plain", text: "B".repeat(4000) },
      },
      _webSocketMessages: [{ type: "receive", time: 1, opcode: 1, opName: "text", length: 4000, data: "C".repeat(4000) }],
    };

    // 1. 裁剪正文与流帧后可放进 maxBytes=2048
    const trimmed = buildHar({ entries: [hugeEntry], maxBytes: 2048 });
    expect(trimmed.bytes).toBeLessThanOrEqual(2048);
    expect(trimmed.kept).toBe(1);
    const parsed = JSON.parse(trimmed.text) as { log: { comment: string; entries: Array<Record<string, unknown>> } };
    expect(parsed.log.comment).toContain("已裁剪正文与流帧");
    expect(parsed.log.entries[0]!._webSocketMessages).toBeUndefined();
    // 不修改入参原对象
    expect(hugeEntry._webSocketMessages).toHaveLength(1);

    const harDir = path.join(tmpDir, "task-a", "browser-har");
    fs.mkdirSync(path.dirname(harDir), { recursive: true, mode: 0o700 });
    const written = writeHarFile({ dir: harDir, base: "net-trim", text: trimmed.text, maxBytes: 2048 });
    expect(written.bytes).toBeLessThanOrEqual(2048);

    // 2. 即使裁剪后仍超出极小 maxBytes（如 512），回退为空条目并注明
    const fallback = buildHar({ entries: [hugeEntry], maxBytes: 512 });
    expect(fallback.bytes).toBeLessThanOrEqual(512);
    expect(fallback.kept).toBe(0);
    expect(fallback.omitted).toBe(1);
  });

  it("writeHarFile 在 base.har 与 -2..-99.har 全部存在时不覆盖 -99.har，改为追加随机后缀", () => {
    const taskDir = path.join(tmpDir, "task-b");
    const harDir = path.join(taskDir, "browser-har");
    fs.mkdirSync(harDir, { recursive: true, mode: 0o700 });

    const base = "net-20261218-120000-example.invalid";
    const sentinel = '{"sentinel":"keep-99"}';
    fs.writeFileSync(path.join(harDir, `${base}.har`), "{}");
    for (let i = 2; i <= 99; i += 1) {
      fs.writeFileSync(path.join(harDir, `${base}-${i}.har`), i === 99 ? sentinel : "{}");
    }

    // 禁用 pruneHarDir 删文件（默认保留 20 个），直接验证 99 槽位全被占用时的碰撞回退逻辑
    const res = writeHarFile({
      fs: { ...fs, readdirSync: (() => []) as unknown as typeof fs.readdirSync },
      dir: harDir,
      base,
      text: '{"log":{"version":"1.2","entries":[]}}',
    });
    expect(res.file).not.toBe(`${base}-99.har`);
    expect(res.file.startsWith(`${base}-`)).toBe(true);
    expect(res.file.endsWith(".har")).toBe(true);
    // -99.har 保持原样未被覆盖
    expect(fs.readFileSync(path.join(harDir, `${base}-99.har`), "utf8")).toBe(sentinel);
  });
});
