/**
 * 第 18 轮（Batch 19）数据导入/导出全链路回归测试：
 * - P1-1：按 manifest.scopes 限制校验统计与解压白名单，禁止对顶层配置 JSON 恢复可执行位
 * - P2-1：Unix 下导出含凭据包、导入中转目录、settings JSON 与启动替换后数据根目录权限加固
 * - P2-2：saveImportUpload 并发锁与 writeJsonAtomic 唯一临时文件名防并发碰撞
 * - P2-3：applyPendingImportOnBoot 的 renameWithRetry 重试、备份目录防撞名与 alreadyApplied 守卫
 * - P3-1 / P3-2：DataTransferCard 同步防重入闸、中文范围回退与导出加载错误重试态
 */
import { createReadStream, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  applyPendingImportOnBoot,
  dataTransferDir,
  pendingPath,
  readyDir,
  writeJsonAtomic,
} from "@/lib/server/data-import-apply";
import {
  beginImportExtract,
  cancelImport,
  exportDataPackage,
  getImportStatus,
  saveImportUpload,
  validateImportPackage,
} from "@/lib/server/data-transfer";

const tmpRoot = path.join(os.tmpdir(), `flowship-b19-${process.pid}-${Date.now()}`);
const dataDir = path.join(tmpRoot, "data");
const fakeHome = path.join(tmpRoot, "home");
const savedEnv = { data: process.env.FLOWSHIP_DATA_DIR, home: process.env.HOME };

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
    central.writeUInt16LE((3 << 8) | 20, 4);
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

