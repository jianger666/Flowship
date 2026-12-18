import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";

import { createHookHarness } from "./helpers/react-hook-stub";

type ExecFileCb = (
  err: (Error & { stdout?: string; stderr?: string }) | null,
  res?: { stdout: string; stderr: string },
) => void;

const execFileMock = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: ExecFileCb,
    ) => {
      cb(null, { stdout: "", stderr: "" });
    },
  ),
);

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
  spawn: vi.fn(),
  default: { execFile: execFileMock, spawn: vi.fn() },
}));

const readEffectiveMcpServersMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/cursor-config", () => ({
  readEffectiveMcpServers: readEffectiveMcpServersMock,
}));

const startMcpOAuthServerMock = vi.hoisted(() => vi.fn());
const clearMcpOAuthServerMock = vi.hoisted(() => vi.fn());
const completeMcpOAuthMock = vi.hoisted(() => vi.fn());
const parseOAuthStateMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/server/mcp-oauth", () => ({
  startMcpOAuth: startMcpOAuthServerMock,
  clearMcpOAuth: clearMcpOAuthServerMock,
  completeMcpOAuth: completeMcpOAuthMock,
  parseOAuthState: parseOAuthStateMock,
}));

const fetchMcpOAuthStatusesClientMock = vi.hoisted(() => vi.fn());
const startMcpOAuthClientMock = vi.hoisted(() => vi.fn());
const revokeMcpOAuthClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/task-store", () => ({
  fetchMcpOAuthStatuses: fetchMcpOAuthStatusesClientMock,
  startMcpOAuth: startMcpOAuthClientMock,
  revokeMcpOAuth: revokeMcpOAuthClientMock,
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  LARK_CLI_BINARY_USER,
  LSOF_TIMEOUT_MS,
  __clearBinaryUsersForTest,
  __killOrphansInReposForTest,
  collectSubtree,
  getProcessCwds,
  registerBinaryUser,
} from "@/lib/server/kill-orphans";
import {
  startInstall,
  uninstallFeishuTools,
} from "@/lib/server/feishu-cli";
import { POST as feishuCliPost } from "@/app/api/system/feishu-cli/route";
import { GET as oauthCallbackGet } from "@/app/api/mcp-oauth/callback/route";
import { POST as oauthStartPost } from "@/app/api/mcp-oauth/start/route";
import { POST as oauthRevokePost } from "@/app/api/mcp-oauth/revoke/route";
import { useMcpOAuth } from "@/hooks/use-mcp-oauth";

const makeLocalUrl = (pathname: string, query = ""): string => {
  const u = new URL("http://localhost");
  u.port = "8876";
  u.pathname = pathname;
  if (query) u.search = query;
  return u.toString();
};

const makeOrigin = (host: string, port?: string): string => {
  const u = new URL("http://localhost");
  u.hostname = host;
  if (port) u.port = port;
  return u.origin;
};

describe("Batch 21 P2-1: feishu-cli 安装/卸载互斥与非对象 JSON body 校验", () => {
  let tmpRoot: string;
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-b21-feishu-"));
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
    const g = globalThis as unknown as {
      __feishuCliInstall?: { running: boolean; log: string[] };
      __feishuCliUninstalling?: boolean;
      __feishuCliLogins?: Map<string, unknown>;
      __feishuCliLoginChildren?: Map<string, unknown>;
      __feishuCliLoginPrep?: Map<string, unknown>;
    };
    g.__feishuCliInstall = { running: false, log: [] };
    g.__feishuCliUninstalling = false;
    g.__feishuCliLogins = new Map();
    g.__feishuCliLoginChildren = new Map();
    g.__feishuCliLoginPrep = new Map();
    __clearBinaryUsersForTest();
  });

  afterEach(async () => {
    __clearBinaryUsersForTest();
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("POST /api/system/feishu-cli 收到 JSON null / 数组 / 基础类型时返回 400", async () => {
    for (const payload of ["null", "[]", '"install"', "123"]) {
      const res = await feishuCliPost(
        new Request(makeLocalUrl("/api/system/feishu-cli"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
        }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain("JSON 对象");
    }
  });

  it("uninstallFeishuTools 进行中时并发 startInstall 返回 false，二次卸载抛冲突错误", async () => {
    let releaseSuspend!: () => void;
    const suspendEntered = new Promise<void>((resolve) => {
      registerBinaryUser(LARK_CLI_BINARY_USER, {
        suspend: async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseSuspend = done;
          });
          return ["test-consumer"];
        },
        resume: async () => {},
      });
    });

    const firstUninstall = uninstallFeishuTools({ win: true });
    await suspendEntered;

    // 卸载窗口内：禁止启动安装、禁止二次卸载
    expect(startInstall()).toBe(false);
    await expect(uninstallFeishuTools({ win: true })).rejects.toThrow("卸载进行中");

    releaseSuspend();
    await firstUninstall;

    // 卸载结束后锁已释放，再次卸载不会报「卸载进行中」
    __clearBinaryUsersForTest();
    await expect(uninstallFeishuTools({ win: false })).resolves.toBeUndefined();
  });
});

