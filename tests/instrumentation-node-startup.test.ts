/**
 * 启动钩子（src/instrumentation-node.ts 的 registerNode）的真实接线：启动时该做的加固 / 兜底有没有被**调用**。
 *
 * 为什么要有：hardenConfigFilePerms / injectFeishuCliPath 等函数本身各有单测，但「它们在启动时被调用」只靠 instrumentation-node
 * 里的几行 `void import(...).then(...)`——谁删掉那一行（或把 import 路径改错、被 catch 吞掉），单测全绿、线上却没有任何加固：
 *  - config.json / mcp-oauth 的 0600 权限收紧（含清崩溃遗留的、带明文凭据的原子写临时文件）；
 *  - PATH 前缀 pin（内置飞书 CLI bin + SDK 平台包 rg）；
 *  - unhandledRejection 兜底（进程不因某个游离 Promise 退出）；
 *  - GitLab token → 环境变量、内置浏览器默认值迁移、事件循环采样、浏览器 IPC 桥。
 *
 * 做法：真调 registerNode()。
 *  - settings-fs / git-token-env **不 mock、用真的 + 临时数据目录**（FLOWSHIP_DATA_DIR）：断言的是「真文件权限真变成 0600、
 *    真 tmp 被清掉、真 config.json 里的 token 真进了环境变量」，比数 spy 调用次数更硬。
 *    不能 mock 它们的原因（vitest 的已知限制，源码里有注释 `this will not work if user does Promise.all(import(), import())`）：
 *    registerNode 对 settings-fs 有两条**并发**的动态 import（加固链 + token 同步链），同一个被 mock 的模块被同一个 importer
 *    并发 import 时，第二条会拿到**真模块**——那样 readSettingsFile 会读到开发者本机真实的数据目录（测试不再封闭、还可能顺手写盘）。
 *  - 其余模块（mcp-oauth / 飞书 CLI / SDK rg / loop-lag / 浏览器桥 / 迁移 / 预热）各只被 import 一次，mock 成 spy 即可。
 * process.on 也换成只记录的假实现——别在测试进程里真装一个 unhandledRejection 兜底，那会吞掉其它用例的未处理拒绝。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  hardenMcpOAuthPerms: vi.fn(),
  injectFeishuCliPath: vi.fn(),
  injectSdkRgPath: vi.fn(),
  startLoopLagSampler: vi.fn(),
  initBrowserBridge: vi.fn(),
  migrateBrowserDefaultsOn: vi.fn(),
  runBootWarmup: vi.fn(),
}));

vi.mock("@/lib/server/mcp-oauth", () => ({ hardenMcpOAuthPerms: spies.hardenMcpOAuthPerms }));
vi.mock("@/lib/server/feishu-cli", () => ({ injectFeishuCliPath: spies.injectFeishuCliPath }));
vi.mock("@/lib/server/sdk-platform-bin", () => ({ injectSdkRgPath: spies.injectSdkRgPath }));
vi.mock("@/lib/server/loop-lag", () => ({ startLoopLagSampler: spies.startLoopLagSampler }));
vi.mock("@/lib/server/browser/bridge", () => ({ initBrowserBridge: spies.initBrowserBridge }));
vi.mock("@/lib/server/migrate-browser-defaults", () => ({
  migrateBrowserDefaultsOn: spies.migrateBrowserDefaultsOn,
}));
vi.mock("@/lib/server/boot-warmup", () => ({ runBootWarmup: spies.runBootWarmup }));

import { registerNode } from "@/instrumentation-node";
import { GITLAB_TOKEN_ENV_NAME } from "@/lib/server/git-token-env";

type Handler = (reason: unknown) => void;
type G = typeof globalThis & { __flowshipGlobalHandlers?: boolean };

const isPosix = process.platform !== "win32";

let dataDir: string;
let processOn: ReturnType<typeof vi.spyOn>;
let rejectionHandlers: Handler[];
let savedToken: string | undefined;

const configPath = (): string => path.join(dataDir, "config.json");

/** 让所有 `void import(...).then(...)` 链（含真 settings-fs 的异步读盘 / chmod）都跑完 */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await new Promise<void>((r) => setTimeout(r, 10));
};

