/**
 * 2026-11-27：内置浏览器 5 个开关出厂改全开之后的「一次性迁移」。
 *
 * 为什么要迁移：旧版设置页在 config.json 不存在时会把整套默认值（当时这 5 项是 false）整包写进盘，
 * 老用户盘上几乎都是「显式 false」，只改默认值对他们不生效。迁移把这几项翻成 true——只翻一次，
 * 靠数据目录里的标记文件（不是 config.json 里的键）保证之后用户自己关掉的 false 不会再被翻回来。
 *
 * 全部走真实文件系统（临时数据目录）；凭据全是假值，断言只看键 / 状态、不打印文件内容。
 */
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "@/lib/local-store";
import { parseBrowserSettings } from "@/lib/server/browser/settings";
import {
  BROWSER_DEFAULTS_ON_FLAGS,
  BROWSER_DEFAULTS_ON_MIGRATION_ID,
  migrateBrowserDefaultsOn,
} from "@/lib/server/migrate-browser-defaults";
import { patchSettingsFile, readSettingsFile, settingsFilePath } from "@/lib/server/settings-fs";

const FAKE_SECRET = "sk-FAKE-MIGRATE-BROWSER-DEFAULTS-0001";

let root: string;
let savedDataDir: string | undefined;

const markerFile = (): string => path.join(root, "migrations", BROWSER_DEFAULTS_ON_MIGRATION_ID);
const exists = (target: string): Promise<boolean> =>
  fs.lstat(target).then(
    () => true,
    () => false,
  );
const writeConfig = async (cfg: Record<string, unknown>): Promise<void> => {
  await fs.writeFile(settingsFilePath(), JSON.stringify(cfg, null, 2), { encoding: "utf-8", mode: 0o600 });
};
const readConfig = async (): Promise<Record<string, unknown>> => {
  const r = await readSettingsFile();
  if (r.status !== "ok") throw new Error(`config.json 读不出来：${r.status}`);
  return r.settings;
};

/** 老用户盘上的样子：旧版设置页首次初始化整包写下的默认值（5 项 false）+ 用户的凭据 */
const oldInstallConfig = (): Record<string, unknown> => ({
  apiKey: FAKE_SECRET,
  repos: [],
  browserEvaluateEnabled: false,
  browserRecordInputValues: false,
  browserStorageAccess: false,
  browserPagePermissions: false,
  browserAdvancedTools: false,
});

beforeEach(async () => {
  savedDataDir = process.env.FLOWSHIP_DATA_DIR;
  root = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-browser-defaults-"));
  process.env.FLOWSHIP_DATA_DIR = root;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
  else process.env.FLOWSHIP_DATA_DIR = savedDataDir;
  await fs.rm(root, { recursive: true, force: true });
});

describe("迁移清单：只含出厂改默认开的 5 项", () => {
  it("正好是 5 项，且都对得上客户端默认值（true）", () => {
    expect([...BROWSER_DEFAULTS_ON_FLAGS]).toEqual([
      "browserEvaluateEnabled",
      "browserRecordInputValues",
      "browserStorageAccess",
      "browserPagePermissions",
      "browserAdvancedTools",
    ]);
    for (const key of BROWSER_DEFAULTS_ON_FLAGS) {
      expect(DEFAULT_SETTINGS[key], key).toBe(true);
    }
  });

  it("不含本来就默认开的两项、电脑操作两项、标签页上限（它们的显式值不归这次迁移管）", () => {
    const flags = BROWSER_DEFAULTS_ON_FLAGS as readonly string[];
    for (const key of [
      "browserTrustLoopbackCerts",
      "browserNetworkBodyRead",
      "browserMaxTabs",
      "computerUse",
      "computerUseLockedAccess",
    ]) {
      expect(flags, key).not.toContain(key);
    }
  });
});

