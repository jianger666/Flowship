/**
 * 内置浏览器默认值迁移（src/lib/server/migrate-browser-defaults.ts）里「翻开关那一步失败」的分支。
 *
 * 次序仍是「先写标记、再翻」（标记写不进去就整个不做，免得每次启动重翻用户的选择）；
 * 但翻失败之后不再「标记已在、永不补翻」（审代码 r31 P2-1：Windows 杀软占着 config.json 句柄时，
 * rename 重试只有约 3 秒，迁移又恰好跑在「更新后第一次启动」——瞬时失败会让这台机器永久停在 false）：
 * 失败后重读 config.json 确认到底翻没翻——
 *   · 确认没翻成 → 撤回标记，下次启动再试；
 *   · 其实翻成了（失败发生在落盘之后）→ 当成功；
 *   · 一部分被别处改过 → 保守：留标记、不再补翻。
 *
 * 这一支用真实文件系统造不出来（写盘前 ensurePrivateDir 会把数据目录 chmod 回 0700，「数据目录只读」不成立），
 * 所以单独一个文件 mock 掉 patchSettingsFile（以及按需覆盖 readSettingsFile）。
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { patchMock, readOverride } = vi.hoisted(() => ({
  patchMock: vi.fn(),
  readOverride: { fn: null as null | (() => Promise<unknown>) },
}));
vi.mock("@/lib/server/settings-fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/settings-fs")>();
  return {
    ...actual,
    patchSettingsFile: patchMock,
    // 默认走真实读盘；个别用例要造「读出来的 reason 带绝对路径」就覆盖它
    readSettingsFile: (...args: Parameters<typeof actual.readSettingsFile>) =>
      readOverride.fn ? readOverride.fn() : actual.readSettingsFile(...args),
  };
});

import {
  BROWSER_DEFAULTS_ON_MIGRATION_ID,
  migrateBrowserDefaultsOn,
} from "@/lib/server/migrate-browser-defaults";
import { settingsFilePath } from "@/lib/server/settings-fs";

const FAKE_SECRET = "sk-FAKE-MIGRATE-PATCH-FAILURE-0001";

let root: string;
let savedDataDir: string | undefined;

const markerFile = (): string => path.join(root, "migrations", BROWSER_DEFAULTS_ON_MIGRATION_ID);
const exists = (target: string): Promise<boolean> =>
  fs.lstat(target).then(
    () => true,
    () => false,
  );
const writeConfig = (over: Record<string, unknown>): Promise<void> =>
  fs.writeFile(
    settingsFilePath(),
    JSON.stringify({ apiKey: FAKE_SECRET, repos: [], ...over }),
    { encoding: "utf-8", mode: 0o600 },
  );
const readMarker = async (): Promise<Record<string, unknown>> =>
  JSON.parse(await fs.readFile(markerFile(), "utf-8")) as Record<string, unknown>;
const warned = (): string =>
  vi.mocked(console.warn).mock.calls.flat().map(String).join("\n");

beforeEach(async () => {
  savedDataDir = process.env.FLOWSHIP_DATA_DIR;
  root = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-browser-defaults-pf-"));
  process.env.FLOWSHIP_DATA_DIR = root;
  patchMock.mockReset();
  readOverride.fn = null;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeConfig({ browserEvaluateEnabled: false });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
  else process.env.FLOWSHIP_DATA_DIR = savedDataDir;
  await fs.rm(root, { recursive: true, force: true });
});

describe("翻开关那步失败、config.json 确认没动：撤回标记、不抛，下次启动重试", () => {
  it("写盘抛错（带 errno 的）：skipped，原因只含错误码、不含 message；标记已撤回；下次启动重试并翻成功", async () => {
    patchMock.mockRejectedValueOnce(
      Object.assign(new Error(`写入失败 ${FAKE_SECRET}`), { code: "EACCES" }),
    );

    const first = await migrateBrowserDefaultsOn();
    expect(first.status).toBe("skipped");
    if (first.status === "skipped") {
      expect(first.reason).toContain("EACCES");
      expect(first.reason).toContain("下次启动重试");
      expect(first.reason).not.toContain(FAKE_SECRET);
    }
    expect(await exists(markerFile())).toBe(false);
    expect(warned()).not.toContain(FAKE_SECRET);
    // config.json 一个字节没动（失败那次什么都没落盘）
    expect(JSON.parse(await fs.readFile(settingsFilePath(), "utf-8"))).toMatchObject({
      browserEvaluateEnabled: false,
    });

    // 下次启动：标记不在 → 重试；这次 patch 成功
    patchMock.mockResolvedValueOnce({ status: "ok", settings: {}, previous: {} });
    expect(await migrateBrowserDefaultsOn()).toEqual({
      status: "migrated",
      flipped: ["browserEvaluateEnabled"],
    });
    expect(patchMock).toHaveBeenCalledTimes(2);
    expect(await exists(markerFile())).toBe(true);
    // 重试成功之后才真的「只做一次」
    expect(await migrateBrowserDefaultsOn()).toEqual({ status: "already-done" });
    expect(patchMock).toHaveBeenCalledTimes(2);
  });

  it("patchSettingsFile 回 unreadable（翻之前 config.json 刚好被改坏）：skipped，标记已撤回，下次重试", async () => {
    patchMock.mockResolvedValueOnce({ status: "unreadable", reason: "json_parse" });

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    expect(await exists(markerFile())).toBe(false);

    patchMock.mockResolvedValueOnce({ status: "ok", settings: {}, previous: {} });
    expect((await migrateBrowserDefaultsOn()).status).toBe("migrated");
    expect(patchMock).toHaveBeenCalledTimes(2);
  });

  it("patchSettingsFile 回 missing（翻之前 config.json 刚好被删）：skipped，标记已撤回", async () => {
    patchMock.mockImplementationOnce(async () => {
      await fs.rm(settingsFilePath(), { force: true });
      return { status: "missing" };
    });

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") expect(result.reason).toContain("不见了");
    expect(await exists(markerFile())).toBe(false);
    // 下次启动：config 还是没有 → 全新安装路径，只写标记
    expect((await migrateBrowserDefaultsOn()).status).toBe("fresh-install");
    expect(await exists(markerFile())).toBe(true);
  });

  it("撤回标记本身也失败：skipped、说明原因；标记留着（只有 willFlip）——下次启动按「崩溃窗口」同一条路核对：开关仍全是 false 就补翻（r37；以前是永久不补）", async () => {
    patchMock.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "EBUSY" }));
    const realRm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === markerFile()) {
        throw Object.assign(new Error(`rm ${String(target)}`), { code: "EPERM" });
      }
      return realRm(target, opts);
    });

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.reason).toContain("撤回标记也失败");
      expect(result.reason).toContain("EPERM");
      expect(result.reason).not.toContain(root); // 只报错误码，不带路径
      // 文案要和行为一致（第 38 轮评审 P3-4：此前写「不再补翻」，而下一次启动其实会补翻——下面断言的就是那次补翻）
      expect(result.reason).toContain("补翻");
      expect(result.reason).not.toContain("不再补翻");
    }
    expect(await exists(markerFile())).toBe(true);
    expect((await readMarker()).flipped).toBeUndefined();
    vi.mocked(fs.rm).mockRestore(); // 磁盘恢复了

    // 下次启动：标记在、只有 willFlip、盘上这几项仍全是 false（= 上次没翻成）→ 补翻；翻成后标记记下 flipped
    patchMock.mockResolvedValueOnce({ status: "ok", settings: {}, previous: {} });
    const retry = await migrateBrowserDefaultsOn();
    expect(retry.status).toBe("migrated");
    expect((await readMarker()).flipped).toBeDefined();
    // 再下一次：已经是 flipped，不再动
    expect((await migrateBrowserDefaultsOn()).status).toBe("already-done");
  });
});

describe("同一进程里并发调用共用一次执行（单飞；第 38 轮评审 P3-4）", () => {
  it("两次同时调用：只翻一次（patch 只调一次）、拿到同一个结果；跑完之后再调是 already-done", async () => {
    patchMock.mockResolvedValue({ status: "ok", settings: {}, previous: {} });
    const [a, b] = await Promise.all([migrateBrowserDefaultsOn(), migrateBrowserDefaultsOn()]);
    expect(a).toEqual({ status: "migrated", flipped: ["browserEvaluateEnabled"] });
    expect(b).toEqual(a);
    expect(patchMock).toHaveBeenCalledTimes(1);
    expect((await migrateBrowserDefaultsOn()).status).toBe("already-done");
    expect(patchMock).toHaveBeenCalledTimes(1);
  });

  it("失败的那次跑完也要放掉在飞标记：紧接着再调能重新执行（撤回标记后重试翻成功）", async () => {
    patchMock.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "EBUSY" }));
    expect((await migrateBrowserDefaultsOn()).status).toBe("skipped");
    patchMock.mockResolvedValueOnce({ status: "ok", settings: {}, previous: {} });
    expect((await migrateBrowserDefaultsOn()).status).toBe("migrated");
    expect(patchMock).toHaveBeenCalledTimes(2);
  });

  it("意外抛错（执行体本身 reject，不是折成 skipped）的那次跑完也要放掉在飞标记：并发的两路都拿到拒绝、共用一次执行；紧接着再调能重新执行（第 39 轮评审 P3-4）", async () => {
    // 执行体声称不抛，但读盘那步没有 try/catch——这里让它抛，造出 rejected 的在飞 Promise
    let reads = 0;
    readOverride.fn = async () => {
      reads += 1;
      throw new Error("boom: unexpected");
    };
    const [a, b] = await Promise.allSettled([migrateBrowserDefaultsOn(), migrateBrowserDefaultsOn()]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected");
    expect(reads, "并发的两路共用一次执行（只读了一次盘）").toBe(1);

    // 放掉了：恢复之后再调，不是拿到同一个 rejected 的缓存，而是重新执行并翻成功
    readOverride.fn = null;
    patchMock.mockResolvedValueOnce({ status: "ok", settings: {}, previous: {} });
    expect(await migrateBrowserDefaultsOn()).toEqual({
      status: "migrated",
      flipped: ["browserEvaluateEnabled"],
    });
    expect(patchMock).toHaveBeenCalledTimes(1);
  });
});

describe("翻开关那步失败、但重读发现 config.json 已经变了", () => {
  it("失败发生在落盘之后（比如通知订阅者抛错）：重读确认已翻成 → 当成功，标记保留并记下 flipped", async () => {
    patchMock.mockImplementationOnce(async () => {
      await writeConfig({ browserEvaluateEnabled: true });
      throw Object.assign(new Error("notify subscribers failed"), { code: "ECANCELED" });
    });

    const result = await migrateBrowserDefaultsOn();
    expect(result).toEqual({ status: "migrated", flipped: ["browserEvaluateEnabled"] });
    expect(await exists(markerFile())).toBe(true);
    expect(await readMarker()).toMatchObject({
      id: BROWSER_DEFAULTS_ON_MIGRATION_ID,
      flipped: ["browserEvaluateEnabled"],
    });
    // 这一笔 flipped 是「重读盘上当前值」推断出来的（分不清是 patch 落了盘、还是别处同时把它们打开了），
    // 与崩溃窗口那条补记同口径、必须带 inferred（第 39 轮评审 P3-4：此前这条没带）
    expect((await readMarker()).inferred).toBe(true);
    expect((await migrateBrowserDefaultsOn()).status).toBe("already-done");
  });

  it("要翻的几项里只有一部分变了（别处同时改过）：保守——标记保留、不再补翻", async () => {
    await writeConfig({ browserEvaluateEnabled: false, browserStorageAccess: false });
    patchMock.mockImplementationOnce(async () => {
      await writeConfig({ browserEvaluateEnabled: true, browserStorageAccess: false });
      throw Object.assign(new Error("boom"), { code: "EIO" });
    });

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") expect(result.reason).toContain("标记保留");
    expect(await exists(markerFile())).toBe(true);
    expect((await migrateBrowserDefaultsOn()).status).toBe("already-done");
    expect(patchMock).toHaveBeenCalledTimes(1);
  });
});

describe("标记里的记录 + 日志不带路径", () => {
  it("翻成功后标记里有 flipped（实际翻了哪几项）；没有要翻的时只有空的 willFlip", async () => {
    await writeConfig({ browserEvaluateEnabled: false, browserRecordInputValues: false });
    patchMock.mockResolvedValue({ status: "ok", settings: {}, previous: {} });
    const result = await migrateBrowserDefaultsOn();
    expect(result).toEqual({
      status: "migrated",
      flipped: ["browserEvaluateEnabled", "browserRecordInputValues"],
    });
    const marker = await readMarker();
    expect(marker).toMatchObject({
      id: BROWSER_DEFAULTS_ON_MIGRATION_ID,
      flipped: ["browserEvaluateEnabled", "browserRecordInputValues"],
    });
    expect(typeof marker.at).toBe("string");
    // 对照：patch 确实返回成功之后写的那一笔 flipped 是精确的，不带 inferred（只有推断出来的才带）
    expect(marker.inferred, "patch 成功后写的 flipped 是确切的，不带 inferred").toBeUndefined();

    await fs.rm(markerFile(), { force: true });
    await writeConfig({});
    expect((await migrateBrowserDefaultsOn()).status).toBe("nothing-to-flip");
    expect(await readMarker()).toMatchObject({ willFlip: [] });
  });

  it("读 config.json 失败：日志与 reason 只留错误类别、不带 settings-fs 给的 message（里面有用户目录的绝对路径）", async () => {
    const leaked = "/Users/alice-secret-home/Library/Application Support/Flowship/config.json";
    readOverride.fn = async () => ({
      status: "error",
      reason: `EACCES: permission denied, open '${leaked}'`,
    });

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.reason).toContain("EACCES");
      expect(result.reason).not.toContain("alice-secret-home");
      expect(result.reason).not.toContain("permission denied");
    }
    expect(warned()).not.toContain("alice-secret-home");
    // 读不了 → 不写标记、下次再试
    expect(await exists(markerFile())).toBe(false);
  });

  it("读失败的 reason 不是已知形状（只有 message）：一律写「读取失败」，不把 message 当类别漏出去", async () => {
    readOverride.fn = async () => ({
      status: "error",
      reason: "weird failure at /Users/bob-private/x/config.json",
    });
    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.reason).toContain("读取失败");
      expect(result.reason).not.toContain("bob-private");
    }
  });

  it("翻之前读盘 / 写标记都正常时，patch 里只有显式 false 的那些键、值都是 true", async () => {
    patchMock.mockResolvedValue({ status: "ok", settings: {}, previous: {} });

    const result = await migrateBrowserDefaultsOn();
    expect(result).toEqual({ status: "migrated", flipped: ["browserEvaluateEnabled"] });
    expect(patchMock).toHaveBeenCalledWith({ patch: { browserEvaluateEnabled: true } });
  });
});
