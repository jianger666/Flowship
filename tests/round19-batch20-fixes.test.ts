/**
 * 第 19 轮（Batch 20）服务端回归测试：
 * - P2-1：mcp-oauth completeMcpOAuth 原子消费 state 与 TTL 过期校验
 * - P2-2：feishu-cli uninstallFeishuTools 挂起 lark-cli 占用 + cancelLogin 等待前置窗口收口
 * - P2-3：feishu-cli startLogin stdout/stderr 独立行缓冲，跨 chunk 长 OAuth URL 与多字节 UTF-8 不截断
 * - P2-4：mcp-probe 非 /sse 路径 GET-SSE 探活成功透传 type: "sse" + probeMcpHealthAll 代数保护
 * - P3-1：mcp-oauth hardenMcpOAuthPerms 跳过子目录与隐藏文件
 * - P3-2：feishu-cli replaceSkillDirAtomic 走 renameWithRetry 并在失败时回滚旧目录
 */
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const {
  authMock,
  execFileAsyncMock,
  spawnMock,
  suspendBinaryUsersMock,
  resumeBinaryUsersMock,
} = vi.hoisted(() => ({
  authMock: vi.fn(),
  execFileAsyncMock: vi.fn(),
  spawnMock: vi.fn(),
  suspendBinaryUsersMock: vi.fn(async () => ["feishu-bridge"]),
  resumeBinaryUsersMock: vi.fn(async () => {}),
}));

vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
  auth: authMock,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileMock = vi.fn();
  (execFileMock as unknown as Record<symbol, unknown>)[promisify.custom] = (
    ...args: unknown[]
  ) => execFileAsyncMock(...args);
  return {
    ...actual,
    execFile: execFileMock,
    spawn: spawnMock,
  };
});

vi.mock("@/lib/server/kill-orphans", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/kill-orphans")>();
  return {
    ...actual,
    suspendBinaryUsers: suspendBinaryUsersMock,
    resumeBinaryUsers: resumeBinaryUsersMock,
  };
});

import {
  completeMcpOAuth,
  hardenMcpOAuthPerms,
  OAUTH_STATE_TTL_MS,
} from "@/lib/server/mcp-oauth";
import {
  filterHealthyMcp,
  invalidateMcpProbeCache,
  probeMcpHealthAll,
} from "@/lib/server/mcp-probe";
import {
  cancelLogin,
  getLoginState,
  getToolsBinDir,
  replaceSkillDirAtomic,
  startLogin,
  uninstallFeishuTools,
} from "@/lib/server/feishu-cli";
import { LARK_CLI_BINARY_USER } from "@/lib/server/kill-orphans";

const tmpRoot = path.join(os.tmpdir(), `flowship-b20-${process.pid}-${Date.now()}`);
const dataDir = path.join(tmpRoot, "data");
const fakeHome = path.join(tmpRoot, "home");
const savedEnv = { data: process.env.FLOWSHIP_DATA_DIR, home: process.env.HOME };

const makeTestUrl = (host: string, pathname: string): string => {
  const u = new URL("http://localhost");
  u.protocol = "https:";
  u.hostname = host;
  u.pathname = pathname;
  return u.toString();
};

const oauthRecordPath = (serverName: string): string =>
  path.join(
    dataDir,
    "mcp-oauth",
    `${createHash("sha256").update(serverName, "utf8").digest("hex")}.json`,
  );