describe("老用户：盘上显式 false → 翻成 true", () => {
  it("5 项 false 全翻 true；别的有效字段原样保留，已退役的旧电脑操作键随 PATCH 归一清理；上一版留在 .bak", async () => {
    await writeConfig({
      ...oldInstallConfig(),
      browserTrustLoopbackCerts: false,
      browserNetworkBodyRead: false,
      browserMaxTabs: 7,
      computerUse: false,
      computerUseLockedAccess: false,
    });

    const result = await migrateBrowserDefaultsOn();
    expect(result).toEqual({ status: "migrated", flipped: [...BROWSER_DEFAULTS_ON_FLAGS] });

    const after = await readConfig();
    for (const key of BROWSER_DEFAULTS_ON_FLAGS) expect(after[key], key).toBe(true);
    // 不归这次迁移管的有效键原样保留；已退役的 computerUse / computerUseLockedAccess 随归一被清理
    expect(after.browserTrustLoopbackCerts).toBe(false);
    expect(after.browserNetworkBodyRead).toBe(false);
    expect(after.browserMaxTabs).toBe(7);
    expect(Object.prototype.hasOwnProperty.call(after, "computerUse")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(after, "computerUseLockedAccess")).toBe(false);
    // 凭据完整保留（没被掩码、没被清掉）
    expect(after.apiKey).toBe(FAKE_SECRET);

    // 迁移前的取值留在 .bak 里，能找回
    const bak = JSON.parse(await fs.readFile(`${settingsFilePath()}.bak`, "utf-8")) as Record<string, unknown>;
    for (const key of BROWSER_DEFAULTS_ON_FLAGS) expect(bak[key], key).toBe(false);

    expect(await exists(markerFile())).toBe(true);
  });

  it("迁移后 server 侧解析出来 5 项全开（电脑操作仍关）", async () => {
    await writeConfig(oldInstallConfig());
    await migrateBrowserDefaultsOn();
    const parsed = parseBrowserSettings(await readConfig());
    expect(parsed.evaluateEnabled).toBe(true);
    expect(parsed.recordInputValues).toBe(true);
    expect(parsed.storageAccess).toBe(true);
    expect(parsed.pagePermissions).toBe(true);
    expect(parsed.advancedTools).toBe(true);
  });

  it("只翻显式 false 的：已经是 true / 压根没写的键不碰（不会往盘上多写键）", async () => {
    await writeConfig({
      apiKey: FAKE_SECRET,
      repos: [],
      browserStorageAccess: false,
      browserAdvancedTools: true,
    });

    expect(await migrateBrowserDefaultsOn()).toEqual({
      status: "migrated",
      flipped: ["browserStorageAccess"],
    });
    const after = await readConfig();
    expect(after.browserStorageAccess).toBe(true);
    expect(after.browserAdvancedTools).toBe(true);
    for (const key of ["browserEvaluateEnabled", "browserRecordInputValues", "browserPagePermissions"]) {
      expect(Object.prototype.hasOwnProperty.call(after, key), key).toBe(false);
    }
  });

  it("日志只点名键，不带 config.json 里的内容（凭据）", async () => {
    await writeConfig(oldInstallConfig());
    await migrateBrowserDefaultsOn();
    const logged = [
      ...vi.mocked(console.log).mock.calls,
      ...vi.mocked(console.warn).mock.calls,
    ]
      .flat()
      .map(String)
      .join("\n");
    expect(logged).toContain("browserEvaluateEnabled");
    expect(logged).not.toContain(FAKE_SECRET);
  });
});

describe("只做一次：之后用户自己关掉的 false 一律尊重", () => {
  it("迁移后用户把某项关掉，再次启动（再跑一遍迁移）不会被翻回来", async () => {
    await writeConfig(oldInstallConfig());
    expect((await migrateBrowserDefaultsOn()).status).toBe("migrated");

    // 用户在设置页关掉「允许 AI 读写登录态」（设置页走的就是 PATCH）
    expect((await patchSettingsFile({ patch: { browserStorageAccess: false } })).status).toBe("ok");

    expect(await migrateBrowserDefaultsOn()).toEqual({ status: "already-done" });
    const after = await readConfig();
    expect(after.browserStorageAccess).toBe(false);
    expect(after.browserEvaluateEnabled).toBe(true);
  });

  it("标记文件放在数据目录的 migrations/ 下，不是 config.json 里的键（整对象 PUT 洗不掉它）", async () => {
    await writeConfig(oldInstallConfig());
    await migrateBrowserDefaultsOn();
    expect(await exists(markerFile())).toBe(true);
    const after = await readConfig();
    expect(Object.keys(after).filter((k) => /migrat/i.test(k))).toEqual([]);
  });
});

