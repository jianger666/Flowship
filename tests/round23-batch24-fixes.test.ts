import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = path.join(os.tmpdir(), `fe-round23-batch24-${Date.now()}`);
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

let writeAtomicHook: ((filePath: string) => Promise<void>) | null = null;
let deriveHostImpl: ((repoPath: string) => Promise<string | null>) | null = null;

vi.mock("@/lib/server/data-root", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/data-root")>();
  return {
    ...actual,
    writePrivateFileAtomic: vi.fn(async (filePath: string, content: string) => {
      if (writeAtomicHook) await writeAtomicHook(filePath);
      return actual.writePrivateFileAtomic(filePath, content);
    }),
  };
});

vi.mock("@/lib/server/submit-mr-guard", () => ({
  deriveHostFromRepo: vi.fn(async (repoPath: string) => {
    if (deriveHostImpl) return deriveHostImpl(repoPath);
    return null;
  }),
}));

vi.mock("@/lib/server/git-token-env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/git-token-env")>();
  return {
    ...actual,
    syncGitTokenEnv: vi.fn(),
  };
});

vi.mock("@/lib/server/gitlab-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/gitlab-host")>();
  return {
    ...actual,
    pinTrustedGitHostFromSettings: vi.fn(async () => null),
  };
});

vi.mock("@/lib/server/mr-inbox-scanner", () => ({
  invalidateMrInboxCache: vi.fn(),
}));

vi.mock("@/lib/server/agent-shell", () => ({
  applyAgentShellPreference: vi.fn(async () => undefined),
}));

import { PUT } from "@/app/api/settings/route";
import {
  companyEnvFilePath,
  syncCompanyEnvFileFromSettings,
} from "@/lib/server/company-env-fs";
import { resolveEffectiveGitHost } from "@/lib/server/gitlab-host";
import {
  stripHostInjectedEnv,
  stripReportFlagsFromNodeOptions,
} from "@/lib/server/host-env";
import { settingsFilePath } from "@/lib/server/settings-fs";
import { deriveHostFromRepo } from "@/lib/server/submit-mr-guard";

const SETTINGS_URL = ["http", "://localhost/api/settings"].join("");

const baseConfig = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiKey: "sk-round23-test-key-0001",
  defaultModel: { id: "composer-2" },
  repos: [{ name: "web", path: "/repo/web" }],
  ...overrides,
});

beforeEach(async () => {
  writeAtomicHook = null;
  deriveHostImpl = null;
  vi.mocked(deriveHostFromRepo).mockClear();
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
  await fs.mkdir(TMP_ROOT, { recursive: true });
});

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Round 23 Batch 24 — P2-1: syncCompanyEnvFileFromSettings 纳入 withSettingsWriteLock", () => {
  it("与 PUT /api/settings 并发执行时串行化，不会把旧版 v1 回写覆盖新版 v2 company-env.json", async () => {
    await fs.writeFile(
      settingsFilePath(),
      JSON.stringify(
        baseConfig({
          companyEnv: {
            custom: [{ name: "env-v1", content: "stale-v1-value" }],
          },
        }),
      ),
      "utf-8",
    );

    let syncPausedResolve!: () => void;
    let releaseSync!: () => void;
    const syncPaused = new Promise<void>((r) => {
      syncPausedResolve = r;
    });
    const syncGate = new Promise<void>((r) => {
      releaseSync = r;
    });

    let interceptedOnce = false;
    writeAtomicHook = async (filePath: string) => {
      if (!interceptedOnce && path.basename(filePath) === "company-env.json") {
        interceptedOnce = true;
        syncPausedResolve();
        await syncGate;
      }
    };

    const syncPromise = syncCompanyEnvFileFromSettings();
    await syncPaused;

    const putPromise = PUT(
      new Request(SETTINGS_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          baseConfig({
            companyEnv: {
              custom: [{ name: "env-v2", content: "fresh-v2-value" }],
            },
          }),
        ),
      }),
    );

    // 放行 syncCompanyEnvFileFromSettings 后，PUT 再拿到锁并落盘 v2
    releaseSync();
    await syncPromise;
    const putRes = await putPromise;
    expect(putRes.status).toBe(200);

    const finalContent = await fs.readFile(companyEnvFilePath(), "utf-8");
    expect(finalContent).toContain("fresh-v2-value");
    expect(finalContent).not.toContain("stale-v1-value");
  });
});