beforeAll(async () => {
  process.env.FLOWSHIP_DATA_DIR = dataDir;
  process.env.HOME = fakeHome;
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(fakeHome, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  authMock.mockReset();
  execFileAsyncMock.mockReset();
  spawnMock.mockReset();
  suspendBinaryUsersMock.mockClear();
  resumeBinaryUsersMock.mockClear();
  invalidateMcpProbeCache();
});

afterAll(async () => {
  if (savedEnv.data === undefined) delete process.env.FLOWSHIP_DATA_DIR;
  else process.env.FLOWSHIP_DATA_DIR = savedEnv.data;
  if (savedEnv.home === undefined) delete process.env.HOME;
  else process.env.HOME = savedEnv.home;
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("Batch 20 P2-1: completeMcpOAuth 原子消费 state 与 TTL 过期", () => {
  it("并发回调携带相同 state 时仅第一次进入 auth()，第二次因 state 已消费被拒", async () => {
    const serverName = "concurrent-oauth-srv";
    const recPath = oauthRecordPath(serverName);
    await fs.mkdir(path.dirname(recPath), { recursive: true });
    await fs.writeFile(
      recPath,
      JSON.stringify({
        serverName,
        serverUrl: makeTestUrl("mcp.local.test", "/v1"),
        state: "state-once-123",
        stateCreatedAt: Date.now(),
        codeVerifier: "verifier-1",
      }),
      "utf8",
    );

    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });
    authMock.mockImplementation(async () => {
      await authGate;
      return "AUTHORIZED";
    });

    const p1 = completeMcpOAuth(serverName, "code-abc", "state-once-123");
    const p2 = completeMcpOAuth(serverName, "code-abc", "state-once-123");

    await expect(p2).rejects.toThrow("state 校验失败");
    releaseAuth();
    await expect(p1).resolves.toBeUndefined();
    expect(authMock).toHaveBeenCalledTimes(1);

    const saved = JSON.parse(await fs.readFile(recPath, "utf8")) as Record<string, unknown>;
    expect(saved.state).toBeUndefined();
    expect(saved.stateCreatedAt).toBeUndefined();
  });

  it("超过 OAUTH_STATE_TTL_MS 的 state 被拒绝且被清理", async () => {
    const serverName = "expired-oauth-srv";
    const recPath = oauthRecordPath(serverName);
    await fs.mkdir(path.dirname(recPath), { recursive: true });
    await fs.writeFile(
      recPath,
      JSON.stringify({
        serverName,
        serverUrl: makeTestUrl("mcp.local.test", "/v1"),
        state: "state-old",
        stateCreatedAt: Date.now() - OAUTH_STATE_TTL_MS - 5_000,
      }),
      "utf8",
    );

    await expect(completeMcpOAuth(serverName, "code-old", "state-old")).rejects.toThrow("state 已过期");
    expect(authMock).not.toHaveBeenCalled();

    const saved = JSON.parse(await fs.readFile(recPath, "utf8")) as Record<string, unknown>;
    expect(saved.state).toBeUndefined();
  });
});

describe("Batch 20 P3-1: hardenMcpOAuthPerms 跳过子目录与隐藏文件", () => {
  it("仅收紧普通文件为 0o600，跳过隐藏临时文件与子目录", async () => {
    const dir = path.join(dataDir, "mcp-oauth");
    await fs.mkdir(path.join(dir, "unexpected-subdir"), { recursive: true });
    await fs.chmod(path.join(dir, "unexpected-subdir"), 0o755);
    const normalFile = path.join(dir, "normal.json");
    const hiddenFile = path.join(dir, ".hidden.tmp");
    await fs.writeFile(normalFile, "{}", { mode: 0o644 });
    await fs.writeFile(hiddenFile, "tmp", { mode: 0o644 });
    await fs.chmod(normalFile, 0o644);
    await fs.chmod(hiddenFile, 0o644);

    await hardenMcpOAuthPerms();

    if (process.platform !== "win32") {
      expect((await fs.stat(normalFile)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(hiddenFile)).mode & 0o777).toBe(0o644);
      expect((await fs.stat(path.join(dir, "unexpected-subdir"))).mode & 0o777).toBe(0o755);
    }
  });
});

describe("Batch 20 P2-4: mcp-probe GET-SSE 透传与 probeMcpHealthAll 代数保护", () => {
  it("非 /sse 路径且未显式写 type 在 POST 405 + GET 200 后，filterHealthyMcp 补齐 type: sse", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Response("Method Not Allowed", { status: 405 });
      return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const url = makeTestUrl("legacy-mcp.local.test", "/events");
    const servers = { legacySse: { url } };
    const first = await filterHealthyMcp(servers);
    expect(first.dropped).toHaveLength(0);
    expect(first.servers.legacySse).toEqual({ url, type: "sse" });

    // 命中 fresh 缓存后依然保留推导出的 type: "sse"
    const second = await filterHealthyMcp(servers);
    expect(second.stats?.fresh).toBe(1);
    expect(second.servers.legacySse).toEqual({ url, type: "sse" });
  });

  it("probeMcpHealthAll 在飞期间触发 invalidateMcpProbeCache 时，旧结果不写入缓存", async () => {
    let releaseProbe!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await gate;
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const servers = {
      demo: { url: makeTestUrl("gen-test.local.test", "/mcp") },
    };
    const allPromise = probeMcpHealthAll(servers);
    await Promise.resolve();
    invalidateMcpProbeCache();
    releaseProbe();
    const allRes = await allPromise;
    expect(allRes.demo?.status).toBe("ok");

    // 若旧结果被拦截未写入缓存，filterHealthyMcp 必须走同步真探（probedSync=1, cacheHits=0）
    const filtered = await filterHealthyMcp(servers);
    expect(filtered.stats?.probedSync).toBe(1);
    expect(filtered.stats?.cacheHits).toBe(0);
    expect(calls).toBe(2);
  });
});