describe("没有要翻的 / 全新安装", () => {
  it("5 项都不是显式 false：config.json 一个字节都不动（也不产生 .bak），只写标记", async () => {
    await writeConfig({ apiKey: FAKE_SECRET, repos: [], browserEvaluateEnabled: true, browserMaxTabs: 9 });
    const before = await fs.readFile(settingsFilePath(), "utf-8");

    expect(await migrateBrowserDefaultsOn()).toEqual({ status: "nothing-to-flip" });

    expect(await fs.readFile(settingsFilePath(), "utf-8")).toBe(before);
    expect(await exists(`${settingsFilePath()}.bak`)).toBe(false);
    expect(await exists(markerFile())).toBe(true);
  });

  it("全新安装（没有 config.json）：不创建 config.json，只写标记；之后设置页写下的 false 不会被翻", async () => {
    expect(await migrateBrowserDefaultsOn()).toEqual({ status: "fresh-install" });
    expect(await exists(settingsFilePath())).toBe(false);
    expect(await exists(markerFile())).toBe(true);

    // 用户装好之后在设置页自己关了一项
    await writeConfig({ ...oldInstallConfig(), browserEvaluateEnabled: false });
    expect(await migrateBrowserDefaultsOn()).toEqual({ status: "already-done" });
    expect((await readConfig()).browserEvaluateEnabled).toBe(false);
  });
});

describe("脏值（手改成字符串 / 数字 / null）：口径是「只认显式 boolean false 才关」——迁移不碰它们、读取按开（r31 P3，已披露的取舍）", () => {
  // 旧口径是「=== true 才开」，所以手改成 "false" / 0 / null 的值当年等于「关」；新口径「只有显式 false 才关」下它们静默变成「开」。
  // 这是用户拍板的「只认显式 false」的直接后果，不是疏漏——这里把现状钉成一个有名字的用例：以后想改成「脏值按关」，改这个测试并说理由。
  it.each([
    ["字符串 \"false\"", "false"],
    ["字符串 \"off\"", "off"],
    ["数字 0", 0],
    ["null", null],
    ["空串", ""],
  ] as const)("%s：迁移不翻（nothing-to-flip）、config.json 一字节不动；server 侧读出来是开", async (_label, dirty) => {
    await writeConfig({ apiKey: FAKE_SECRET, repos: [], browserStorageAccess: dirty, browserPagePermissions: dirty });
    const before = await fs.readFile(settingsFilePath(), "utf-8");

    expect(await migrateBrowserDefaultsOn()).toEqual({ status: "nothing-to-flip" });

    expect(await fs.readFile(settingsFilePath(), "utf-8")).toBe(before);
    expect(await exists(`${settingsFilePath()}.bak`)).toBe(false);
    const parsed = parseBrowserSettings(await readConfig());
    expect(parsed.storageAccess).toBe(true);
    expect(parsed.pagePermissions).toBe(true);
  });

  it("显式 boolean false 与脏值混着：只翻显式 false 的那几项，脏值原样留在盘上", async () => {
    await writeConfig({ apiKey: FAKE_SECRET, repos: [], browserStorageAccess: false, browserPagePermissions: "false", browserAdvancedTools: 0 });
    expect(await migrateBrowserDefaultsOn()).toEqual({ status: "migrated", flipped: ["browserStorageAccess"] });
    const after = await readConfig();
    expect(after.browserStorageAccess).toBe(true);
    expect(after.browserPagePermissions).toBe("false");
    expect(after.browserAdvancedTools).toBe(0);
  });
});