/** 轮询到条件成立（上限 8 秒）：启动链是一串 `void import(...).then(...)`，机器很忙时上面 120ms 的固定等待不够 */
const waitUntil = async (cond: () => boolean, timeoutMs = 8000): Promise<void> => {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < timeoutMs) await new Promise<void>((r) => setTimeout(r, 20));
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowship-instr-"));
  vi.stubEnv("FLOWSHIP_DATA_DIR", dataDir);
  vi.stubEnv("NODE_ENV", "production");
  savedToken = process.env[GITLAB_TOKEN_ENV_NAME];
  delete process.env[GITLAB_TOKEN_ENV_NAME];

  for (const s of Object.values(spies)) s.mockReset();
  rejectionHandlers = [];
  processOn = vi.spyOn(process, "on").mockImplementation(((event: string, handler: Handler) => {
    if (event === "unhandledRejection") rejectionHandlers.push(handler);
    return process;
  }) as unknown as typeof process.on);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  delete (globalThis as G).__flowshipGlobalHandlers;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete (globalThis as G).__flowshipGlobalHandlers;
  if (savedToken === undefined) delete process.env[GITLAB_TOKEN_ENV_NAME];
  else process.env[GITLAB_TOKEN_ENV_NAME] = savedToken;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("registerNode：启动时的加固 / 兜底都被真的调用", () => {
  it("config.json 权限被真收紧到 0600、崩溃遗留的明文 tmp 被真清掉（settings-fs 用真的 + 临时数据目录）", async () => {
    fs.writeFileSync(configPath(), JSON.stringify({ gitToken: "glpat-startup-test" }), { mode: 0o644 });
    fs.chmodSync(configPath(), 0o644);
    // 崩溃遗留的原子写临时文件（里面是明文凭据）：文件名形态与 writePrivateFileAtomic 一致、mtime 远早于阈值
    const staleTmp = path.join(dataDir, "config.json.tmp.12345.abcdef");
    fs.writeFileSync(staleTmp, JSON.stringify({ apiKey: "sk-should-be-gone" }));
    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(staleTmp, old, old);

    registerNode();
    await flush();
    await waitUntil(() => (!isPosix || (fs.statSync(configPath()).mode & 0o777) === 0o600) && !fs.existsSync(staleTmp));

    if (isPosix) expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(staleTmp)).toBe(false);
    // 真 config.json 本身不能被加固动作弄坏
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8"))).toEqual({ gitToken: "glpat-startup-test" });
  });

  it("mcp-oauth 权限收紧、PATH 前缀 pin（飞书 CLI + SDK rg）各被调用一次", async () => {
    registerNode();
    await flush();

    expect(spies.hardenMcpOAuthPerms).toHaveBeenCalledTimes(1);
    expect(spies.injectFeishuCliPath).toHaveBeenCalledTimes(1);
    expect(spies.injectSdkRgPath).toHaveBeenCalledTimes(1);
  });

  it("事件循环采样、浏览器 IPC 桥、内置浏览器默认值迁移各被调用一次", async () => {
    registerNode();
    await flush();

    expect(spies.startLoopLagSampler).toHaveBeenCalledTimes(1);
    expect(spies.initBrowserBridge).toHaveBeenCalledTimes(1);
    expect(spies.migrateBrowserDefaultsOn).toHaveBeenCalledTimes(1);
  });

  it("内置浏览器默认值迁移真的在启动时跑起来（r31 P2-6）：用真迁移 + 真 settings-fs + 临时数据目录——老用户 config.json 里显式 false 的 5 项，registerNode 之后真变 true、标记真落盘", async () => {
    const actual = await vi.importActual<typeof import("@/lib/server/migrate-browser-defaults")>("@/lib/server/migrate-browser-defaults");
    spies.migrateBrowserDefaultsOn.mockImplementation(() => actual.migrateBrowserDefaultsOn());
    const oldInstall: Record<string, unknown> = { apiKey: "sk-FAKE-INSTR-0001", repos: [] };
    for (const key of actual.BROWSER_DEFAULTS_ON_FLAGS) oldInstall[key] = false;
    fs.writeFileSync(configPath(), JSON.stringify(oldInstall));

    registerNode();
    await flush();
    const markerFile = path.join(dataDir, "migrations", actual.BROWSER_DEFAULTS_ON_MIGRATION_ID);
    // 迁移先写标记、翻开关、最后把标记改写成 flipped：等「改写完」才算收尾（标记里有 flipped 字样）
    await waitUntil(() => fs.existsSync(markerFile) && fs.readFileSync(markerFile, "utf-8").includes("flipped"));

    const after = JSON.parse(fs.readFileSync(configPath(), "utf-8")) as Record<string, unknown>;
    for (const key of actual.BROWSER_DEFAULTS_ON_FLAGS) expect(after[key], key).toBe(true);
    expect(after.apiKey).toBe("sk-FAKE-INSTR-0001");
    expect(fs.existsSync(markerFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(markerFile, "utf-8")).flipped).toEqual([...actual.BROWSER_DEFAULTS_ON_FLAGS]);
  });

  it("迁移意外抛错：registerNode 不抛、只 warn（不阻断启动）", async () => {
    spies.migrateBrowserDefaultsOn.mockRejectedValue(new Error("boom-migrate"));

    expect(() => registerNode()).not.toThrow();
    await flush();

    expect(spies.migrateBrowserDefaultsOn).toHaveBeenCalledTimes(1);
    const warned = vi.mocked(console.warn).mock.calls.flat().map(String).join("\n");
    expect(warned).toContain("内置浏览器默认值迁移失败（不阻断）");
    expect(warned).toContain("boom-migrate");
  });

  it("GitLab token：启动时从真 config.json 读出、进 process.env（agent shell 靠它拿 token）", async () => {
    fs.writeFileSync(configPath(), JSON.stringify({ gitToken: "  glpat-startup-test  " }));

    registerNode();
    await flush();

    expect(process.env[GITLAB_TOKEN_ENV_NAME]).toBe("glpat-startup-test");
  });

  it("首次安装（没有 config.json）：确定没有 token → 清掉遗留的环境变量，不留空串", async () => {
    process.env[GITLAB_TOKEN_ENV_NAME] = "glpat-stale-from-previous-run";

    registerNode();
    await flush();

    expect(GITLAB_TOKEN_ENV_NAME in process.env).toBe(false);
  });

  it("config.json 读不出来（损坏）：不动环境变量——读不到不等于用户清空了 token", async () => {
    fs.writeFileSync(configPath(), "{ this is not json");
    process.env[GITLAB_TOKEN_ENV_NAME] = "glpat-running-sessions-need-this";

    registerNode();
    await flush();

    expect(process.env[GITLAB_TOKEN_ENV_NAME]).toBe("glpat-running-sessions-need-this");
  });

  it("非生产（dev:web / 纯 node 起服）才兜底触发预热；生产由 Electron 壳经 /api/boot-warmup 触发，这里不重复", async () => {
    registerNode();
    await flush();
    expect(spies.runBootWarmup).not.toHaveBeenCalled();

    delete (globalThis as G).__flowshipGlobalHandlers;
    vi.stubEnv("NODE_ENV", "development");
    registerNode();
    await flush();
    expect(spies.runBootWarmup).toHaveBeenCalledTimes(1);
  });

  it("单个启动动作失败只 warn、不阻断后面的（事件循环采样 / 浏览器桥 / 迁移各自 catch）", async () => {
    fs.writeFileSync(configPath(), JSON.stringify({ gitToken: "glpat-startup-test" }));
    spies.startLoopLagSampler.mockImplementation(() => {
      throw new Error("perf_hooks 不可用");
    });
    spies.initBrowserBridge.mockRejectedValue(new Error("no ipc"));
    spies.migrateBrowserDefaultsOn.mockRejectedValue(new Error("disk full"));

    registerNode();
    await flush();

    // 失败的那三个各 warn 一次；其余照常被调用 / 照常生效
    expect(console.warn).toHaveBeenCalledTimes(3);
    expect(spies.injectFeishuCliPath).toHaveBeenCalledTimes(1);
    expect(spies.injectSdkRgPath).toHaveBeenCalledTimes(1);
    expect(spies.hardenMcpOAuthPerms).toHaveBeenCalledTimes(1);
    if (isPosix) expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(process.env[GITLAB_TOKEN_ENV_NAME]).toBe("glpat-startup-test");
  });
});

describe("registerNode：unhandledRejection 兜底", () => {
  it("装一个 unhandledRejection 处理器：只记日志、不抛、不退进程", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    registerNode();

    expect(processOn).toHaveBeenCalledWith("unhandledRejection", expect.any(Function));
    expect(rejectionHandlers).toHaveLength(1);
    expect(() => rejectionHandlers[0]!(new Error("游离的 Promise"))).not.toThrow();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it("重复调用（dev HMR / 多次 register）不重复装：globalThis 单例标记挡住，监听器不会累积", async () => {
    registerNode();
    registerNode();
    registerNode();
    await flush();

    expect(rejectionHandlers).toHaveLength(1);
    // 后两次整体早退：启动动作也只做一次，不会重复收紧权限 / 重复 pin PATH
    expect(spies.hardenMcpOAuthPerms).toHaveBeenCalledTimes(1);
    expect(spies.injectFeishuCliPath).toHaveBeenCalledTimes(1);
  });
});
