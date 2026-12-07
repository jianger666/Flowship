/**
 * 内置浏览器的设置（evaluateEnabled / recordInputValues / storageAccess / pagePermissions / advancedTools 等）：
 * 2026-11-27 起出厂都开（用户拍板：用户还少，能力先全放开）、缺省与脏值都开、只认显式 false 才关；
 * 电脑操作两个开关不在此列，仍是放开型、默认关。
 * 写盘后同步缓存刷新并通知订阅者（bridge 据此推 config）、PATCH 字段级保存放行。
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = path.join(os.tmpdir(), `fe-browser-settings-${Date.now()}`);
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

vi.mock("@/lib/server/git-token-env", () => ({ syncGitTokenEnv: vi.fn() }));
vi.mock("@/lib/server/gitlab-host", () => ({
  pinTrustedGitHostFromSettings: vi.fn(async () => undefined),
}));
vi.mock("@/lib/server/mr-inbox-scanner", () => ({ invalidateMrInboxCache: vi.fn() }));
vi.mock("@/lib/server/agent-shell", () => ({ applyAgentShellPreference: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/company-env-fs", () => ({ syncCompanyEnvFileFromObject: vi.fn(async () => undefined) }));

import { PATCH } from "@/app/api/settings/route";
import { isFieldEqual } from "@/hooks/use-settings";
import { DEFAULT_SETTINGS, normalizeSettings } from "@/lib/local-store";
import { BROWSER_DEFAULTS_ON_FLAGS } from "@/lib/server/migrate-browser-defaults";
import {
  BROWSER_SETTINGS_DEFAULTS,
  BROWSER_SETTINGS_FAIL_CLOSED,
  __resetBrowserSettingsForTest,
  getBrowserSettingsSync,
  normalizeBrowserMaxTabs,
  onBrowserSettingsChange,
  parseBrowserSettings,
  refreshBrowserSettings,
  toBrowserConfig,
  watchBrowserSettings,
} from "@/lib/server/browser/settings";
import { settingsFilePath, writeSettingsFileAtomic } from "@/lib/server/settings-fs";

import { TAB_SAVER_DEFAULT } from "../electron-app/browser/tab-lifecycle.mjs";
import { readSource } from "./helpers/source-text";

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

beforeEach(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
  await fs.mkdir(TMP_ROOT, { recursive: true });
  __resetBrowserSettingsForTest();
  watchBrowserSettings();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("默认值与解析", () => {
  it("浏览器开关出厂全开；缺省与脏值（字符串 'false' / 0 / null）都算开，只认显式 false 才关；电脑操作两项不在此列", () => {
    expect(BROWSER_SETTINGS_DEFAULTS).toEqual({
      evaluateEnabled: true,
      recordInputValues: true,
      // 增强包 E2（契约 §15）：2026-11-27 起放开型也出厂开（口径同收紧型）、标签上限 20
      storageAccess: true,
      pagePermissions: true,
      trustLoopbackCerts: true,
      networkBodyRead: true,
      advancedTools: true,
      maxTabs: 20,
      // 闲置标签回收：内存优化、不是权限；出厂开「平衡」档，保活站点清单为空
      tabSaver: "balanced",
      tabSaverKeepAlive: [],
      // 电脑操作（desktop.v1）：两个都是放开型，默认关（不在「浏览器全开」之列）
      desktopEnabled: false,
      desktopLockedAccess: false,
    });
    expect(parseBrowserSettings(undefined)).toEqual(BROWSER_SETTINGS_DEFAULTS);
    expect(parseBrowserSettings({})).toEqual(BROWSER_SETTINGS_DEFAULTS);
    expect(parseBrowserSettings({ browserEvaluateEnabled: "false", browserRecordInputValues: 0 })).toEqual(BROWSER_SETTINGS_DEFAULTS);
    expect(parseBrowserSettings({ browserEvaluateEnabled: false })).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, evaluateEnabled: false });
  });

  it("evaluate / recordInput / E2 三项（storageAccess / pagePermissions / advancedTools）同口径：缺省与脏值都开，只有显式 false 才关；五项互相独立", () => {
    for (const dirty of [undefined, "false", 0, null, "no", {}, [false]]) {
      const p = parseBrowserSettings({
        browserEvaluateEnabled: dirty,
        browserRecordInputValues: dirty,
        browserStorageAccess: dirty,
        browserPagePermissions: dirty,
        browserAdvancedTools: dirty,
      });
      expect([p.evaluateEnabled, p.recordInputValues, p.storageAccess, p.pagePermissions, p.advancedTools]).toEqual([true, true, true, true, true]);
    }
    const off = parseBrowserSettings({
      browserEvaluateEnabled: false,
      browserRecordInputValues: false,
      browserStorageAccess: false,
      browserPagePermissions: false,
      browserAdvancedTools: false,
    });
    expect([off.evaluateEnabled, off.recordInputValues, off.storageAccess, off.pagePermissions, off.advancedTools]).toEqual([false, false, false, false, false]);
    // 只关一个，其余仍开
    expect(parseBrowserSettings({ browserStorageAccess: false })).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, storageAccess: false });
    expect(parseBrowserSettings({ browserPagePermissions: false })).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, pagePermissions: false });
    expect(parseBrowserSettings({ browserAdvancedTools: false })).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, advancedTools: false });
    expect(parseBrowserSettings({ browserRecordInputValues: false })).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, recordInputValues: false });
  });

  it("E2 收紧型（trustLoopbackCerts / networkBodyRead）缺省与脏值都开，只有显式 false 才关", () => {
    for (const dirty of [undefined, "false", 0, null, "no"]) {
      const p = parseBrowserSettings({ browserTrustLoopbackCerts: dirty, browserNetworkBodyRead: dirty });
      expect(p.trustLoopbackCerts).toBe(true);
      expect(p.networkBodyRead).toBe(true);
    }
    const off = parseBrowserSettings({ browserTrustLoopbackCerts: false, browserNetworkBodyRead: false });
    expect([off.trustLoopbackCerts, off.networkBodyRead]).toEqual([false, false]);
  });

  it("E2 maxTabs：5–60 的整数才认，边界含；其余回 20", () => {
    expect(normalizeBrowserMaxTabs(5)).toBe(5);
    expect(normalizeBrowserMaxTabs(60)).toBe(60);
    for (const bad of [4, 61, 0, -1, 10.5, "30", null, undefined, NaN, Infinity]) expect(normalizeBrowserMaxTabs(bad)).toBe(20);
    expect(parseBrowserSettings({ browserMaxTabs: 33 }).maxTabs).toBe(33);
    expect(parseBrowserSettings({ browserMaxTabs: 999 }).maxTabs).toBe(20);
  });

  it("E2 前端 normalizeSettings / DEFAULT_SETTINGS / isFieldEqual 口径与 server 一致", () => {
    expect(DEFAULT_SETTINGS.browserStorageAccess).toBe(true);
    expect(DEFAULT_SETTINGS.browserPagePermissions).toBe(true);
    expect(DEFAULT_SETTINGS.browserTrustLoopbackCerts).toBe(true);
    expect(DEFAULT_SETTINGS.browserNetworkBodyRead).toBe(true);
    expect(DEFAULT_SETTINGS.browserAdvancedTools).toBe(true);
    expect(DEFAULT_SETTINGS.browserMaxTabs).toBe(20);
    const n = normalizeSettings({ browserStorageAccess: "no", browserTrustLoopbackCerts: "no", browserMaxTabs: 3 } as never);
    expect(n.browserStorageAccess).toBe(true); // 脏值 → 开（只认显式 false 才关）
    expect(n.browserTrustLoopbackCerts).toBe(true);
    expect(n.browserMaxTabs).toBe(20);
    expect(normalizeSettings({ browserStorageAccess: false } as never).browserStorageAccess).toBe(false);
    expect(normalizeSettings({ browserMaxTabs: 45 } as never).browserMaxTabs).toBe(45);
    // 缺省与默认值视为相等（不会被误判成「有未保存修改」）
    expect(isFieldEqual("browserMaxTabs", { ...DEFAULT_SETTINGS, browserMaxTabs: undefined }, DEFAULT_SETTINGS)).toBe(true);
    expect(isFieldEqual("browserMaxTabs", { ...DEFAULT_SETTINGS, browserMaxTabs: 30 }, DEFAULT_SETTINGS)).toBe(false);
    expect(isFieldEqual("browserTrustLoopbackCerts", { ...DEFAULT_SETTINGS, browserTrustLoopbackCerts: undefined }, DEFAULT_SETTINGS)).toBe(true);
    expect(isFieldEqual("browserStorageAccess", { ...DEFAULT_SETTINGS, browserStorageAccess: undefined }, DEFAULT_SETTINGS)).toBe(true);
    // 高级调试组默认开：缺省 / 显式 true 与默认值相等（不会被误判成「有未保存修改」），显式 false 才算改动
    expect(isFieldEqual("browserAdvancedTools", { ...DEFAULT_SETTINGS, browserAdvancedTools: undefined }, DEFAULT_SETTINGS)).toBe(true);
    expect(isFieldEqual("browserAdvancedTools", { ...DEFAULT_SETTINGS, browserAdvancedTools: false }, DEFAULT_SETTINGS)).toBe(false);
    // 本地解析同口径：缺省 / 脏值 → 开，只有显式 false 才关
    expect(normalizeSettings({} as never).browserAdvancedTools).toBe(true);
    expect(normalizeSettings({ browserAdvancedTools: "false" } as never).browserAdvancedTools).toBe(true);
    expect(normalizeSettings({ browserAdvancedTools: false } as never).browserAdvancedTools).toBe(false);
  });

  it("浏览器五个开关默认开：server 解析 / 本地解析 / 设置页读法 / 脏检查字段类型四处同口径（缺省开、只认显式 false 才关），不能只翻一处让设置页开关和 server 实际行为对不上", async () => {
    const hook = readSource("src/hooks/use-settings.ts");
    // 设置页是 .tsx：不走 readSource（它不适合读 JSX 文本）
    const page = await fs.readFile(path.resolve(import.meta.dirname, "..", "src/app/settings/page.tsx"), "utf-8");
    const store = readSource("src/lib/local-store.ts");
    const server = readSource("src/lib/server/browser/settings.ts");
    // [设置键, 设置页 / server 里的字段名, server 里读原始值的写法]
    const flags = [
      ["browserEvaluateEnabled", "evaluateEnabled", "raw?.[BROWSER_EVALUATE_SETTING_KEY]"],
      ["browserRecordInputValues", "recordInputValues", "raw?.[BROWSER_RECORD_INPUT_SETTING_KEY]"],
      ["browserStorageAccess", "storageAccess", "raw?.browserStorageAccess"],
      ["browserPagePermissions", "pagePermissions", "raw?.browserPagePermissions"],
      ["browserAdvancedTools", "advancedTools", "raw?.browserAdvancedTools"],
    ] as const;
    for (const [key, field, serverRaw] of flags) {
      expect(hook, `${key} 的脏检查类型`).toMatch(new RegExp(`${key}:\\s*"boolTrue"`));
      expect(hook, `${key} 不能是 boolFalse`).not.toMatch(new RegExp(`${key}:\\s*"boolFalse"`));
      expect(page, `${key} 的设置页读法`).toContain(`${field}={settings.${key} !== false}`);
      expect(page, `${key} 的设置页读法不能是 === true`).not.toMatch(new RegExp(`${key}\\s*===\\s*true`));
      expect(store, `${key} 的本地解析`).toContain(`${key}: parsed.${key} !== false`);
      expect(store, `${key} 的本地解析不能是 === true`).not.toMatch(new RegExp(`${key}:\\s*parsed\\.${key}\\s*===\\s*true`));
      expect(server, `${key} 的 server 解析`).toContain(`${field}: ${serverRaw} !== false`);
      expect(server, `${key} 的 server 解析不能是 === true`).not.toMatch(new RegExp(`^\\s*${field}:[^\\n]*===\\s*true`, "m"));
    }
    // 电脑操作两项仍是放开型（只认显式 true），不在「全开」之列：别被顺手翻掉
    expect(server).toContain("desktopEnabled: raw?.[DESKTOP_ENABLED_SETTING_KEY] === true");
    expect(server).toContain("desktopLockedAccess: raw?.[DESKTOP_LOCKED_ACCESS_SETTING_KEY] === true");
    expect(store).toContain("computerUse: parsed.computerUse === true");
    expect(store).toContain("computerUseLockedAccess: parsed.computerUseLockedAccess === true");
    expect(hook).toMatch(/computerUse:\s*"boolFalse"/);
    expect(hook).toMatch(/computerUseLockedAccess:\s*"boolFalse"/);
  });

  it("前端 normalizeSettings / DEFAULT_SETTINGS 口径一致，且脏检测用 boolTrue", () => {
    expect(DEFAULT_SETTINGS.browserEvaluateEnabled).toBe(true);
    expect(DEFAULT_SETTINGS.browserRecordInputValues).toBe(true);
    const n = normalizeSettings({ browserEvaluateEnabled: "no", browserRecordInputValues: false } as never);
    expect(n.browserEvaluateEnabled).toBe(true); // 脏值 → 开
    expect(n.browserRecordInputValues).toBe(false);
    // 缺省与显式 true 视为相等（不会被误判成「有未保存修改」）
    expect(isFieldEqual("browserEvaluateEnabled", { ...DEFAULT_SETTINGS, browserEvaluateEnabled: undefined }, DEFAULT_SETTINGS)).toBe(true);
    expect(isFieldEqual("browserEvaluateEnabled", { ...DEFAULT_SETTINGS, browserEvaluateEnabled: false }, DEFAULT_SETTINGS)).toBe(false);
  });

  it("toBrowserConfig 映射成协议里的 config 载荷（出厂默认下五个浏览器开关都是 true、电脑操作两项是 false、标签回收是 balanced）", () => {
    expect(toBrowserConfig()).toEqual({
      evaluateEnabled: true,
      recordInputValues: true,
      storageAccess: true,
      pagePermissions: true,
      trustLoopbackCerts: true,
      networkBodyRead: true,
      maxTabs: 20,
      tabSaver: "balanced",
      tabSaverKeepAlive: [],
      desktopEnabled: false,
      desktopLockedAccess: false,
    });
    expect(toBrowserConfig({ ...BROWSER_SETTINGS_DEFAULTS, evaluateEnabled: false })).toEqual({
      evaluateEnabled: false,
      recordInputValues: true,
      storageAccess: true,
      pagePermissions: true,
      trustLoopbackCerts: true,
      networkBodyRead: true,
      maxTabs: 20,
      tabSaver: "balanced",
      tabSaverKeepAlive: [],
      desktopEnabled: false,
      desktopLockedAccess: false,
    });
  });

  it("电脑操作两个开关（computerUse / computerUseLockedAccess）：放开型，只认显式 true；脏值一律关", () => {
    for (const bad of ["true", 1, "yes", null, {}, [true], undefined]) {
      const p = parseBrowserSettings({ computerUse: bad, computerUseLockedAccess: bad });
      expect(p.desktopEnabled).toBe(false);
      expect(p.desktopLockedAccess).toBe(false);
    }
    // 两个开关互相独立：只开「锁屏可用」不等于总开关开（总开关由主进程 manager 兜底，这里只负责如实解析）
    expect(parseBrowserSettings({ computerUse: true })).toMatchObject({ desktopEnabled: true, desktopLockedAccess: false });
    expect(parseBrowserSettings({ computerUseLockedAccess: true })).toMatchObject({ desktopEnabled: false, desktopLockedAccess: true });
    expect(parseBrowserSettings({ computerUse: true, computerUseLockedAccess: true })).toMatchObject({ desktopEnabled: true, desktopLockedAccess: true });
  });

  it("toBrowserConfig 把电脑操作两个开关带进 config 载荷；缺省 / 非布尔不会变成 true", () => {
    expect(toBrowserConfig({ ...BROWSER_SETTINGS_DEFAULTS, desktopEnabled: true, desktopLockedAccess: true })).toMatchObject({
      desktopEnabled: true,
      desktopLockedAccess: true,
    });
    expect(toBrowserConfig({ ...BROWSER_SETTINGS_DEFAULTS, desktopEnabled: "true" as never })).toMatchObject({ desktopEnabled: false });
    // 老缓存（HMR 前的 bundle 建的 holder 里没有这两个字段）：缺字段按关
    const legacy = { ...BROWSER_SETTINGS_DEFAULTS } as Record<string, unknown>;
    delete legacy.desktopEnabled;
    delete legacy.desktopLockedAccess;
    expect(toBrowserConfig(legacy as never)).toMatchObject({ desktopEnabled: false, desktopLockedAccess: false });
  });
});

describe("写盘后缓存刷新 + 通知", () => {
  it("writeSettingsFileAtomic 之后同步缓存即时更新；只有值真变化才通知订阅者", async () => {
    const changes: Array<{ evaluateEnabled: boolean; recordInputValues: boolean }> = [];
    onBrowserSettingsChange((s) => changes.push(s));
    expect(getBrowserSettingsSync().evaluateEnabled).toBe(true); // 出厂默认开

    // 用户在设置页关掉 → 写盘后缓存立刻变成关
    await writeSettingsFileAtomic({ apiKey: "k", browserEvaluateEnabled: false } as never);
    expect(getBrowserSettingsSync()).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, evaluateEnabled: false, recordInputValues: true });
    expect(changes).toHaveLength(1);

    // 再写一次同样的浏览器设置（比如改了别的字段）：不重复通知
    await writeSettingsFileAtomic({ apiKey: "k2", browserEvaluateEnabled: false } as never);
    expect(changes).toHaveLength(1);

    await writeSettingsFileAtomic({ apiKey: "k2", browserEvaluateEnabled: true, browserRecordInputValues: false } as never);
    expect(getBrowserSettingsSync()).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, evaluateEnabled: true, recordInputValues: false });
    expect(changes).toHaveLength(2);
  });

  it("订阅回调抛错不影响保存与其它订阅者", async () => {
    const ok = vi.fn();
    onBrowserSettingsChange(() => {
      throw new Error("boom");
    });
    onBrowserSettingsChange(ok);
    // 默认就是开：写 false 才是真变化，才会通知
    await expect(writeSettingsFileAtomic({ browserRecordInputValues: false } as never)).resolves.not.toThrow();
    expect(ok).toHaveBeenCalled();
  });

  it("refreshBrowserSettings 读盘；文件缺失按出厂默认；读不到保持上一次已知值（用户关掉的不会因一次读失败变回开）", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify({ browserEvaluateEnabled: false }), "utf-8");
    await expect(refreshBrowserSettings()).resolves.toEqual({ ...BROWSER_SETTINGS_DEFAULTS, evaluateEnabled: false, recordInputValues: true });
    await fs.rm(settingsFilePath());
    await expect(refreshBrowserSettings()).resolves.toEqual(BROWSER_SETTINGS_DEFAULTS);
    // 文件损坏：保持上一次已知值（这里先置 false，再写坏文件 → 仍是 false）
    __resetBrowserSettingsForTest({ evaluateEnabled: false });
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8");
    const after = await refreshBrowserSettings();
    expect(after.evaluateEnabled).toBe(false);
  });
});

describe("PATCH 字段级保存", () => {
  it("两个键在 KNOWN_SETTINGS_KEYS 里：放行并落盘，缓存随之刷新", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify({ apiKey: "k" }), "utf-8");
    const res = await PATCH(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patch: { browserEvaluateEnabled: false, browserRecordInputValues: false } }),
      }),
    );
    expect(res.status).toBe(200);
    const disk = JSON.parse(await fs.readFile(settingsFilePath(), "utf-8")) as Record<string, unknown>;
    expect(disk.browserEvaluateEnabled).toBe(false);
    expect(disk.browserRecordInputValues).toBe(false);
    expect(getBrowserSettingsSync()).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, evaluateEnabled: false, recordInputValues: false });

    // 再打开：显式 true 同样落盘、缓存跟着回到开
    const res2 = await PATCH(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patch: { browserEvaluateEnabled: true, browserRecordInputValues: true } }),
      }),
    );
    expect(res2.status).toBe(200);
    expect(getBrowserSettingsSync()).toEqual(BROWSER_SETTINGS_DEFAULTS);
  });

  it("电脑操作两个键（computerUse / computerUseLockedAccess）经设置页的 PATCH 落盘后，同步缓存随之刷新并通知订阅者（bridge 据此把 config 推给主进程）", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify({ apiKey: "k" }), "utf-8");
    const changes: Array<{ desktopEnabled: boolean; desktopLockedAccess: boolean }> = [];
    onBrowserSettingsChange((s) => changes.push(s));
    const patch = (p: Record<string, unknown>) =>
      PATCH(
        new Request("http://localhost/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ patch: p }),
        }),
      );

    expect((await patch({ computerUse: true })).status).toBe(200);
    expect(getBrowserSettingsSync()).toMatchObject({ desktopEnabled: true, desktopLockedAccess: false });
    expect(changes).toHaveLength(1);

    expect((await patch({ computerUseLockedAccess: true })).status).toBe(200);
    expect(getBrowserSettingsSync()).toMatchObject({ desktopEnabled: true, desktopLockedAccess: true });
    expect(changes).toHaveLength(2);

    const disk = JSON.parse(await fs.readFile(settingsFilePath(), "utf-8")) as Record<string, unknown>;
    expect(disk.computerUse).toBe(true);
    expect(disk.computerUseLockedAccess).toBe(true);

    // 关回去：缓存跟着变；值没变的写盘不重复通知
    expect((await patch({ computerUse: false })).status).toBe(200);
    expect(getBrowserSettingsSync()).toMatchObject({ desktopEnabled: false, desktopLockedAccess: true });
    expect(changes).toHaveLength(3);
    expect((await patch({ computerUse: false })).status).toBe(200);
    expect(changes).toHaveLength(3);
  });
});

describe("冷启动读盘失败：5 个放开型开关按「关」（审代码 r31 P2-4：默认全开之后，读不到 ≠ 用户没关过）", () => {
  const warns = (): string => vi.mocked(console.warn).mock.calls.flat().map(String).join("\n");
  const FIVE = ["evaluateEnabled", "recordInputValues", "storageAccess", "pagePermissions", "advancedTools"] as const;

  it("保守值：那 5 项开关是关、标签回收档位是 off（有损操作，读不到设置时不做），其余（收紧型两项 / 标签上限 / 保活清单 / 电脑操作）与出厂默认一致", () => {
    for (const k of FIVE) expect(BROWSER_SETTINGS_FAIL_CLOSED[k], k).toBe(false);
    expect(BROWSER_SETTINGS_FAIL_CLOSED.tabSaver).toBe("off");
    expect(BROWSER_SETTINGS_DEFAULTS.tabSaver).not.toBe("off"); // 出厂是开的：保守值才有意义
    const rest = (Object.keys(BROWSER_SETTINGS_DEFAULTS) as (keyof typeof BROWSER_SETTINGS_DEFAULTS)[]).filter(
      (k) => !(FIVE as readonly string[]).includes(k) && k !== "tabSaver",
    );
    expect(rest.length).toBeGreaterThan(0);
    for (const k of rest) expect(BROWSER_SETTINGS_FAIL_CLOSED[k], k).toEqual(BROWSER_SETTINGS_DEFAULTS[k]);
  });

  it("本进程还没读成功过 + config.json 坏了：落成保守值、通知订阅者（bridge 会把它推给主进程）、warn 一行且不带路径；之后读到设置就恢复", async () => {
    const changes: unknown[] = [];
    onBrowserSettingsChange((x) => changes.push(x));
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8"); // beforeEach 已 reset() = 冷启动

    expect(await refreshBrowserSettings()).toEqual(BROWSER_SETTINGS_FAIL_CLOSED);
    expect(getBrowserSettingsSync()).toEqual(BROWSER_SETTINGS_FAIL_CLOSED);
    expect(changes).toHaveLength(1);
    expect(warns()).toContain("设置读不出来");
    expect(warns()).toContain("json_parse");
    expect(warns()).not.toContain(TMP_ROOT);

    // 文件修好了：下一次读到就按设置来（用户关掉的仍关、其余恢复出厂开）
    await fs.writeFile(settingsFilePath(), JSON.stringify({ browserStorageAccess: false }), "utf-8");
    expect(await refreshBrowserSettings()).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, storageAccess: false });
    expect(changes).toHaveLength(2);
  });

  it("读成功过一次之后再坏：保持已知值（不会退回保守值、也不会退回出厂全开）", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify({ browserEvaluateEnabled: false }), "utf-8");
    const known = await refreshBrowserSettings();
    expect(known).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, evaluateEnabled: false });
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8");
    expect(await refreshBrowserSettings()).toEqual(known);
    expect(warns()).not.toContain("设置读不出来");
  });

  it("文件确实不存在（全新安装）= 没配过：出厂全开，不算读失败、不 warn", async () => {
    expect(await refreshBrowserSettings()).toEqual(BROWSER_SETTINGS_DEFAULTS);
    expect(warns()).not.toContain("设置读不出来");
    // missing 也算「读到过」：之后读坏保持出厂开
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8");
    expect(await refreshBrowserSettings()).toEqual(BROWSER_SETTINGS_DEFAULTS);
  });

  it("写盘回调也算「读到过」：用户刚保存的内容就是确定值，之后读盘失败保持它", async () => {
    await writeSettingsFileAtomic({ apiKey: "k", browserEvaluateEnabled: false } as never);
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8");
    expect((await refreshBrowserSettings()).evaluateEnabled).toBe(false);
    expect((await refreshBrowserSettings()).storageAccess).toBe(true); // 没被误退回保守值
  });

  it("电脑操作两项在读失败路径上也是关（与上面 5 项方向一致）", async () => {
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8");
    const after = await refreshBrowserSettings();
    expect(after.desktopEnabled).toBe(false);
    expect(after.desktopLockedAccess).toBe(false);
  });
});

describe("三份默认值清单的动态对账（审代码 r31 P2-6：此前只有字面量 + 源码 toContain）", () => {
  // 客户端设置键 → server 缓存字段。这张表是唯一的手写对照；其余都从真实函数里量出来
  const MAP = {
    browserEvaluateEnabled: "evaluateEnabled",
    browserRecordInputValues: "recordInputValues",
    browserStorageAccess: "storageAccess",
    browserPagePermissions: "pagePermissions",
    browserAdvancedTools: "advancedTools",
    browserTrustLoopbackCerts: "trustLoopbackCerts",
    browserNetworkBodyRead: "networkBodyRead",
  } as const;
  const entries = Object.entries(MAP) as [keyof typeof MAP, (typeof MAP)[keyof typeof MAP]][];

  it("每一项：客户端 DEFAULT_SETTINGS = 客户端 normalizeSettings({}) = server 出厂默认 = server parse({})", () => {
    for (const [clientKey, serverKey] of entries) {
      const fromClientDefault = DEFAULT_SETTINGS[clientKey];
      expect(normalizeSettings({} as never)[clientKey], `${clientKey} normalizeSettings({})`).toBe(fromClientDefault);
      expect(BROWSER_SETTINGS_DEFAULTS[serverKey], `${serverKey} 出厂默认`).toBe(fromClientDefault);
      expect(parseBrowserSettings({})[serverKey], `${serverKey} parse({})`).toBe(fromClientDefault);
    }
  });

  it("每一项：只认显式 false 才关——客户端与 server 对同一脏值给同一答案；关一项只影响这一项", () => {
    for (const [clientKey, serverKey] of entries) {
      for (const dirty of [undefined, "false", 0, null, "no", {}]) {
        expect(normalizeSettings({ [clientKey]: dirty } as never)[clientKey], `${clientKey}=${String(dirty)} 客户端`).toBe(true);
        expect(parseBrowserSettings({ [clientKey]: dirty })[serverKey], `${serverKey}=${String(dirty)} server`).toBe(true);
      }
      expect(normalizeSettings({ [clientKey]: false } as never)[clientKey]).toBe(false);
      const only = parseBrowserSettings({ [clientKey]: false });
      expect(only).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, [serverKey]: false });
    }
  });

  it("迁移的 5 项 = 这次「由关改成开」的 5 项：都在表里、出厂都是开；本来就默认开的两项（收紧型）与电脑操作不在其中", () => {
    expect(new Set(BROWSER_DEFAULTS_ON_FLAGS)).toEqual(
      new Set(["browserEvaluateEnabled", "browserRecordInputValues", "browserStorageAccess", "browserPagePermissions", "browserAdvancedTools"]),
    );
    for (const flag of BROWSER_DEFAULTS_ON_FLAGS) {
      expect(Object.keys(MAP), `${flag} 必须是对账表里的设置键`).toContain(flag);
      expect(DEFAULT_SETTINGS[flag as keyof typeof MAP], flag).toBe(true);
    }
    for (const stays of ["browserTrustLoopbackCerts", "browserNetworkBodyRead", "computerUse", "computerUseLockedAccess", "browserMaxTabs"]) {
      expect(BROWSER_DEFAULTS_ON_FLAGS as readonly string[], stays).not.toContain(stays);
    }
  });

  it("保守值（读失败）里关掉的恰好是迁移那 5 项——两处口径不会各改各的", () => {
    const closed = entries.filter(([, serverKey]) => BROWSER_SETTINGS_FAIL_CLOSED[serverKey] === false).map(([clientKey]) => clientKey);
    expect(new Set(closed)).toEqual(new Set(BROWSER_DEFAULTS_ON_FLAGS));
  });
});

describe("闲置标签页回收（browserTabSaver / browserTabSaverKeepAlive）：server 设置缓存", () => {
  const patch = (p: Record<string, unknown>) =>
    PATCH(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patch: p }),
      }),
    );
  const warns = (): string => vi.mocked(console.warn).mock.calls.flat().map(String).join("\n");

  it("出厂默认四处一致：渲染端 DEFAULT_SETTINGS = normalizeSettings({}) = server 默认 = parse({}) = 主进程出厂（标准档 + 空清单）", () => {
    expect(BROWSER_SETTINGS_DEFAULTS.tabSaver).toBe("balanced");
    expect(BROWSER_SETTINGS_DEFAULTS.tabSaverKeepAlive).toEqual([]);
    expect(DEFAULT_SETTINGS.browserTabSaver).toBe(BROWSER_SETTINGS_DEFAULTS.tabSaver);
    expect(normalizeSettings({} as never).browserTabSaver).toBe(BROWSER_SETTINGS_DEFAULTS.tabSaver);
    expect(parseBrowserSettings({}).tabSaver).toBe(BROWSER_SETTINGS_DEFAULTS.tabSaver);
    expect(TAB_SAVER_DEFAULT).toBe(BROWSER_SETTINGS_DEFAULTS.tabSaver); // 主进程 manager 还没收到 server 的 config 时用的就是它
    expect(DEFAULT_SETTINGS.browserTabSaverKeepAlive).toEqual(BROWSER_SETTINGS_DEFAULTS.tabSaverKeepAlive);
    expect(normalizeSettings({} as never).browserTabSaverKeepAlive).toEqual(BROWSER_SETTINGS_DEFAULTS.tabSaverKeepAlive);
    expect(parseBrowserSettings({}).tabSaverKeepAlive).toEqual(BROWSER_SETTINGS_DEFAULTS.tabSaverKeepAlive);
  });

  it("解析：三个合法档位照收（含 off）；脏值回 balanced——不会因为一个坏值把回收悄悄关掉；清单规整（去协议 / 小写 / 去重 / 丢非法项）", () => {
    for (const m of ["off", "balanced", "aggressive"] as const) expect(parseBrowserSettings({ browserTabSaver: m }).tabSaver).toBe(m);
    for (const dirty of ["turbo", "OFF", "", 0, 1, null, true, {}, [], ["off"]]) {
      expect(parseBrowserSettings({ browserTabSaver: dirty }).tabSaver, JSON.stringify(dirty)).toBe("balanced");
    }
    expect(parseBrowserSettings({ browserTabSaverKeepAlive: ["https://Mail.Example.com/x", "bad host", "mail.example.com", "localhost:3000", 7] }).tabSaverKeepAlive).toEqual([
      "mail.example.com",
      "localhost:3000",
    ]);
    for (const dirty of [undefined, null, 5, {}, true]) {
      expect(parseBrowserSettings({ browserTabSaverKeepAlive: dirty }).tabSaverKeepAlive, JSON.stringify(dirty)).toEqual([]);
    }
    // 两个键互相独立；也不影响别的浏览器设置
    expect(parseBrowserSettings({ browserTabSaver: "off" })).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, tabSaver: "off" });
    expect(parseBrowserSettings({ browserTabSaverKeepAlive: ["a.test"] })).toEqual({ ...BROWSER_SETTINGS_DEFAULTS, tabSaverKeepAlive: ["a.test"] });
  });

  it("toBrowserConfig：档位与清单带进载荷（清单是副本）；出厂默认下是 balanced + 空清单", () => {
    expect(toBrowserConfig()).toMatchObject({ tabSaver: "balanced", tabSaverKeepAlive: [] });
    const s = { ...BROWSER_SETTINGS_DEFAULTS, tabSaver: "aggressive" as const, tabSaverKeepAlive: ["a.test"] };
    const cfg = toBrowserConfig(s);
    expect(cfg).toMatchObject({ tabSaver: "aggressive", tabSaverKeepAlive: ["a.test"] });
    expect(cfg.tabSaverKeepAlive).not.toBe(s.tabSaverKeepAlive);
  });

  it("写盘后缓存即时刷新并通知；保活清单按内容比——内容相同的新数组不重复通知，内容 / 顺序变了才通知", async () => {
    const changes: unknown[] = [];
    onBrowserSettingsChange((s) => changes.push(s));
    expect(getBrowserSettingsSync()).toMatchObject({ tabSaver: "balanced", tabSaverKeepAlive: [] });

    await writeSettingsFileAtomic({ apiKey: "k", browserTabSaver: "aggressive", browserTabSaverKeepAlive: ["a.test"] } as never);
    expect(getBrowserSettingsSync()).toMatchObject({ tabSaver: "aggressive", tabSaverKeepAlive: ["a.test"] });
    expect(changes).toHaveLength(1);

    // 改了别的字段、浏览器设置没变：每次解析出来的都是新数组，但不能因此被当成「变了」
    await writeSettingsFileAtomic({ apiKey: "k2", browserTabSaver: "aggressive", browserTabSaverKeepAlive: ["a.test"] } as never);
    await writeSettingsFileAtomic({ apiKey: "k3", browserTabSaver: "aggressive", browserTabSaverKeepAlive: ["A.TEST", "a.test"] } as never); // 规整后相同
    expect(changes).toHaveLength(1);

    await writeSettingsFileAtomic({ apiKey: "k3", browserTabSaver: "aggressive", browserTabSaverKeepAlive: ["a.test", "b.test"] } as never);
    expect(changes).toHaveLength(2);
    await writeSettingsFileAtomic({ apiKey: "k3", browserTabSaver: "aggressive", browserTabSaverKeepAlive: ["b.test", "a.test"] } as never); // 只换顺序：保守按「变了」推一次，无害
    expect(changes).toHaveLength(3);
    await writeSettingsFileAtomic({ apiKey: "k3", browserTabSaver: "off", browserTabSaverKeepAlive: ["b.test", "a.test"] } as never);
    expect(changes).toHaveLength(4);
    expect(getBrowserSettingsSync()).toMatchObject({ tabSaver: "off", tabSaverKeepAlive: ["b.test", "a.test"] });
    // 清单清空也要推（用户删光了站点）
    await writeSettingsFileAtomic({ apiKey: "k3", browserTabSaver: "off", browserTabSaverKeepAlive: [] } as never);
    expect(changes).toHaveLength(5);
    expect(getBrowserSettingsSync().tabSaverKeepAlive).toEqual([]);
  });

  it("PATCH 字段级保存：两个键放行并落盘，缓存随之刷新、通知订阅者（bridge 据此把 config 推给主进程）", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify({ apiKey: "k" }), "utf-8");
    const changes: unknown[] = [];
    onBrowserSettingsChange((s) => changes.push(s));

    expect((await patch({ browserTabSaver: "aggressive" })).status).toBe(200);
    expect(getBrowserSettingsSync().tabSaver).toBe("aggressive");
    expect(changes).toHaveLength(1);

    expect((await patch({ browserTabSaverKeepAlive: ["localhost:3000", ".example.com"] })).status).toBe(200);
    expect(getBrowserSettingsSync()).toMatchObject({ tabSaver: "aggressive", tabSaverKeepAlive: ["localhost:3000", ".example.com"] });
    expect(changes).toHaveLength(2);

    const disk = JSON.parse(await fs.readFile(settingsFilePath(), "utf-8")) as Record<string, unknown>;
    expect(disk.browserTabSaver).toBe("aggressive");
    expect(disk.browserTabSaverKeepAlive).toEqual(["localhost:3000", ".example.com"]);
    expect(disk.apiKey).toBe("k"); // 别的字段没被带走

    // 值没变的写盘不重复通知；关回 off 才通知
    expect((await patch({ browserTabSaver: "aggressive" })).status).toBe(200);
    expect(changes).toHaveLength(2);
    expect((await patch({ browserTabSaver: "off" })).status).toBe(200);
    expect(getBrowserSettingsSync().tabSaver).toBe("off");
    expect(changes).toHaveLength(3);
  });

  it("盘上存着脏值（手改 config.json / 旧版本留下的）：缓存里按规整后的值走，不抛、不把回收悄悄关掉", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify({ browserTabSaver: "turbo", browserTabSaverKeepAlive: ["ok.test", { x: 1 }, "bad host"] }), "utf-8");
    await expect(refreshBrowserSettings()).resolves.toMatchObject({ tabSaver: "balanced", tabSaverKeepAlive: ["ok.test"] });
  });

  it("冷启动读盘失败：档位按 off（回收是有损操作，读不到设置时不做）、保活清单保持出厂空；之后读到设置就按设置来", async () => {
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8"); // beforeEach 已 reset() = 冷启动
    const after = await refreshBrowserSettings();
    expect(after.tabSaver).toBe("off");
    expect(after.tabSaverKeepAlive).toEqual([]);
    expect(toBrowserConfig().tabSaver).toBe("off"); // bridge 推给主进程的就是这个
    expect(warns()).toContain("设置读不出来");

    await fs.writeFile(settingsFilePath(), JSON.stringify({ browserTabSaver: "aggressive", browserTabSaverKeepAlive: ["a.test"] }), "utf-8");
    expect(await refreshBrowserSettings()).toMatchObject({ tabSaver: "aggressive", tabSaverKeepAlive: ["a.test"] });
  });

  it("读成功过一次之后再坏：保持已知的档位与清单（不退回 off、也不退回出厂 balanced）", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify({ browserTabSaver: "aggressive", browserTabSaverKeepAlive: ["a.test"] }), "utf-8");
    const known = await refreshBrowserSettings();
    expect(known).toMatchObject({ tabSaver: "aggressive", tabSaverKeepAlive: ["a.test"] });
    await fs.writeFile(settingsFilePath(), "{ not json", "utf-8");
    expect(await refreshBrowserSettings()).toEqual(known);
  });

  it("文件确实不存在（全新安装）：出厂 balanced，不算读失败", async () => {
    expect(await refreshBrowserSettings()).toMatchObject({ tabSaver: "balanced", tabSaverKeepAlive: [] });
    expect(warns()).not.toContain("设置读不出来");
  });

  it("这两个键不在「由关改成开」的迁移表里：迁移只动那 5 个放开型开关，不会替用户改回收档位", () => {
    for (const k of ["browserTabSaver", "browserTabSaverKeepAlive"]) expect(BROWSER_DEFAULTS_ON_FLAGS as readonly string[], k).not.toContain(k);
  });
});
