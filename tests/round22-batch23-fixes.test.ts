import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = path.join(os.tmpdir(), `fe-round22-batch23-${Date.now()}`);
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

let pinHook: ((settings: Record<string, unknown>) => Promise<void>) | null = null;

vi.mock("@/lib/server/git-token-env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/git-token-env")>();
  return {
    ...actual,
    syncGitTokenEnv: vi.fn(),
  };
});

vi.mock("@/lib/server/gitlab-host", () => ({
  pinTrustedGitHostFromSettings: vi.fn(async (settings: Record<string, unknown>) => {
    if (pinHook) await pinHook(settings);
  }),
}));

vi.mock("@/lib/server/mr-inbox-scanner", () => ({
  invalidateMrInboxCache: vi.fn(),
}));

vi.mock("@/lib/server/agent-shell", () => ({
  applyAgentShellPreference: vi.fn(async () => undefined),
}));

import { GET as getFullSettings } from "@/app/api/settings/full/route";
import { PATCH, PUT } from "@/app/api/settings/route";
import {
  REDACTED_API_KEY,
  REDACTED_COMPANY_ENV,
  REDACTED_MCP_SECRET,
  redactSecretsInText,
} from "@/lib/server/event-secret-redact";
import { settingsFilePath } from "@/lib/server/settings-fs";

const SETTINGS_URL = ["http", "://localhost/api/settings"].join("");

const makeUrl = (scheme: string, rest: string): string => [scheme, "://", rest].join("");

const baseConfig = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiKey: "sk-round22-test-key-0001",
  defaultModel: { id: "composer-2" },
  repos: [{ name: "web", path: "/repo/web" }],
  ...overrides,
});

const sendSettings = (method: "PUT" | "PATCH", body: unknown): Promise<Response> =>
  (method === "PUT" ? PUT : PATCH)(
    new Request(SETTINGS_URL, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

beforeEach(async () => {
  pinHook = null;
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
  await fs.mkdir(TMP_ROOT, { recursive: true });
});

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Round 22 Batch 23 — P2-1: GET /api/settings/full 响应头防缓存", () => {
  it("missing / ok / error 三个分支都返回 Cache-Control: no-store 与 Pragma: no-cache", async () => {
    // missing
    const resMissing = await getFullSettings();
    expect(resMissing.status).toBe(200);
    expect(resMissing.headers.get("cache-control")).toBe("no-store");
    expect(resMissing.headers.get("pragma")).toBe("no-cache");

    // ok
    await fs.writeFile(settingsFilePath(), JSON.stringify(baseConfig()), "utf-8");
    const resOk = await getFullSettings();
    expect(resOk.status).toBe(200);
    expect(resOk.headers.get("cache-control")).toBe("no-store");
    expect(resOk.headers.get("pragma")).toBe("no-cache");

    // error (corrupt JSON)
    await fs.writeFile(settingsFilePath(), "{broken-json", "utf-8");
    const resErr = await getFullSettings();
    expect(resErr.status).toBe(500);
    expect(resErr.headers.get("cache-control")).toBe("no-store");
    expect(resErr.headers.get("pragma")).toBe("no-cache");
  });
});

describe("Round 22 Batch 23 — P2-2: companyEnv 与 customProviders[].baseUrl 中的 URL 凭据脱敏", () => {
  it("脱敏 companyEnv 的 DSN 密码、httpApis query token 与 customProviders[].baseUrl userinfo 密码", async () => {
    const pgPass = "PgDsnSecret99!";
    const apiToken = "ApiQuerySecret88";
    const gwPass = "GatewayPass77!";

    const pgDsn = makeUrl("postgres", `app_user:${encodeURIComponent(pgPass)}@db.internal:5432/prod`);
    const apiUrl = makeUrl("https", `api.internal/v1/items?token=${apiToken}&page=1`);
    const providerBaseUrl = makeUrl("https", `gw_user:${encodeURIComponent(gwPass)}@llm.internal/v1`);

    await fs.writeFile(
      settingsFilePath(),
      JSON.stringify(
        baseConfig({
          companyEnv: {
            pg: [{ name: "main", url: pgDsn }],
            httpApis: [{ name: "orders", url: apiUrl }],
          },
          customProviders: [
            { id: "legacy-gw", name: "Legacy GW", baseUrl: providerBaseUrl, apiKey: "" },
          ],
        }),
      ),
      "utf-8",
    );

    const out1 = redactSecretsInText(`connect ${pgPass} via ${pgDsn}`);
    expect(out1).not.toContain(pgPass);
    expect(out1).not.toContain(encodeURIComponent(pgPass));
    expect(out1).toContain(REDACTED_COMPANY_ENV);
    expect(out1).toContain("db.internal:5432/prod");

    const out2 = redactSecretsInText(`GET ${apiUrl}`);
    expect(out2).not.toContain(apiToken);
    expect(out2).toContain(REDACTED_COMPANY_ENV);
    expect(out2).toContain("api.internal/v1/items");

    const out3 = redactSecretsInText(`proxy ${gwPass} at ${providerBaseUrl}`);
    expect(out3).not.toContain(gwPass);
    expect(out3).not.toContain(encodeURIComponent(gwPass));
    expect(out3).toContain(REDACTED_API_KEY);
    expect(out3).toContain("llm.internal/v1");
  });
});