describe("Round 23 Batch 24 — P2-2: stripReportFlagsFromNodeOptions 空格分隔 --report-directory", () => {
  it("剥离空格分隔的 --report-directory 及带引号路径，同时兼容等号连写与布尔旗标", () => {
    expect(
      stripReportFlagsFromNodeOptions(
        '--report-directory "/tmp/my dir" --max-old-space-size=4096',
      ),
    ).toBe("--max-old-space-size=4096");

    expect(
      stripReportFlagsFromNodeOptions(
        "--report-directory=/tmp/dir --report-on-fatalerror",
      ),
    ).toBe("");

    expect(
      stripReportFlagsFromNodeOptions(
        "--report-directory /tmp/plain --report-uncaught-exception --trace-warnings",
      ),
    ).toBe("--trace-warnings");

    // 下一项以 `-` 开头时，不误吞后面的选项
    expect(
      stripReportFlagsFromNodeOptions(
        "--report-directory --max-old-space-size=4096",
      ),
    ).toBe("--max-old-space-size=4096");
  });
});

describe("Round 23 Batch 24 — P2-3: stripHostInjectedEnv 大小写不敏感清洗", () => {
  it("清洗不同大小写的宿主变量、node_env=production 与 node_options 报告旗标，保留非 production NODE_ENV", () => {
    const cleaned = stripHostInjectedEnv({
      port: "8876",
      Port: "8877",
      Electron_Run_As_Node: "1",
      flowship_data_dir: "/tmp/flowship",
      node_env: "production",
      node_options:
        '--report-directory "/tmp/my dir" --report-on-fatalerror --max-old-space-size=2048',
      PATH: "/usr/bin",
    });

    expect(cleaned.port).toBeUndefined();
    expect(cleaned.Port).toBeUndefined();
    expect(cleaned.Electron_Run_As_Node).toBeUndefined();
    expect(cleaned.flowship_data_dir).toBeUndefined();
    expect(cleaned.node_env).toBeUndefined();
    expect(cleaned.node_options).toBe("--max-old-space-size=2048");
    expect(cleaned.PATH).toBe("/usr/bin");

    // node_env: "test" 保持原样；node_options 全被剔除后删除该键
    const keptTest = stripHostInjectedEnv({
      node_env: "test",
      node_options: "--report-on-fatalerror",
    });
    expect(keptTest.node_env).toBe("test");
    expect("node_options" in keptTest).toBe(false);
  });
});

describe("Round 23 Batch 24 — P3-1: resolveEffectiveGitHost 路径归一排除与并发推导", () => {
  it("excludeRepoPaths 带尾斜杠或非规范路径时仍能正确排除对应仓库", async () => {
    deriveHostImpl = async (repoPath: string) =>
      repoPath.includes("scripts") ? "other.gitlab.internal" : "git.company.internal";

    const host = await resolveEffectiveGitHost(
      ["/workspace/app-a/", "/workspace/scripts/../scripts"],
      ["/workspace/scripts/"],
    );

    expect(host).toBe("git.company.internal");
    expect(deriveHostFromRepo).toHaveBeenCalledTimes(1);
    expect(deriveHostFromRepo).toHaveBeenCalledWith("/workspace/app-a/");
  });

  it("多仓推导并发执行（非串行等待）并按 pickUnifiedGitHost 归并结果", async () => {
    let bothStartedResolve!: () => void;
    const bothStarted = new Promise<void>((r) => {
      bothStartedResolve = r;
    });
    let inFlight = 0;

    deriveHostImpl = async (repoPath: string) => {
      inFlight += 1;
      if (inFlight === 2) bothStartedResolve();
      await bothStarted;
      return repoPath.endsWith("a") ? "GIT.COMPANY.INTERNAL." : "git.company.internal:443";
    };

    const host = await resolveEffectiveGitHost(["/workspace/a", "/workspace/b"]);
    expect(host).toBe("git.company.internal");
    expect(deriveHostFromRepo).toHaveBeenCalledTimes(2);
  });
});
