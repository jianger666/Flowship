/**
 * 第 42 轮（Batch 43）电脑操作凭据存储、Windows 提权安装器与审计日志边界修复回归测试：
 * - [P2-1] win-helper/installer.mjs：恶意 SystemRoot（UNC / 用户目录 / 穿越）回落 C:\Windows
 * - [P2-2] redact-secret.mjs：redactError 同步脱敏 err.stack 与嵌套 err.cause（含防环）
 * - [P3-1] win-helper/client.mjs：大块响应在 Buffer.concat 前提前拒收，settled 后忽略尾包
 * - [P3-2] audit.mjs 目录被删后 ENOENT 自愈与 prune 清理 sizes；cooldown-store.mjs fsync 落盘
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuditLog } from "../electron-app/desktop/audit.mjs";
import { createCooldownStore } from "../electron-app/desktop/cooldown-store.mjs";
import { SECRET_MASK, redactError } from "../electron-app/desktop/redact-secret.mjs";
import { createHelperClient, HelperClientError } from "../electron-app/desktop/win-helper/client.mjs";
import { createHelperInstaller } from "../electron-app/desktop/win-helper/installer.mjs";
import { ASSET_FILES, assetSha256 } from "../electron-app/desktop/win-helper/protocol.mjs";

let tmpDir = "";
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowship-r42-b43-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("Batch 43 [P2-1]：win-helper/installer.mjs 校验 env.SystemRoot", () => {
  const makeInstaller = (systemRoot: string | undefined) => {
    const assetsDir = path.join(tmpDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const expectedHashes: Record<string, string> = {};
    for (const file of Object.values(ASSET_FILES)) {
      const content = Buffer.from(`content-of-${file}`, "utf8");
      fs.writeFileSync(path.join(assetsDir, file), content);
      expectedHashes[file] = assetSha256(content);
    }

    const spawned: string[] = [];
    const fakeSpawn = vi.fn((cmd: string) => {
      spawned.push(cmd);
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        kill: vi.fn(),
      });
      queueMicrotask(() => {
        child.emit("close", 1);
      });
      return child;
    });

    const installer = createHelperInstaller({
      platform: "win32",
      env: {
        SystemRoot: systemRoot,
        ProgramFiles: "C:\\Program Files",
        ProgramData: "C:\\ProgramData",
      },
      spawn: fakeSpawn as never,
      assetsDir,
      expectedHashes,
      client: {
        status: async () => ({ ok: false, code: "NOT_RUNNING", fields: {} }),
      },
    });
    return { installer, spawned };
  };

  it.each([
    ["UNC 路径", "\\\\attacker\\share"],
    ["用户目录", "C:\\Users\\evil\\Windows"],
    ["目录穿越", "C:\\Windows\\..\\evil"],
    ["相对路径", "..\\Windows"],
    ["空字符串", ""],
  ])("恶意或非法 SystemRoot（%s）回落到 C:\\Windows", async (_label, badRoot) => {
    const { installer, spawned } = makeInstaller(badRoot);
    await installer.install();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("合法本地盘符 Windows 目录（如 D:\\Windows）正常保留", async () => {
    const { installer, spawned } = makeInstaller("D:\\Windows\\");
    await installer.install();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toBe("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });
});

describe("Batch 43 [P2-2]：redactError 覆盖 stack 与嵌套 cause", () => {
  const secret = 'P@ss"word\\123';

  it("message 不含密码但 stack 含密码时，脱敏并返回新 Error", () => {
    const err = new Error("generic failure");
    err.stack = `Error: generic failure\n    at nativeCall(${secret}:1:1)`;
    const out = redactError(err, secret) as Error;
    expect(out).not.toBe(err);
    expect(out).toBeInstanceOf(Error);
    expect(out.message).toBe("generic failure");
    expect(out.stack).toContain(SECRET_MASK);
    expect(out.stack).not.toContain(secret);
  });

  it("递归脱敏嵌套 err.cause（含原串与 JSON 转义形式）并防止循环引用死循环", () => {
    const deep = new Error(`deep failed with ${JSON.stringify(secret)}`);
    const mid = new Error("mid failure");
    (mid as Error & { cause?: unknown }).cause = deep;
    const top = new Error("top failure");
    (top as Error & { cause?: unknown; code?: string }).cause = mid;
    (top as Error & { code?: string }).code = "E_UNLOCK";

    const out = redactError(top, secret) as Error & { cause?: Error & { cause?: Error }; code?: string };
    expect(out).not.toBe(top);
    expect(out.code).toBe("E_UNLOCK");
    expect(out.cause?.message).toBe("mid failure");
    expect(out.cause?.cause?.message).toContain(SECRET_MASK);
    expect(out.cause?.cause?.message).not.toContain(secret);
    expect(out.cause?.cause?.stack).not.toContain(secret);

    // 循环引用不会爆栈
    const a = new Error("loop a");
    const b = new Error(`loop b ${secret}`);
    (a as Error & { cause?: unknown }).cause = b;
    (b as Error & { cause?: unknown }).cause = a;
    const cyc = redactError(a, secret) as Error & { cause?: Error };
    expect(cyc.cause?.message).toContain(SECRET_MASK);
    expect(cyc.cause?.message).not.toContain(secret);
  });
});

describe("Batch 43 [P3-1]：win-helper/client.mjs 大块响应前置拦截与 settled 早退", () => {
  it("收到超长 chunk 时在 Buffer.concat 之前直接以 BAD_RESPONSE 拒收，后续尾包被忽略", async () => {
    const socket = Object.assign(new EventEmitter(), {
      write: vi.fn(),
      destroy: vi.fn(),
    });
    const client = createHelperClient({
      readFile: async () => "FlowshipUnlock-0123456789abcdef0123456789abcdef",
      connect: () => socket as never,
    });

    const concatSpy = vi.spyOn(Buffer, "concat");
    const reqPromise = client.ping({ timeoutMs: 5_000 });
    await Promise.resolve();
    await Promise.resolve();

    // 发送超过 8192B 的单个大块数据
    socket.emit("data", Buffer.alloc(16_384, 0x41));
    // settled 之后继续收到 data 不应触发二次处理或 Buffer.concat
    socket.emit("data", Buffer.from("ok\n"));

    await expect(reqPromise).rejects.toBeInstanceOf(HelperClientError);
    await expect(reqPromise).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    expect(concatSpy).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
    concatSpy.mockRestore();
  });
});

describe("Batch 43 [P3-2]：audit.mjs 目录删除自愈与 cooldown-store.mjs fsync 落盘", () => {
  it("audit.mjs 运行中目录被删时自动重建并成功写入，且 prune 清理过期 day 缓存", async () => {
    const auditDir = path.join(tmpDir, "desktop-audit");
    let currentTime = new Date(2026, 5, 1, 12, 0, 0).getTime();
    const audit = createAuditLog({
      dir: auditDir,
      now: () => currentTime,
      retentionDays: 7,
    });

    await audit.write({ type: "action", op: "first", ok: true });
    expect(fs.existsSync(path.join(auditDir, "2026-06-01.jsonl"))).toBe(true);

    // 运行期间目录被外部删掉
    fs.rmSync(auditDir, { recursive: true, force: true });
    expect(fs.existsSync(auditDir)).toBe(false);

    // 再次写入应自动重建目录并落盘，而不是持续 ENOENT
    await audit.write({ type: "action", op: "recovered", ok: true });
    const content = fs.readFileSync(path.join(auditDir, "2026-06-01.jsonl"), "utf8");
    expect(content).toContain('"op":"recovered"');

    // 推进 20 天后 prune 删除过期文件
    currentTime = new Date(2026, 5, 21, 12, 0, 0).getTime();
    await audit.prune();
    expect(fs.existsSync(path.join(auditDir, "2026-06-01.jsonl"))).toBe(false);
  });

  it("cooldown-store.mjs 在 fsImpl 支持 openSync/fsyncSync/closeSync 时先 fsync 再 rename，同时兼容精简 fsImpl", () => {
    const calls: string[] = [];
    const targetFile = path.join(tmpDir, "desktop-state", "unlock-cooldown.json");
    const storeWithFsync = createCooldownStore({
      file: targetFile,
      fsImpl: {
        ...fs,
        openSync: (...args: Parameters<typeof fs.openSync>) => {
          calls.push("openSync");
          return fs.openSync(...args);
        },
        writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
          calls.push("writeFileSync");
          return fs.writeFileSync(...args);
        },
        fsyncSync: (fd: number) => {
          calls.push("fsyncSync");
          return fs.fsyncSync(fd);
        },
        closeSync: (fd: number) => {
          calls.push("closeSync");
          return fs.closeSync(fd);
        },
        renameSync: (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          calls.push("renameSync");
          return fs.renameSync(oldPath, newPath);
        },
      },
    });

    storeWithFsync.save(1_700_000_999_000);
    expect(calls).toEqual(["openSync", "writeFileSync", "fsyncSync", "closeSync", "renameSync"]);
    expect(storeWithFsync.load()).toBe(1_700_000_999_000);

    // 精简 fsImpl（无 openSync/fsyncSync/closeSync）仍可正常落盘
    const minimalFile = path.join(tmpDir, "desktop-state", "minimal-cooldown.json");
    const minimalStore = createCooldownStore({
      file: minimalFile,
      fsImpl: {
        readFileSync: fs.readFileSync,
        writeFileSync: fs.writeFileSync,
        renameSync: fs.renameSync,
        mkdirSync: fs.mkdirSync,
        unlinkSync: fs.unlinkSync,
      },
    });
    minimalStore.save(1_700_000_123_000);
    expect(minimalStore.load()).toBe(1_700_000_123_000);
  });
});