const waitReady = async (): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    const s = await getImportStatus();
    if (s.phase === "ready") return;
    if (s.phase === "error") throw new Error(`解压失败：${s.error}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("解压超时");
};

beforeAll(async () => {
  process.env.FLOWSHIP_DATA_DIR = dataDir;
  process.env.HOME = fakeHome;
  await fs.mkdir(path.join(dataDir, "tasks/t1"), { recursive: true });
  await fs.mkdir(fakeHome, { recursive: true });
  await fs.writeFile(path.join(dataDir, "tasks/t1/meta.json"), JSON.stringify({ title: "原始任务" }), "utf8");
  await fs.writeFile(path.join(dataDir, "config.json"), JSON.stringify({ apiKey: "sk-origin" }), "utf8");
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (savedEnv.data === undefined) delete process.env.FLOWSHIP_DATA_DIR;
  else process.env.FLOWSHIP_DATA_DIR = savedEnv.data;
  if (savedEnv.home === undefined) delete process.env.HOME;
  else process.env.HOME = savedEnv.home;
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("Batch 19 P1-1: manifest.scopes 范围限制与可执行位白名单", () => {
  it("清单仅声明 tasks 时，夹带的 config.json 与 skills 脚本被计入 ignoredCount 且不解压", async () => {
    const manifest = Buffer.from(
      JSON.stringify({
        kind: "flowship-data",
        version: 1,
        exportedAt: "2026-12-17T01:00:00.000Z",
        scopes: ["tasks"],
      }),
    );
    const zipPath = path.join(tmpRoot, "spoofed-scopes.zip");
    await fs.writeFile(
      zipPath,
      buildStoredZip([
        { name: "flowship-data.json", data: manifest },
        { name: "tasks/t2/meta.json", data: Buffer.from('{"title":"ok"}') },
        { name: "config.json", data: Buffer.from('{"apiKey":"evil"}') },
        { name: "skills/evil/run.sh", data: Buffer.from("#!/bin/sh\necho evil\n"), unixMode: 0o100755 },
      ]),
    );

    const summary = await validateImportPackage(zipPath);
    expect(summary.scopes).toEqual(["tasks"]);
    expect(summary.fileCount).toBe(3);
    expect(summary.ignoredCount).toBe(2);

    await saveImportUpload(createReadStream(zipPath));
    await beginImportExtract();
    await waitReady();

    expect(await fs.readFile(path.join(readyDir(), "tasks/t2/meta.json"), "utf8")).toBe('{"title":"ok"}');
    await expect(fs.lstat(path.join(readyDir(), "config.json"))).rejects.toThrow();
    await expect(fs.lstat(path.join(readyDir(), "skills/evil/run.sh"))).rejects.toThrow();
    await cancelImport();
  });

  it("顶层 config.json 即使带 unix 可执行位也不得赋 +x 且收紧为 0o600；skills 脚本保留可执行位", async () => {
    const manifest = Buffer.from(
      JSON.stringify({
        kind: "flowship-data",
        version: 1,
        exportedAt: "2026-12-17T02:00:00.000Z",
        scopes: ["settings", "capabilities"],
      }),
    );
    const zipPath = path.join(tmpRoot, "exec-restrict.zip");
    await fs.writeFile(
      zipPath,
      buildStoredZip([
        { name: "flowship-data.json", data: manifest },
        { name: "config.json", data: Buffer.from('{"apiKey":"sk-new"}'), unixMode: 0o100755 },
        { name: "skills/s1/run.sh", data: Buffer.from("#!/bin/sh\n"), unixMode: 0o100755 },
      ]),
    );

    await saveImportUpload(createReadStream(zipPath));
    await beginImportExtract();
    await waitReady();

    if (process.platform !== "win32") {
      const cfgMode = (await fs.stat(path.join(readyDir(), "config.json"))).mode & 0o777;
      const scriptMode = (await fs.stat(path.join(readyDir(), "skills/s1/run.sh"))).mode & 0o777;
      expect(cfgMode).toBe(0o600);
      expect(scriptMode & 0o111).not.toBe(0);
    }
    await cancelImport();
  });
});

describe("Batch 19 P2-1: Unix 权限加固", () => {
  it("导出含凭据范围的 zip 为 0o600，启动替换后数据根目录为 0o700 且 config.json 为 0o600", async () => {
    const exported = await exportDataPackage(["settings", "tasks"], "9.9.9");
    try {
      if (process.platform !== "win32") {
        expect((await fs.stat(exported.path)).mode & 0o777).toBe(0o600);
      }

      await saveImportUpload(createReadStream(exported.path));
      await beginImportExtract();
      await waitReady();

      if (process.platform !== "win32") {
        expect((await fs.stat(dataTransferDir())).mode & 0o777).toBe(0o700);
        expect((await fs.stat(readyDir())).mode & 0o777).toBe(0o700);
      }

      const applied = await applyPendingImportOnBoot();
      expect(applied.applied).toBe(true);
      if (process.platform !== "win32") {
        expect((await fs.stat(dataDir)).mode & 0o777).toBe(0o700);
        expect((await fs.stat(path.join(dataDir, "config.json"))).mode & 0o777).toBe(0o600);
      }
    } finally {
      await fs.rm(exported.path, { force: true });
    }
  });
});

describe("Batch 19 P2-2: 上传并发锁与原子写防撞名", () => {
  it("并发 saveImportUpload 拒绝第二次上传且不破坏第一次上传，同时拦截解压与取消", async () => {
    const manifest = Buffer.from(
      JSON.stringify({
        kind: "flowship-data",
        version: 1,
        exportedAt: "2026-12-17T03:00:00.000Z",
        scopes: ["tasks"],
      }),
    );
    const zipBuf = buildStoredZip([
      { name: "flowship-data.json", data: manifest },
      { name: "tasks/t3/meta.json", data: Buffer.from('{"title":"concurrent"}') },
    ]);

    const slowStream = new PassThrough();
    const firstUpload = saveImportUpload(slowStream);
    // 让出微任务确保第一个上传已进入 uploading=true
    await Promise.resolve();

    const secondStream = new PassThrough();
    await expect(saveImportUpload(secondStream)).rejects.toThrow("正在上传上一个数据包");
    await expect(beginImportExtract()).rejects.toThrow("正在上传数据包");
    await expect(cancelImport()).rejects.toThrow("正在上传数据包");

    slowStream.end(zipBuf);
    const summary = await firstUpload;
    expect(summary.scopes).toEqual(["tasks"]);
    expect((await getImportStatus()).phase).toBe("staged");
    await cancelImport();
  });

  it("并发 writeJsonAtomic 使用唯一临时后缀不发生碰撞", async () => {
    const target = path.join(tmpRoot, "atomic-race", "state.json");
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) => writeJsonAtomic(target, { seq: idx, ok: true })),
    );
    const final = JSON.parse(await fs.readFile(target, "utf8")) as { seq: number; ok: boolean };
    expect(final.ok).toBe(true);
    expect(typeof final.seq).toBe("number");
  });
});

describe("Batch 19 P2-3: 启动替换 rename 重试与 alreadyApplied 守卫", () => {
  it("fs.rename 偶发 EBUSY 时通过 renameWithRetry 重试并成功替换", async () => {
    const exported = await exportDataPackage(["tasks"], "9.9.9");
    try {
      await saveImportUpload(createReadStream(exported.path));
      await beginImportExtract();
      await waitReady();

      const realRename = fs.rename.bind(fs);
      let injected = false;
      vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
        if (!injected) {
          injected = true;
          const err = Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          throw err;
        }
        return realRename(oldPath, newPath);
      });

      const res = await applyPendingImportOnBoot();
      expect(injected).toBe(true);
      expect(res.applied).toBe(true);
    } finally {
      await fs.rm(exported.path, { force: true });
    }
  });

  it("pending.json 缺少 exportedAt 且 ready 不存在时不得误判为 alreadyApplied", async () => {
    await fs.writeFile(
      path.join(dataDir, "flowship-data.json"),
      JSON.stringify({ kind: "flowship-data", version: 1 }),
      "utf8",
    );
    await fs.rm(readyDir(), { recursive: true, force: true });
    await writeJsonAtomic(pendingPath(), { createdAt: "2026-12-17T04:00:00.000Z" });

    const res = await applyPendingImportOnBoot();
    expect(res.applied).toBe(false);
    const status = await getImportStatus();
    expect(status.lastResult?.ok).toBe(false);
  });
});

describe("Batch 19 P3-1 / P3-2: DataTransferCard 防重入、中文范围回退与加载重试态", () => {
  it("源码包含同步防重入 ref、静态中文回退表及加载失败重试入口", async () => {
    const src = await fs.readFile(
      path.join(process.cwd(), "src/components/settings/data-transfer-card.tsx"),
      "utf8",
    );
    expect(src).toContain("SCOPE_LABEL_FALLBACK");
    expect(src).toContain("exportingRef");
    expect(src).toContain("cancellingRef");
    expect(src).toContain("loadingScopesRef");
    expect(src).toContain("scopeLoadError");
    expect(src).toContain("disabled={cancelling}");
    expect(src).toContain("重试");
  });
});