describe("Batch 21 P2-2: collectSubtree 防环保护", () => {
  it("含自环、互环与菱形路径时有限步返回去重后的子树 pid", () => {
    const childrenMap = new Map<number, number[]>([
      [10, [10, 20, 30]],
      [20, [10, 40]],
      [30, [40, 30]],
      [40, [20, 50]],
    ]);
    const subtree = collectSubtree(10, childrenMap);
    expect([...subtree].sort((a, b) => a - b)).toEqual([10, 20, 30, 40, 50]);
    expect(subtree.length).toBe(5);
  });
});

describe("Batch 21 P2-3: kill-orphans 改用 execFile、过滤非法 pid 且 ps 受超时保护", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("getProcessCwds 传入空数组或全非法 pid 时不调用 execFile", async () => {
    expect((await getProcessCwds([])).size).toBe(0);
    expect((await getProcessCwds([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])).size).toBe(0);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("getProcessCwds 仅保留合法正整数 pid，并经 execFile 调用 lsof -n -P", async () => {
    execFileMock.mockImplementationOnce(
      (_file: string, _args: readonly string[], _opts: unknown, cb: ExecFileCb) => {
        cb(null, { stdout: "p123\nn/tmp/a\np456\nn/tmp/b\n", stderr: "" });
      },
    );
    const map = await getProcessCwds([123, -5, 0, 456, 3.14]);
    expect(map.get(123)).toBe("/tmp/a");
    expect(map.get(456)).toBe("/tmp/b");
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execFileMock.mock.calls[0]!;
    expect(file).toBe("lsof");
    expect(args).toEqual(["-n", "-P", "-a", "-d", "cwd", "-Fpn", "-p", "123,456"]);
    expect(opts).toMatchObject({ timeout: LSOF_TIMEOUT_MS, killSignal: "SIGKILL" });
  });

  it.skipIf(process.platform === "win32")(
    "listProcesses 通过 execFile 调用 ps 并附带超时与 SIGKILL 配置",
    async () => {
      execFileMock.mockImplementationOnce(
        (_file: string, _args: readonly string[], _opts: unknown, cb: ExecFileCb) => {
          cb(null, { stdout: "", stderr: "" });
        },
      );
      await __killOrphansInReposForTest(["/tmp/flowship-b21-nonexistent"]);
      expect(execFileMock).toHaveBeenCalledTimes(1);
      const [file, args, opts] = execFileMock.mock.calls[0]!;
      expect(file).toBe("ps");
      expect(args).toEqual(["-axww", "-o", "pid=,ppid=,command="]);
      expect(opts).toMatchObject({ timeout: LSOF_TIMEOUT_MS, killSignal: "SIGKILL" });
    },
  );
});

describe("Batch 21 P2-4 & P3-1: mcp-oauth callback 安全头与 start/revoke 健壮性", () => {
  beforeEach(() => {
    readEffectiveMcpServersMock.mockReset();
    startMcpOAuthServerMock.mockReset();
    clearMcpOAuthServerMock.mockReset();
  });

  it("callback 响应包含 no-store / no-referrer 头，脚本使用 window.location.origin", async () => {
    const res = await oauthCallbackGet(
      new Request(makeLocalUrl("/api/mcp-oauth/callback", "?error=access_denied")),
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    const html = await res.text();
    expect(html).toContain("window.location.origin");
    expect(html).not.toContain(', "*")');
  });

  it("start 对原型链键名 __proto__ / constructor 返回 404，readEffectiveMcpServers 抛错返回 500 JSON", async () => {
    readEffectiveMcpServersMock.mockResolvedValue({});
    for (const badName of ["__proto__", "constructor", "toString"]) {
      const res = await oauthStartPost(
        new Request(makeLocalUrl("/api/mcp-oauth/start"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ serverName: badName }),
        }),
      );
      expect(res.status).toBe(404);
      const data = (await res.json()) as { ok: boolean; error: string };
      expect(data.ok).toBe(false);
    }

    readEffectiveMcpServersMock.mockRejectedValueOnce(new Error("disk broken"));
    const errRes = await oauthStartPost(
      new Request(makeLocalUrl("/api/mcp-oauth/start"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverName: "feishu" }),
      }),
    );
    expect(errRes.status).toBe(500);
    const errBody = (await errRes.json()) as { ok: boolean; error: string };
    expect(errBody).toEqual({ ok: false, error: "disk broken" });
  });

  it("revoke 在 clearMcpOAuth 抛错时返回 500 JSON { ok: false, error }", async () => {
    clearMcpOAuthServerMock.mockRejectedValueOnce(new Error("unlink failed"));
    const res = await oauthRevokePost(
      new Request(makeLocalUrl("/api/mcp-oauth/revoke"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverName: "feishu" }),
      }),
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body).toEqual({ ok: false, error: "unlink failed" });
  });
});