describe("Round 22 Batch 23 — P2-3: MCP args 中含空格的 -u / --proxy-user 密码脱敏", () => {
  it("curl 形态 MCP server 的 -u / --proxy-user 下一项含空格时整段按 user:password 提取密码", async () => {
    const userPass = "my secret pass 123";
    const proxyPass = "proxy secret 456";

    await fs.writeFile(
      settingsFilePath(),
      JSON.stringify(
        baseConfig({
          mcpServers: {
            fetcher: {
              command: "curl",
              args: [
                "-u",
                `admin:${userPass}`,
                "--proxy-user",
                `proxyu:${proxyPass}`,
                "--silent",
              ],
            },
          },
        }),
      ),
      "utf-8",
    );

    const out = redactSecretsInText(`auth admin:${userPass} and proxyu:${proxyPass}`);
    expect(out).not.toContain(userPass);
    expect(out).not.toContain(proxyPass);
    expect(out).toBe(`auth admin:${REDACTED_MCP_SECRET} and proxyu:${REDACTED_MCP_SECRET}`);
  });
});

describe("Round 22 Batch 23 — P2-4: 并发 PUT/PATCH 时 company-env.json 不会被慢请求用旧值覆写", () => {
  it("先发请求卡在 pinTrustedGitHostFromSettings 后恢复，最终 company-env.json 仍与最新 config.json 一致", async () => {
    await fs.writeFile(settingsFilePath(), JSON.stringify(baseConfig()), "utf-8");

    let releaseFirst!: () => void;
    let firstEnteredResolve!: () => void;
    const firstEntered = new Promise<void>((r) => {
      firstEnteredResolve = r;
    });
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    let calls = 0;
    pinHook = async () => {
      calls += 1;
      if (calls === 1) {
        firstEnteredResolve();
        await firstGate;
      }
    };

    const reqA = sendSettings(
      "PUT",
      baseConfig({
        gitToken: "glpat-concurrent-test-token-a",
        companyEnv: {
          custom: [{ name: "env-a", content: "old-value-from-A" }],
        },
      }),
    );

    await firstEntered;

    const resB = await sendSettings("PATCH", {
      patch: {
        gitToken: "glpat-concurrent-test-token-b",
        companyEnv: {
          custom: [{ name: "env-b", content: "new-value-from-B" }],
        },
      },
    });
    expect(resB.status).toBe(200);

    releaseFirst();
    const resA = await reqA;
    expect(resA.status).toBe(200);

    const companyEnvRaw = await fs.readFile(path.join(TMP_ROOT, "company-env.json"), "utf-8");
    expect(companyEnvRaw).toContain("new-value-from-B");
    expect(companyEnvRaw).not.toContain("old-value-from-A");
  });
});

describe("Round 22 Batch 23 — P3-1: config.json 损坏时带 UNC 仓库的 PUT/PATCH 返回 500 settings_unreadable", () => {
  it("PUT 与 PATCH 均透传给 settings-fs 返回 500 settings_unreadable，而非误报 400", async () => {
    await fs.writeFile(settingsFilePath(), "{corrupted-json", "utf-8");
    const uncRepo = { name: "legacy-share", path: "//legacy.example/share/repo" };

    const putRes = await sendSettings("PUT", baseConfig({ repos: [uncRepo] }));
    expect(putRes.status).toBe(500);
    const putBody = (await putRes.json()) as { error?: string };
    expect(putBody.error).toBe("settings_unreadable");

    const patchRes = await sendSettings("PATCH", { patch: { repos: [uncRepo] } });
    expect(patchRes.status).toBe(500);
    const patchBody = (await patchRes.json()) as { error?: string };
    expect(patchBody.error).toBe("settings_unreadable");
  });
});
