/**
 * 设置页「数据导入 / 导出」（src/lib/server/data-transfer.ts）：
 * 导出只收勾选范围（凭据备份族 / 运行产物不进包）、导入校验认清单与路径安全、
 * 启动替换保住备份。dataRoot 靠 FLOWSHIP_DATA_DIR 注入临时目录，不碰真实数据。
 */
import { createReadStream } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Open as openZipDirectory } from "unzipper";

import {
  applyPendingImportOnBoot,
  beginImportExtract,
  cancelImport,
  exportDataPackage,
  getImportStatus,
  listDataExportScopes,
  saveImportUpload,
  validateImportPackage,
} from "@/lib/server/data-transfer";

const tmpRoot = path.join(os.tmpdir(), `flowship-dt-${process.pid}-${Date.now()}`);
const dataDir = path.join(tmpRoot, "data");
const fakeHome = path.join(tmpRoot, "home");
const transferDir = path.join(tmpRoot, "data-transfer");

const savedEnv = { data: process.env.FLOWSHIP_DATA_DIR, home: process.env.HOME };

const writeFile = async (rel: string, content: string) => {
  const p = path.join(dataDir, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, content, "utf8");
};

const zipEntryNames = async (zipPath: string): Promise<string[]> => {
  const dir = await openZipDirectory.file(zipPath);
  return dir.files.filter((f) => f.type === "File").map((f) => f.path).sort();
};