describe("Batch 21 P2-4 & P3-2: useMcpOAuth 同源消息过滤与同步防重入", () => {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  let prevWindow: unknown;

  beforeEach(() => {
    listeners.clear();
    fetchMcpOAuthStatusesClientMock.mockReset().mockResolvedValue({});
    startMcpOAuthClientMock.mockReset();
    revokeMcpOAuthClientMock.mockReset();

    prevWindow = (globalThis as { window?: unknown }).window;
    const localOrigin = makeOrigin("localhost", "8876");
    (globalThis as { window?: unknown }).window = {
      location: { origin: localOrigin },
      open: vi.fn(),
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
  });

  afterEach(() => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it("忽略跨源 MessageEvent，仅同源 mcp-oauth 消息触发刷新", () => {
    const h = createHookHarness({ memoCallbacks: true });
    h.render(() => useMcpOAuth());
    h.flushEffects();

    // 首次挂载刷新 1 次
    expect(fetchMcpOAuthStatusesClientMock).toHaveBeenCalledTimes(1);

    const msgListeners = [...(listeners.get("message") ?? [])];
    expect(msgListeners.length).toBe(1);

    // 跨源消息应被忽略
    msgListeners[0]!({
      origin: makeOrigin("evil.example"),
      data: { type: "mcp-oauth", ok: true },
    });
    expect(fetchMcpOAuthStatusesClientMock).toHaveBeenCalledTimes(1);

    // 同源消息触发刷新
    msgListeners[0]!({
      origin: makeOrigin("localhost", "8876"),
      data: { type: "mcp-oauth", ok: true },
    });
    expect(fetchMcpOAuthStatusesClientMock).toHaveBeenCalledTimes(2);

    h.unmount();
  });

  it("同一渲染帧内连续两次调用 authorize / revoke 仅发出一次请求", async () => {
    let resolveStart!: (v: { alreadyAuthorized: boolean }) => void;
    startMcpOAuthClientMock.mockImplementation(
      () =>
        new Promise<{ alreadyAuthorized: boolean }>((resolve) => {
          resolveStart = resolve;
        }),
    );

    const h = createHookHarness({ memoCallbacks: true });
    const api = h.render(() => useMcpOAuth());
    h.flushEffects();

    const p1 = api.authorize("feishu");
    const p2 = api.authorize("feishu");
    expect(startMcpOAuthClientMock).toHaveBeenCalledTimes(1);

    resolveStart({ alreadyAuthorized: true });
    await Promise.all([p1, p2]);

    // 完成后释放闸，revoke 同样防重入
    let resolveRevoke!: () => void;
    revokeMcpOAuthClientMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRevoke = resolve;
        }),
    );
    const r1 = api.revoke("feishu");
    const r2 = api.revoke("feishu");
    expect(revokeMcpOAuthClientMock).toHaveBeenCalledTimes(1);

    resolveRevoke();
    await Promise.all([r1, r2]);
    h.unmount();
  });
});
