import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";

import { writePrivateFileAtomic } from "@/lib/server/data-root";
import {
  cleanupStaleSettingsTmpFiles,
  readSettingsFile,
  readSettingsSnapshot,
  settingsFilePath,
  writeSettingsFileAtomic,
} from "@/lib/server/settings-fs";
import {
  exportDiagnostics,
  readFileTail,
  redactDiagnosticText,
} from "@/lib/server/diagnostics";

describe("Batch 22 P2-1 & P2-4: settings-fs globalThis 快照共享与损坏备份 0600 权限", () => {
  let tmpRoot: string;
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-b22-settings-"));
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
    delete (globalThis as unknown as Record<string, unknown>).__flowshipSettingsSnapshotV1__;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    delete (globalThis as unknown as Record<string, unknown>).__flowshipSettingsSnapshotV1__;
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("writeSettingsFileAtomic 刷新快照，且跨模块实例（模拟多 chunk）共享同一 globalThis 快照", async () => {
    expect(readSettingsSnapshot()).toBeNull();

    await writeSettingsFileAtomic({
      apiKey: "",
      defaultModel: { id: "claude-sonnet" },
      repos: [],
      keepAliveAfterReply: true,
      advanceReuseSession: true,
    });

    const snap1 = readSettingsSnapshot();
    expect(snap1?.keepAliveAfterReply).toBe(true);
    expect(snap1?.advanceReuseSession).toBe(true);

    // 模拟 Next.js 独立 route chunk 重新加载 settings-fs.ts
    vi.resetModules();
    const freshMod = await import("@/lib/server/settings-fs");
    const snap2 = freshMod.readSettingsSnapshot();
    expect(snap2?.keepAliveAfterReply).toBe(true);
    expect(snap2?.advanceReuseSession).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "config.json 损坏备份以 mode 0o600 直接创建，不存在 0644 暴露窗口",
    async () => {
      const cfgPath = settingsFilePath();
      await fs.writeFile(cfgPath, '{"apiKey": "sk-secret", broken', "utf-8");

      const writeSpy = vi.spyOn(fs, "writeFile");
      const res = await readSettingsFile();
      expect(res.status).toBe("error");

      const files = await fs.readdir(tmpRoot);
      const corruptName = files.find((f) => f.startsWith("config.json.corrupt-"));
      expect(corruptName).toBeDefined();

      const corruptCall = writeSpy.mock.calls.find(
        ([p]) => typeof p === "string" && p.endsWith(corruptName!),
      );
      expect(corruptCall).toBeDefined();
      expect(corruptCall?.[2]).toMatchObject({ encoding: "utf-8", mode: 0o600 });

      const st = await fs.stat(path.join(tmpRoot, corruptName!));
      expect(st.mode & 0o777).toBe(0o600);
    },
  );
});

describe("Batch 22 P3-1: writePrivateFileAtomic 使用 12 位 hex 随机后缀", () => {
  let tmpRoot: string;
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-b22-dataroot-"));
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("临时文件名匹配 12 位小写 hex 后缀，且可被 cleanupStaleSettingsTmpFiles 清理", async () => {
    const renameSpy = vi.spyOn(fs, "rename");
    const target = settingsFilePath();
    await writePrivateFileAtomic(target, '{"ok":true}');

    expect(renameSpy).toHaveBeenCalledTimes(1);
    const tmpPath = String(renameSpy.mock.calls[0]![0]);
    const tmpName = path.basename(tmpPath);
    expect(tmpName).toMatch(/^config\.json\.tmp\.\d+\.[0-9a-f]{12}$/);

    // 模拟同形态遗留临时文件可被 cleanupStaleSettingsTmpFiles 清理
    const stalePath = path.join(tmpRoot, tmpName);
    await fs.writeFile(stalePath, "stale", "utf-8");
    const removed = await cleanupStaleSettingsTmpFiles({
      now: Date.now() + 60 * 60 * 1000,
    });
    expect(removed).toBe(1);
  });
});

describe("Batch 22 P2-2, P2-3 & P3-2: diagnostics 短读无 NUL、UTF-8 截断、JSON Authorization 脱敏与 0600 防覆盖", () => {
  let tmpRoot: string;
  let fakeHome: string;
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-b22-diag-"));
    fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-b22-home-"));
    await fs.mkdir(path.join(fakeHome, "Downloads"), { recursive: true });
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    await fs.rm(fakeHome, { recursive: true, force: true }).catch(() => {});
  });

  it("readFileTail 在短读/文件截断时仅解码实际读取字节，不混入 NUL", async () => {
    let readCount = 0;
    const fakeFh = {
      stat: vi.fn(async () => ({ size: 120 })),
      read: vi.fn(async (buf: Buffer, offset: number) => {
        readCount += 1;
        if (readCount === 1) {
          const chunk = Buffer.from("line-1\nline-2\n", "utf8");
          chunk.copy(buf, offset);
          return { bytesRead: chunk.length, buffer: buf };
        }
        return { bytesRead: 0, buffer: buf };
      }),
      close: vi.fn(async () => {}),
    };
    vi.spyOn(fs, "open").mockResolvedValueOnce(
      fakeFh as unknown as Awaited<ReturnType<typeof fs.open>>,
    );

    const out = await readFileTail("/tmp/fake-rotated.log", 200);
    expect(out).toBe("line-1\nline-2\n");
    expect(out.includes("\0")).toBe(false);
    expect(fakeFh.close).toHaveBeenCalledTimes(1);
  });

  it("readFileTail 截取多字节中文日志尾部时裁掉首个残缺半行，不产生乱码", async () => {
    const logPath = path.join(tmpRoot, "zh.log");
    const lines = [
      "第一行中文日志内容用于制造偏移量",
      "第二行中文日志内容继续拉长字节长度",
      "第三行完整中文日志",
      "第四行结尾日志",
    ];
    const full = `${lines.join("\n")}\n`;
    await fs.writeFile(logPath, full, "utf8");

    // 精确切在第二行某个 3 字节中文字符的中间（start > 0）
    const totalBytes = Buffer.byteLength(full, "utf8");
    const line1Bytes = Buffer.byteLength(`${lines[0]}\n`, "utf8");
    const cutStart = line1Bytes + 4; // 落在第 2 个汉字的中间字节
    const maxBytes = totalBytes - cutStart;

    const tail = await readFileTail(logPath, maxBytes);
    expect(tail).toBe("第三行完整中文日志\n第四行结尾日志\n");
    expect(tail.includes("\uFFFD")).toBe(false);
  });

  it("redactDiagnosticText 覆盖 JSON 引号形态与普通形态的 Authorization 头", () => {
    const sample = [
      '"Authorization": "Basic dXNlcjpwYXNz"',
      '{"Authorization": "Token abcdef123456"}',
      "Authorization: Bearer tok_1234567890abcdef",
      "authorization='Basic c2VjcmV0OnBhc3M='",
    ].join("\n");

    const redacted = redactDiagnosticText(sample);
    expect(redacted).not.toContain("dXNlcjpwYXNz");
    expect(redacted).not.toContain("abcdef123456");
    expect(redacted).not.toContain("tok_1234567890abcdef");
    expect(redacted).not.toContain("c2VjcmV0OnBhc3M=");
    expect(redacted).toContain('"Authorization": "Basic [REDACTED]"');
    expect(redacted).toContain('{"Authorization": "Token [REDACTED]"}');
    expect(redacted).toContain("Authorization: Bearer [REDACTED]");
  });

  it("exportDiagnostics 同秒连续导出不覆盖且 Unix 下权限为 0600", async () => {
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    const p1 = await exportDiagnostics("1.2.3");
    const p2 = await exportDiagnostics("1.2.3");

    expect(p1).not.toBe(p2);
    expect(path.dirname(p1)).toBe(path.join(fakeHome, "Downloads"));
    expect(path.dirname(p2)).toBe(path.join(fakeHome, "Downloads"));

    const [c1, c2] = await Promise.all([
      fs.readFile(p1, "utf8"),
      fs.readFile(p2, "utf8"),
    ]);
    expect(c1).toContain("===== Flowship 诊断包 =====");
    expect(c2).toContain("===== Flowship 诊断包 =====");

    if (process.platform !== "win32") {
      const [s1, s2] = await Promise.all([fs.stat(p1), fs.stat(p2)]);
      expect(s1.mode & 0o777).toBe(0o600);
      expect(s2.mode & 0o777).toBe(0o600);
    }
  });
});
