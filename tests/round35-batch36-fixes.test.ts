import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPollingController } from "@/lib/polling-controller";
import { withApiErrorHandler } from "@/lib/server/api-handler";

const makeUrl = (scheme: string, host: string, pathname = ""): string =>
  `${scheme}://${host}${pathname}`;

const hashedRecordPath = (dataDir: string, serverName: string): string =>
  path.join(
    dataDir,
    "mcp-oauth",
    `${createHash("sha256").update(serverName, "utf8").digest("hex")}.json`,
  );

describe("Round 35 / Batch 36 · MCP OAuth 2.1 与通用底座审计回归", () => {
  let tmpDir: string;
  const origDataDir = process.env.FLOWSHIP_DATA_DIR;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r35-"));
    process.env.FLOWSHIP_DATA_DIR = tmpDir;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (origDataDir === undefined) {
      delete process.env.FLOWSHIP_DATA_DIR;
    } else {
      process.env.FLOWSHIP_DATA_DIR = origDataDir;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("[P2-1] headless background token refresh failure does not overwrite active interactive OAuth state/codeVerifier/authorizationUrl", async () => {
    vi.resetModules();

    const serverName = "feishu-project";
    const serverUrl = makeUrl("https", "mcp.example.test", "/v1");
    const oauthDir = path.join(tmpDir, "mcp-oauth");
    await fs.mkdir(oauthDir, { recursive: true });

    const initialRecord = {
      serverName,
      serverUrl,
      tokens: {
        access_token: "expired-access",
        refresh_token: "revoked-refresh",
        token_type: "Bearer",
        expires_in: 60,
      },
      // 已过期
      obtainedAt: Date.now() - 300_000,
      // 模拟用户正在浏览器中进行交互式 OAuth
      state: "interactive-browser-state",
      stateCreatedAt: Date.now(),
      codeVerifier: "interactive-pkce-verifier",
      authorizationUrl: makeUrl("https", "auth.example.test", "/authorize?state=interactive"),
    };

    const filePath = hashedRecordPath(tmpDir, serverName);
    await fs.writeFile(filePath, JSON.stringify(initialRecord, null, 2), "utf-8");

    // 模拟 @modelcontextprotocol/sdk 的 auth() 在 refresh 失败后继续走完整授权流
    vi.doMock("@modelcontextprotocol/sdk/client/auth.js", () => ({
      auth: vi.fn(
        async (provider: {
          state: () => Promise<string>;
          saveCodeVerifier: (v: string) => Promise<void>;
          redirectToAuthorization: (u: URL) => Promise<void>;
          invalidateCredentials?: (scope: string) => Promise<void>;
        }) => {
          await provider.state();
          await provider.saveCodeVerifier("headless-rogue-verifier");
          await provider.redirectToAuthorization(
            new URL(makeUrl("https", "auth.example.test", "/authorize?state=headless")),
          );
          await provider.invalidateCredentials?.("verifier");
          return "REDIRECT";
        },
      ),
    }));

    const { enrichMcpServersWithOAuth } = await import("@/lib/server/mcp-oauth");

    const enriched = await enrichMcpServersWithOAuth({
      [serverName]: { url: serverUrl },
    });

    // 后台续期失败不注入过期 token
    expect(enriched[serverName]).toEqual({ url: serverUrl });

    // 磁盘上正在进行中的交互式授权态完好无损
    const after = JSON.parse(await fs.readFile(filePath, "utf-8")) as typeof initialRecord;
    expect(after.state).toBe(initialRecord.state);
    expect(after.stateCreatedAt).toBe(initialRecord.stateCreatedAt);
    expect(after.codeVerifier).toBe(initialRecord.codeVerifier);
    expect(after.authorizationUrl).toBe(initialRecord.authorizationUrl);

    vi.doUnmock("@modelcontextprotocol/sdk/client/auth.js");
  });

  it("[P2-2] unlocked readRecord migrates legacy file inside withServerLock and does not overwrite concurrent new record", async () => {
    vi.resetModules();

    const serverName = "legacy-mcp";
    const oldUrl = makeUrl("https", "old.example.test", "/mcp");
    const newUrl = makeUrl("https", "new.example.test", "/mcp");
    const oauthDir = path.join(tmpDir, "mcp-oauth");
    await fs.mkdir(oauthDir, { recursive: true });

    const legacyPath = path.join(oauthDir, `${serverName}.json`);
    const hashedPath = hashedRecordPath(tmpDir, serverName);

    // 仅存在旧命名文件
    await fs.writeFile(
      legacyPath,
      JSON.stringify({
        serverName,
        serverUrl: oldUrl,
        tokens: {
          access_token: "legacy-token",
          token_type: "Bearer",
        },
      }),
      "utf-8",
    );

    vi.doMock("@modelcontextprotocol/sdk/client/auth.js", () => ({
      auth: vi.fn(
        async (provider: {
          state: () => Promise<string>;
          saveCodeVerifier: (v: string) => Promise<void>;
          redirectToAuthorization: (u: URL) => Promise<void>;
        }) => {
          const s = await provider.state();
          await provider.saveCodeVerifier("fresh-verifier");
          await provider.redirectToAuthorization(
            new URL(makeUrl("https", "auth.example.test", `/authorize?state=${s}`)),
          );
          return "REDIRECT";
        },
      ),
    }));

    const { evaluateMcpOAuthStatuses, startMcpOAuth } = await import(
      "@/lib/server/mcp-oauth"
    );

    // 拦截 fetch 避免真实外网探测
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 401 }),
    );

    // 并发触发：锁外只读（evaluateMcpOAuthStatuses）与持锁写入（startMcpOAuth 改绑新 URL）
    const [statusResult, authUrl] = await Promise.all([
      evaluateMcpOAuthStatuses({ [serverName]: { url: oldUrl } }),
      startMcpOAuth(serverName, newUrl),
    ]);

    expect(statusResult[serverName]).toBeDefined();
    expect(authUrl).toContain("auth.example.test");

    // 无论调度先后，最终磁盘记录都不应被旧文件的 oldUrl/legacy-token 回写覆盖
    const finalRec = JSON.parse(await fs.readFile(hashedPath, "utf-8")) as {
      serverUrl: string;
      state?: string;
      tokens?: { access_token?: string };
    };
    expect(finalRec.serverUrl).toBe(newUrl);
    expect(finalRec.state).toBeTruthy();
    expect(finalRec.tokens).toBeUndefined();

    vi.doUnmock("@modelcontextprotocol/sdk/client/auth.js");
  });

  it("[P2-3] withApiErrorHandler rejects non-integer status, preserves 4xx business code, and hides 5xx internal errno code", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. 非整数状态码（400.5 / NaN）降级为 500，不再抛出 RangeError
    const nonIntHandler = withApiErrorHandler(async () => {
      const err = Object.assign(new Error("weird status"), { status: 400.5 });
      throw err;
    }, "test-non-int");
    const nonIntRes = await nonIntHandler();
    expect(nonIntRes.status).toBe(500);
    expect(await nonIntRes.json()).toEqual({ error: "internal_error" });

    // 2. 4xx 保留业务 code
    const clientErrHandler = withApiErrorHandler(async () => {
      const err = Object.assign(new Error("参数不合法"), {
        httpStatus: 422,
        code: "E_INVALID_PARAM",
      });
      throw err;
    }, "test-4xx");
    const clientRes = await clientErrHandler();
    expect(clientRes.status).toBe(422);
    expect(await clientRes.json()).toEqual({
      error: "参数不合法",
      code: "E_INVALID_PARAM",
    });

    // 3. 5xx 绝不透传 Node 原生 errno code（如 ENOENT）
    const serverErrHandler = withApiErrorHandler(async () => {
      const err = Object.assign(new Error("ENOENT: no such file /secret/path"), {
        code: "ENOENT",
      });
      throw err;
    }, "test-5xx");
    const serverRes = await serverErrHandler();
    expect(serverRes.status).toBe(500);
    expect(await serverRes.json()).toEqual({ error: "internal_error" });

    expect(errSpy).toHaveBeenCalledTimes(3);
  });

  it("[P2-4] createPollingController guards NaN interval, isolates throwing onError, and resets inFlight across stop/restart via generation", async () => {
    vi.useFakeTimers();

    // 1. NaN / Infinity 间隔不得启动 1ms 死循环定时器
    const nanCb = vi.fn();
    const nanCtrl = createPollingController({
      intervalMs: Number.NaN,
      callback: nanCb,
      pauseWhenHidden: false,
    });
    nanCtrl.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(nanCb).not.toHaveBeenCalled();
    nanCtrl.dispose();

    // 2. onError 自身抛错不会导致 unhandled rejection 或中断后续轮询
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let attempt = 0;
      const errCtrl = createPollingController({
        intervalMs: 50,
        immediate: true,
        pauseWhenHidden: false,
        callback: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error("async boom");
        },
        onError: () => {
          throw new Error("onError exploded");
        },
      });
      errCtrl.start();
      await vi.advanceTimersByTimeAsync(60);
      expect(attempt).toBe(2);
      expect(unhandled).toEqual([]);
      errCtrl.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 3. stop() 后立即 start({ immediate: true }) 不被旧周期慢请求卡住，且旧请求完成不破坏新周期的 inFlight 锁
    const resolvers: Array<() => void> = [];
    let calls = 0;
    const genCtrl = createPollingController({
      intervalMs: 100,
      immediate: true,
      pauseWhenHidden: false,
      callback: () => {
        calls += 1;
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    genCtrl.start();
    expect(calls).toBe(1); // 第 1 周期请求挂起中

    genCtrl.stop();
    genCtrl.start();
    expect(calls).toBe(2); // 第 2 周期立即触发，未被第 1 周期阻塞

    // 旧周期第 1 个请求结束，不应清除第 2 周期的 inFlight 锁
    resolvers[0]();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(110);
    expect(calls).toBe(2); // 第 2 周期仍在 inFlight，tick 被正确防重入跳过

    // 第 2 周期请求完成后，下一次 tick 恢复正常触发
    resolvers[1]();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(110);
    expect(calls).toBe(3);

    genCtrl.dispose();
  });

  it("[P3-1] probeOAuthRequired cancels response body and isLocalUrl handles uppercase, *.localhost, and 127.0.0.0/8", async () => {
    vi.resetModules();
    const { evaluateMcpOAuthStatuses, isLocalUrl } = await import(
      "@/lib/server/mcp-oauth"
    );

    // 1. isLocalUrl 大小写、*.localhost 与 127.0.0.0/8 判定
    expect(isLocalUrl(makeUrl("http", "LOCALHOST:3000", "/mcp"))).toBe(true);
    expect(isLocalUrl(makeUrl("http", "app.LOCALHOST:8080", "/mcp"))).toBe(true);
    expect(isLocalUrl(makeUrl("http", "127.0.0.2:9000", "/mcp"))).toBe(true);
    expect(isLocalUrl(makeUrl("http", "127.255.255.1:9000", "/mcp"))).toBe(true);
    expect(isLocalUrl(makeUrl("http", "MY-MAC.LOCAL:3000", "/mcp"))).toBe(true);
    expect(isLocalUrl(makeUrl("https", "mcp.example.test", "/v1"))).toBe(false);

    // 2. probeOAuthRequired 释放底层连接（调用 res.body.cancel()）
    const cancelSpy = vi.fn(async () => undefined);
    const fakeResponse = {
      status: 401,
      body: { cancel: cancelSpy },
    } as unknown as Response;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(fakeResponse);

    const statuses = await evaluateMcpOAuthStatuses({
      localSubdomain: { url: makeUrl("http", "dev.LOCALHOST:3000", "/mcp") },
      localLoopback: { url: makeUrl("http", "127.0.0.2:8080", "/mcp") },
      remoteOAuth: { url: makeUrl("https", "mcp.example.test", "/v1") },
    });

    // 本地地址不发网络探测
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(statuses.localSubdomain).toBeUndefined();
    expect(statuses.localLoopback).toBeUndefined();
    expect(statuses.remoteOAuth).toEqual({
      authorized: false,
      hasRefresh: false,
      needsOAuth: true,
    });
  });
});