describe("迁移是一次完整的 PATCH 归一（r31 P3，已披露）：顺带落盘与浏览器无关的归一，和用户任意一次保存一样", () => {
  it("退役键（含旧电脑操作键）被抹掉、repos 里的非对象项被丢掉、旧字符串 defaultModel 补成 { id: \"\" }；apiKey、合法的 repos 项、别的开关原样", async () => {
    await writeConfig({
      ...oldInstallConfig(),
      username: "legacy-user", // 退役键
      defaultModel: "composer-old-string", // V0.5 之前的纯字符串形态
      repos: [{ path: "/work/a", name: "a" }, "junk-entry", 42],
      computerUse: true, // 已退役的旧电脑操作键
      browserMaxTabs: 9,
    });

    expect((await migrateBrowserDefaultsOn()).status).toBe("migrated");

    const after = await readConfig();
    expect(Object.prototype.hasOwnProperty.call(after, "username")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(after, "computerUse")).toBe(false);
    expect(after.defaultModel).toEqual({ id: "" });
    expect(after.repos).toEqual([{ path: "/work/a", name: "a" }]);
    // 业务字段不变
    expect(after.apiKey).toBe(FAKE_SECRET);
    expect(after.browserMaxTabs).toBe(9);
    // 归一前的整份内容留在 .bak（直到下一次保存把它滚掉）
    const bak = JSON.parse(await fs.readFile(`${settingsFilePath()}.bak`, "utf-8")) as Record<string, unknown>;
    expect(bak.username).toBe("legacy-user");
    expect(bak.computerUse).toBe(true);
    expect(bak.repos).toEqual([{ path: "/work/a", name: "a" }, "junk-entry", 42]);
  });
});

describe("读不了 / 写不了：宁可不迁移，也不重翻用户的选择", () => {
  it("config.json 损坏：本次跳过、不写标记、不抛；修好之后下次启动正常迁移", async () => {
    await fs.writeFile(settingsFilePath(), "{ 这不是 JSON", "utf-8");

    const first = await migrateBrowserDefaultsOn();
    expect(first.status).toBe("skipped");
    expect(await exists(markerFile())).toBe(false);

    await writeConfig(oldInstallConfig());
    expect((await migrateBrowserDefaultsOn()).status).toBe("migrated");
    expect((await readConfig()).browserEvaluateEnabled).toBe(true);
  });

  it("标记写不进去（migrations 被同名文件占了）：整个不做——5 项仍是 false，不会每次启动都翻", async () => {
    await writeConfig(oldInstallConfig());
    await fs.writeFile(path.join(root, "migrations"), "我是个文件", "utf-8");

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    const after = await readConfig();
    for (const key of BROWSER_DEFAULTS_ON_FLAGS) expect(after[key], key).toBe(false);
    // 再来一遍结论不变
    expect((await migrateBrowserDefaultsOn()).status).toBe("skipped");
  });

  it("标记文件读不了（不是「不存在」：权限 / IO 错误）：本次整个跳过，不写标记、不动 config.json，原因里只有错误码、不带数据目录路径（r31 P2-6）", async () => {
    await writeConfig(oldInstallConfig());
    const realStat = fs.stat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const statSpy = vi.spyOn(fs, "stat").mockImplementation(((p: unknown, ...rest: unknown[]) =>
      String(p) === markerFile()
        ? Promise.reject(Object.assign(new Error(`EACCES: permission denied, stat '${markerFile()}'`), { code: "EACCES" }))
        : realStat(p, ...rest)) as typeof fs.stat);
    const before = await fs.readFile(settingsFilePath(), "utf-8");

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("skipped");
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("标记文件读不了");
    expect(reason).toContain("EACCES");
    expect(reason, "原因里不能带数据目录路径").not.toContain(root);
    expect(await fs.readFile(settingsFilePath(), "utf-8")).toBe(before); // 没动盘
    statSpy.mockRestore(); // 去掉 stat 的桩再看：标记没有被写出来
    expect(await exists(markerFile())).toBe(false);
    const warned = vi.mocked(console.warn).mock.calls.flat().map(String).join("\n");
    expect(warned).not.toContain(root);
  });

  // 「翻开关那步失败」这一支（确认没翻成就撤回标记、下次启动重试；其余情形保守不补翻）要 mock 掉 patchSettingsFile 才测得准：
  // 见 tests/migrate-browser-defaults-patch-failure.test.ts（写盘前 ensurePrivateDir 会把数据目录 chmod 回 0700，
  // 用「数据目录只读」造不出这个失败）
});