const waitReady = async (): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    const s = await getImportStatus();
    if (s.phase === "ready") return;
    if (s.phase === "error") throw new Error(`解压失败：${s.error}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("解压超时");
};

// 手工拼一个 stored（不压缩）zip：要造 archiver 不肯写的条目（../ 路径、符号链接）只能这么来
const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (buf: Buffer): number => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const buildStoredZip = (entries: Array<{ name: string; data: Buffer; unixMode?: number }>): Buffer => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, e.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // unix 造的包，external attrs 才按 unix mode 解释
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((e.unixMode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + e.data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
};

beforeAll(async () => {
  process.env.FLOWSHIP_DATA_DIR = dataDir;
  process.env.HOME = fakeHome;
  await fs.mkdir(fakeHome, { recursive: true });
  await writeFile("tasks/t1/meta.json", JSON.stringify({ title: "测试任务" }));
  await writeFile("tasks/t1/note.md", "任务内容");
  await writeFile("config.json", JSON.stringify({ apiKey: "sk-test" }));
  // 凭据备份族：绝不能进包（diagnostics.ts 同一条警告）
  await writeFile("config.json.bak", JSON.stringify({ apiKey: "sk-old" }));
  await writeFile("custom-actions/a.json", "{}");
  await writeFile("skills/s1/SKILL.md", "# skill");
  // 运行产物与未勾选范围：不进包
  await writeFile("diagnostics/x.txt", "noise");
  await writeFile("logs/y.txt", "noise");
  await writeFile("worktrees/w1/code.txt", "code");
  await writeFile("pi-sessions/p1.json", "{}");
});

afterAll(async () => {
  if (savedEnv.data === undefined) delete process.env.FLOWSHIP_DATA_DIR;
  else process.env.FLOWSHIP_DATA_DIR = savedEnv.data;
  if (savedEnv.home === undefined) delete process.env.HOME;
  else process.env.HOME = savedEnv.home;
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("导出", () => {
  it("只收勾选范围：清单、任务、设置、能力在包里；凭据备份族 / 运行产物 / 未勾选范围不在", async () => {
    const r = await exportDataPackage(["tasks", "settings", "capabilities"], "9.9.9");
    try {
      const names = await zipEntryNames(r.path);
      expect(names).toContain("flowship-data.json");
      expect(names).toContain("tasks/t1/meta.json");
      expect(names).toContain("tasks/t1/note.md");
      expect(names).toContain("config.json");
      expect(names).toContain("custom-actions/a.json");
      expect(names).toContain("skills/s1/SKILL.md");
      expect(names).not.toContain("config.json.bak");
      expect(names.some((n) => n.startsWith("diagnostics/"))).toBe(false);
      expect(names.some((n) => n.startsWith("logs/"))).toBe(false);
      expect(names.some((n) => n.startsWith("worktrees/"))).toBe(false);
      expect(names.some((n) => n.startsWith("pi-sessions/"))).toBe(false);
      expect(r.scopeIds).toEqual(["tasks", "settings", "capabilities"]);
    } finally {
      await fs.rm(r.path, { force: true });
    }
  });

  it("清单内容对得上：kind / version / scopes / appVersion", async () => {
    const r = await exportDataPackage(["tasks"], "1.2.3");
    try {
      const dir = await openZipDirectory.file(r.path);
      const entry = dir.files.find((f) => f.path === "flowship-data.json")!;
      const manifest = JSON.parse((await entry.buffer()).toString("utf8")) as Record<string, unknown>;
      expect(manifest.kind).toBe("flowship-data");
      expect(manifest.version).toBe(1);
      expect(manifest.scopes).toEqual(["tasks"]);
      expect(manifest.appVersion).toBe("1.2.3");
    } finally {
      await fs.rm(r.path, { force: true });
    }
  });

  it("范围体积：tasks 数得出字节，未勾选的 worktrees 也报体积（导出框要展示）", async () => {
    const scopes = await listDataExportScopes();
    const tasks = scopes.find((s) => s.scope.id === "tasks")!;
    const worktrees = scopes.find((s) => s.scope.id === "worktrees")!;
    expect(tasks.bytes).toBeGreaterThan(0);
    expect(tasks.fileCount).toBe(2);
    expect(worktrees.bytes).toBe(4);
  });

  it("什么都不选报错", async () => {
    await expect(exportDataPackage([], undefined)).rejects.toThrow("至少选择一项");
  });
});

describe("导入：校验", () => {
  it("没有清单的 zip 不是数据包，拒绝", async () => {
    const zipPath = path.join(tmpRoot, "plain.zip");
    await fs.writeFile(zipPath, buildStoredZip([{ name: "a.txt", data: Buffer.from("hi") }]));
    await expect(validateImportPackage(zipPath)).rejects.toThrow("不是 Flowship 导出的数据包");
  });

  it("带 ../ 的路径整包拒绝（zip slip）", async () => {
    const zipPath = path.join(tmpRoot, "evil.zip");
    const manifest = Buffer.from(JSON.stringify({ kind: "flowship-data", version: 1, exportedAt: "2026-12-08T00:00:00.000Z", scopes: ["tasks"] }));
    await fs.writeFile(
      zipPath,
      buildStoredZip([
        { name: "flowship-data.json", data: manifest },
        { name: "../evil.txt", data: Buffer.from("x") },
      ]),
    );
    await expect(validateImportPackage(zipPath)).rejects.toThrow("不安全的文件路径");
  });

  it("Windows 口径数出不受支持的文件名（冒号 / 设备名 / 尾随空格），当前平台口径不数", async () => {
    const zipPath = path.join(tmpRoot, "names.zip");
    const manifest = Buffer.from(JSON.stringify({ kind: "flowship-data", version: 1, exportedAt: "2026-12-08T00:00:00.000Z", scopes: ["tasks"] }));
    await fs.writeFile(
      zipPath,
      buildStoredZip([
        { name: "flowship-data.json", data: manifest },
        { name: "tasks/a:b.txt", data: Buffer.from("x") },
        { name: "tasks/CON.txt", data: Buffer.from("x") },
        { name: "tasks/trail ", data: Buffer.from("x") },
        { name: "tasks/ok name.txt", data: Buffer.from("x") },
      ]),
    );
    const win = await validateImportPackage(zipPath, "win32");
    expect(win.unsupportedNameCount).toBe(3);
    const here = await validateImportPackage(zipPath);
    if (process.platform === "win32") expect(here.unsupportedNameCount).toBe(3);
    else expect(here.unsupportedNameCount).toBeUndefined();
  });
});

describe("导入：解压待命 → 启动替换", () => {
  it("全流程：上传校验 → 解压 ready → 启动时替换且旧数据进备份", async () => {
    const exported = await exportDataPackage(["tasks", "settings"], "9.9.9");
    const summary = await saveImportUpload(createReadStream(exported.path));
    expect(summary.scopes).toEqual(["tasks", "settings"]);
    expect((await getImportStatus()).phase).toBe("staged");

    await beginImportExtract();
    await waitReady();

    // 模拟「另一台电脑」的现状：数据目录里是它自己的老任务
    await fs.rm(path.join(dataDir, "tasks"), { recursive: true, force: true });
    await writeFile("tasks/old/meta.json", JSON.stringify({ title: "老任务" }));

    const r = await applyPendingImportOnBoot();
    expect(r.applied).toBe(true);
    // 新数据就位
    const meta = JSON.parse(await fs.readFile(path.join(dataDir, "tasks/t1/meta.json"), "utf8")) as { title: string };
    expect(meta.title).toBe("测试任务");
    // 旧数据在备份里、且只在备份里
    const backupRoot = path.join(tmpRoot, "data-backups");
    const backups = await fs.readdir(backupRoot);
    expect(backups).toHaveLength(1);
    const oldMeta = JSON.parse(
      await fs.readFile(path.join(backupRoot, backups[0]!, "tasks/old/meta.json"), "utf8"),
    ) as { title: string };
    expect(oldMeta.title).toBe("老任务");
    // 状态记了生效结果
    const status = await getImportStatus();
    expect(status.phase).toBe("idle");
    expect(status.lastResult?.ok).toBe(true);
    await fs.rm(exported.path, { force: true });
  });

  it("符号链接条目解压时跳过（不往数据目录里埋外链），普通文件照常落地", async () => {
    const manifest = Buffer.from(JSON.stringify({ kind: "flowship-data", version: 1, exportedAt: "2026-12-08T00:00:00.000Z", scopes: ["tasks"] }));
    const zip = buildStoredZip([
      { name: "flowship-data.json", data: manifest },
      { name: "tasks/real.txt", data: Buffer.from("real") },
      { name: "tasks/link", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 },
    ]);
    const zipPath = path.join(tmpRoot, "link.zip");
    await fs.writeFile(zipPath, zip);
    await saveImportUpload(createReadStream(zipPath));
    await beginImportExtract();
    await waitReady();
    const ready = path.join(transferDir, "ready");
    expect(await fs.readFile(path.join(ready, "tasks/real.txt"), "utf8")).toBe("real");
    await expect(fs.lstat(path.join(ready, "tasks/link"))).rejects.toThrow();
    await cancelImport();
    expect((await getImportStatus()).phase).toBe("idle");
  });

  it("单个文件写不下去不废整包：跳过并记下名字，其余照常 ready", async () => {
    const manifest = Buffer.from(JSON.stringify({ kind: "flowship-data", version: 1, exportedAt: "2026-12-08T00:00:00.000Z", scopes: ["tasks"] }));
    const zip = buildStoredZip([
      { name: "flowship-data.json", data: manifest },
      { name: "tasks/blocker", data: Buffer.from("file") },
      // 父级 tasks/blocker 是普通文件：这一条在任何平台都建不出目录、必然写失败
      { name: "tasks/blocker/inner.txt", data: Buffer.from("x") },
      { name: "tasks/fine.txt", data: Buffer.from("fine") },
    ]);
    const zipPath = path.join(tmpRoot, "partial.zip");
    await fs.writeFile(zipPath, zip);
    await saveImportUpload(createReadStream(zipPath));
    await beginImportExtract();
    await waitReady();
    const ready = path.join(transferDir, "ready");
    expect(await fs.readFile(path.join(ready, "tasks/fine.txt"), "utf8")).toBe("fine");
    await expect(fs.lstat(path.join(ready, "tasks/blocker/inner.txt"))).rejects.toThrow();
    const status = await getImportStatus();
    expect(status.summary?.extractSkippedCount).toBe(1);
    expect(status.summary?.extractSkippedFiles).toEqual(["tasks/blocker/inner.txt"]);
    await cancelImport();
  });

  it("解压保留可执行位（技能 / 动作里的脚本不能变成不可执行）", async () => {
    const manifest = Buffer.from(JSON.stringify({ kind: "flowship-data", version: 1, exportedAt: "2026-12-08T00:00:00.000Z", scopes: ["capabilities"] }));
    const zip = buildStoredZip([
      { name: "flowship-data.json", data: manifest },
      { name: "skills/s1/run.sh", data: Buffer.from("#!/bin/sh\n"), unixMode: 0o100755 },
      { name: "skills/s1/readme.md", data: Buffer.from("hi"), unixMode: 0o100644 },
    ]);
    const zipPath = path.join(tmpRoot, "exec.zip");
    await fs.writeFile(zipPath, zip);
    await saveImportUpload(createReadStream(zipPath));
    await beginImportExtract();
    await waitReady();
    if (process.platform !== "win32") {
      const ready = path.join(transferDir, "ready");
      const runMode = (await fs.stat(path.join(ready, "skills/s1/run.sh"))).mode;
      const readmeMode = (await fs.stat(path.join(ready, "skills/s1/readme.md"))).mode;
      expect(runMode & 0o111).not.toBe(0);
      expect(readmeMode & 0o111).toBe(0);
    }
    await cancelImport();
  });

  it("没有待生效标记时启动不动数据", async () => {
    const before = await fs.readFile(path.join(dataDir, "tasks/t1/meta.json"), "utf8");
    const r = await applyPendingImportOnBoot();
    expect(r.applied).toBe(false);
    expect(await fs.readFile(path.join(dataDir, "tasks/t1/meta.json"), "utf8")).toBe(before);
  });
});