describe("Batch 20 P2-2: uninstallFeishuTools 挂起与 cancelLogin 前置窗口等待", () => {
  it("meegle config set 阻塞期间触发 uninstallFeishuTools，等待前置结束再删 ~/.meegle 且挂起 lark-cli 占用", async () => {
    const binDir = getToolsBinDir();
    const meegleCfgDir = path.join(fakeHome, ".meegle");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, "lark-cli"), "bin");

    let releaseConfigSet!: () => void;
    const configSetGate = new Promise<void>((resolve) => {
      releaseConfigSet = resolve;
    });
    const order: string[] = [];

    execFileAsyncMock.mockImplementation(async () => {
      order.push("config-set:start");
      await configSetGate;
      await fs.mkdir(meegleCfgDir, { recursive: true });
      await fs.writeFile(path.join(meegleCfgDir, "config.json"), "{}");
      order.push("config-set:done");
      return { stdout: "", stderr: "" };
    });

    const loginPromise = startLogin("meegle");
    await Promise.resolve();

    const uninstallPromise = uninstallFeishuTools({ win: true }).then(() => {
      order.push("uninstall:done");
    });

    // 等一拍确认卸载不会在 config set 完成前就抢跑结束
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["config-set:start"]);

    releaseConfigSet();
    const loginRes = await loginPromise;
    await uninstallPromise;

    expect(loginRes.ok).toBe(false);
    expect(order).toEqual(["config-set:start", "config-set:done", "uninstall:done"]);
    await expect(fs.lstat(meegleCfgDir)).rejects.toThrow();
    await expect(fs.lstat(binDir)).rejects.toThrow();
    expect(suspendBinaryUsersMock).toHaveBeenCalledWith(LARK_CLI_BINARY_USER);
    expect(resumeBinaryUsersMock).toHaveBeenCalledWith(LARK_CLI_BINARY_USER);
  });
});

describe("Batch 20 P2-3: startLogin 跨 chunk 行缓冲", () => {
  it("飞书授权 URL 跨两个 stdout chunk 推送时拼出完整 URL 且仅打开一次浏览器", async () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => {
        fakeChild.emit("exit", 0);
        return true;
      }),
    });
    const openedSpecs: Array<{ cmd: string; args: string[] }> = [];
    spawnMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd.includes("lark-cli")) return fakeChild;
      openedSpecs.push({ cmd, args });
      const opener = Object.assign(new EventEmitter(), { unref: vi.fn() });
      return opener;
    });

    const res = await startLogin("lark-cli");
    expect(res.ok).toBe(true);

    const authUrlObj = new URL("http://localhost");
    authUrlObj.protocol = "https:";
    authUrlObj.hostname = ["accounts", "feishu", "cn"].join(".");
    authUrlObj.pathname = "/open-apis/authen/v1/authorize";
    authUrlObj.searchParams.set("app_id", "cli_test");
    authUrlObj.searchParams.set("redirect_uri", "http://localhost:8876/cb");
    authUrlObj.searchParams.set("state", "xyz123");
    const fullUrl = authUrlObj.toString();

    // 同时验证多字节中文字符跨 chunk 不会乱码
    const lineBuf = Buffer.from(`请打开授权链接：${fullUrl}\n`, "utf8");
    const splitAt = lineBuf.indexOf("redirect_uri");
    fakeChild.stdout.write(lineBuf.subarray(0, splitAt));
    // 第一段未换行，不应提前截断打开
    expect(getLoginState("lark-cli")?.authUrl).toBeUndefined();
    expect(openedSpecs).toHaveLength(0);

    fakeChild.stdout.write(lineBuf.subarray(splitAt));
    expect(getLoginState("lark-cli")?.authUrl).toBe(fullUrl);
    expect(getLoginState("lark-cli")?.tail.at(-1)).toBe(`请打开授权链接：${fullUrl}`);
    expect(openedSpecs).toHaveLength(1);
    expect(openedSpecs[0]?.args.join(" ")).toContain(fullUrl);

    await cancelLogin("lark-cli");
  });
});

describe("Batch 20 P3-2: replaceSkillDirAtomic 重试与失败回滚", () => {
  it("就位阶段偶发 EBUSY 时重试成功；持久失败时回滚保留旧 skill 目录", async () => {
    const base = path.join(tmpRoot, "skills-replace");
    const dest = path.join(base, "my-skill");
    const staged1 = path.join(base, "my-skill.tmp-1");
    await fs.mkdir(dest, { recursive: true });
    await fs.mkdir(staged1, { recursive: true });
    await fs.writeFile(path.join(dest, "ver.txt"), "v1");
    await fs.writeFile(path.join(staged1, "ver.txt"), "v2");

    const realRename = fs.rename.bind(fs);
    let ebusyInjected = false;
    vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      if (!ebusyInjected && String(oldPath) === staged1) {
        ebusyInjected = true;
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return realRename(oldPath, newPath);
    });

    await replaceSkillDirAtomic(staged1, dest);
    expect(ebusyInjected).toBe(true);
    expect(await fs.readFile(path.join(dest, "ver.txt"), "utf8")).toBe("v2");

    vi.restoreAllMocks();
    const staged2 = path.join(base, "my-skill.tmp-2");
    await fs.mkdir(staged2, { recursive: true });
    await fs.writeFile(path.join(staged2, "ver.txt"), "v3");

    const realRename2 = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      if (String(oldPath) === staged2) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return realRename2(oldPath, newPath);
    });

    await expect(replaceSkillDirAtomic(staged2, dest)).rejects.toThrow("EIO");
    // 旧目录 v2 已回滚完好保留
    expect(await fs.readFile(path.join(dest, "ver.txt"), "utf8")).toBe("v2");
  });
});