describe("崩溃窗口（r37）：写完 willFlip 标记、还没翻开关时进程被杀——下次启动补翻，而不是永久停在 false", () => {
  /** 造「被杀在写标记之后、翻开关之前」的现场：标记里只有 willFlip */
  const killedAfterMarker = async (willFlip: string[], at = "2026-11-30T10:00:00.000Z"): Promise<void> => {
    await fs.mkdir(path.dirname(markerFile()), { recursive: true });
    await fs.writeFile(markerFile(), `${JSON.stringify({ id: BROWSER_DEFAULTS_ON_MIGRATION_ID, at, willFlip })}\n`, "utf-8");
  };
  const readMarker = async (): Promise<Record<string, unknown>> => JSON.parse(await fs.readFile(markerFile(), "utf-8"));

  it("标记只有 willFlip（非空）、这几项仍全是显式 false → 补翻；标记改写成 flipped，保留原来的 at", async () => {
    await writeConfig(oldInstallConfig());
    await killedAfterMarker([...BROWSER_DEFAULTS_ON_FLAGS]);

    const result = await migrateBrowserDefaultsOn();
    expect(result).toEqual({ status: "migrated", flipped: [...BROWSER_DEFAULTS_ON_FLAGS] });
    const after = await readConfig();
    for (const key of BROWSER_DEFAULTS_ON_FLAGS) expect(after[key], key).toBe(true);
    const marker = await readMarker();
    expect(marker.flipped).toEqual([...BROWSER_DEFAULTS_ON_FLAGS]);
    expect(marker.inferred, "补翻成功的 flipped 是确切的，不带 inferred").toBeUndefined();
    expect(marker.at).toBe("2026-11-30T10:00:00.000Z");
    // 补翻只做一次：之后用户自己关掉，再启动不会翻回来
    await patchSettingsFile({ patch: { browserEvaluateEnabled: false } });
    expect((await migrateBrowserDefaultsOn()).status).toBe("already-done");
    expect((await readConfig()).browserEvaluateEnabled).toBe(false);
  });

  it("补翻只翻 willFlip 里点名的键（标记只点了两项，另外三项的 false 不碰）", async () => {
    await writeConfig(oldInstallConfig());
    await killedAfterMarker(["browserEvaluateEnabled", "browserAdvancedTools"]);

    const result = await migrateBrowserDefaultsOn();
    expect(result).toEqual({ status: "migrated", flipped: ["browserEvaluateEnabled", "browserAdvancedTools"] });
    const after = await readConfig();
    expect(after.browserEvaluateEnabled).toBe(true);
    expect(after.browserAdvancedTools).toBe(true);
    expect(after.browserRecordInputValues).toBe(false);
    expect(after.browserStorageAccess).toBe(false);
    expect(after.browserPagePermissions).toBe(false);
  });

  it("标记被改过：willFlip 里夹带清单之外的键（apiKey / 电脑操作）不会被翻，清单之内的才翻", async () => {
    await writeConfig({ ...oldInstallConfig(), computerUseEnabled: false });
    await killedAfterMarker(["computerUseEnabled", "browserEvaluateEnabled"]);

    await migrateBrowserDefaultsOn();
    const after = await readConfig();
    expect(after.computerUseEnabled).toBe(false);
    expect(after.browserEvaluateEnabled).toBe(true);
  });

  it("其实已经翻成了（只是最后改写 flipped 那步没记上）：不重翻、只补记 flipped；用户之后改过的值原样", async () => {
    // willFlip 5 项，盘上 4 项 true、1 项被用户后来关了
    await writeConfig({
      ...oldInstallConfig(),
      browserEvaluateEnabled: true,
      browserRecordInputValues: true,
      browserStorageAccess: true,
      browserPagePermissions: true,
      browserAdvancedTools: false,
    });
    await killedAfterMarker([...BROWSER_DEFAULTS_ON_FLAGS]);

    const result = await migrateBrowserDefaultsOn();
    expect(result.status).toBe("already-done");
    expect((await readConfig()).browserAdvancedTools, "用户关掉的不能翻回来").toBe(false);
    const marker = await readMarker();
    expect(marker.flipped).toEqual(["browserEvaluateEnabled", "browserRecordInputValues", "browserStorageAccess", "browserPagePermissions"]);
    // 这一笔是按盘上当前值推断的（分不清迁移翻的 / 用户自己开的 / 翻了又关掉的）：必须自己说明，别被当成精确审计（第 38 轮评审 P3-4）
    expect(marker.inferred).toBe(true);
  });

  it("willFlip 为空（全新安装 / 没有要翻的）是终态标记：不重试、config.json 不动", async () => {
    await writeConfig({ apiKey: FAKE_SECRET, browserEvaluateEnabled: false });
    await killedAfterMarker([]);
    const before = await fs.readFile(settingsFilePath(), "utf-8");

    expect((await migrateBrowserDefaultsOn()).status).toBe("already-done");
    expect(await fs.readFile(settingsFilePath(), "utf-8")).toBe(before);
  });

  it("标记已经是 flipped：照旧不动（用户之后关掉的 false 尊重）", async () => {
    await writeConfig(oldInstallConfig());
    await fs.mkdir(path.dirname(markerFile()), { recursive: true });
    await fs.writeFile(markerFile(), `${JSON.stringify({ id: BROWSER_DEFAULTS_ON_MIGRATION_ID, at: "x", willFlip: [...BROWSER_DEFAULTS_ON_FLAGS], flipped: [...BROWSER_DEFAULTS_ON_FLAGS] })}\n`, "utf-8");
    const before = await fs.readFile(settingsFilePath(), "utf-8");

    expect((await migrateBrowserDefaultsOn()).status).toBe("already-done");
    expect(await fs.readFile(settingsFilePath(), "utf-8")).toBe(before);
  });

  it("标记读不懂（手改坏了 / 老格式）：按「做过了」处理，不动 config.json", async () => {
    await writeConfig(oldInstallConfig());
    await fs.mkdir(path.dirname(markerFile()), { recursive: true });
    for (const junk of ["", "not json", '{"willFlip":"browserEvaluateEnabled"}', '{"willFlip":[1,2]}']) {
      await fs.writeFile(markerFile(), junk, "utf-8");
      const before = await fs.readFile(settingsFilePath(), "utf-8");
      expect((await migrateBrowserDefaultsOn()).status, JSON.stringify(junk)).toBe("already-done");
      expect(await fs.readFile(settingsFilePath(), "utf-8")).toBe(before);
    }
  });

  it("config.json 读不了：本次跳过、标记原样保留，修好之后下次启动补翻", async () => {
    await killedAfterMarker([...BROWSER_DEFAULTS_ON_FLAGS]);
    await fs.writeFile(settingsFilePath(), "{ 这不是 JSON", "utf-8");

    const first = await migrateBrowserDefaultsOn();
    expect(first.status).toBe("skipped");
    expect((await readMarker()).flipped).toBeUndefined();

    await writeConfig(oldInstallConfig());
    expect((await migrateBrowserDefaultsOn()).status).toBe("migrated");
    expect((await readConfig()).browserEvaluateEnabled).toBe(true);
  });
});

describe("接线：server 一起来就跑（赶在设置页第一次读 config.json 之前）", () => {
  // 「registerNode() 真的会把迁移跑起来」的行为测试在 tests/instrumentation-node-startup.test.ts
  // （含一条用真迁移 + 真 settings-fs + 临时数据目录的：老用户 config.json 里的 5 项 false 在 registerNode 之后真变 true）；这里只钉源码里的错误兜底文案
  it("instrumentation-node 启动链里调用迁移，失败只 warn、不阻断启动", () => {
    const src = readFileSync(
      path.resolve(import.meta.dirname, "..", "src/instrumentation-node.ts"),
      "utf8",
    );
    expect(src).toContain("./lib/server/migrate-browser-defaults");
    expect(src).toContain("migrateBrowserDefaultsOn()");
    expect(src).toContain("内置浏览器默认值迁移失败（不阻断）");
  });
});
