/**
 * Round 26 (Batch 27) 回归测试：
 * - P2-1: team-skill-authors.ts 传 -c core.quotepath=false + 按路径边界大小写不敏感匹配 SKILL.md
 * - P2-2: team-skill-authors.ts git log 瞬态失败不污染缓存 + 缓存键含 repoDir
 * - P2-3: team-library-secret-scan.ts 同行（含注释行）多连接串扫描，占位符前置不掩盖真实口令
 * - P2-4: 4 个 team-library POST 路由校验 JSON 普通对象（防 null 触发 500）+ upload 部分失败透传 pendingReview/mrUrl
 * - P3-1: team-library-ownership.ts 使用 locale 无关 toLowerCase()
 * - P3-2: POST /api/team-library/upload 拦截全空白 skillNames 返回 400
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/team-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/team-library")>();
  return {
    ...actual,
    uploadSkillsToTeamLibrary: vi.fn(),
    installTeamSkill: vi.fn(),
    uninstallTeamSkill: vi.fn(),
    deleteFromTeamLibrary: vi.fn(),
  };
});

import { POST as deletePost } from "@/app/api/team-library/delete/route";
import { POST as installPost } from "@/app/api/team-library/install/route";
import { POST as uninstallPost } from "@/app/api/team-library/uninstall/route";
import { POST as uploadPost } from "@/app/api/team-library/upload/route";
import { uploadSkillsToTeamLibrary } from "@/lib/server/team-library";
import { decideSharedSkillUpdate } from "@/lib/server/team-library-ownership";
import { scanSensitiveFiles } from "@/lib/server/team-library-secret-scan";
import {
  __resetTeamSkillAuthorsForTest,
  getTeamSkillAuthorIdentities,
  parseAuthorIdentityIndexFromGitLog,
} from "@/lib/server/team-skill-authors";

const makeJsonReq = (body: unknown): Request =>
  ({
    json: async () => body,
  }) as unknown as Request;

describe("Round 26 Batch 27 fixes", () => {
  beforeEach(() => {
    __resetTeamSkillAuthorsForTest();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("P2-1: parseAuthorIdentityIndexFromGitLog 支持中文目录名与大小写 skill.md，排除 MY_SKILL.md 与根目录 SKILL.md", () => {
    const stdout = [
      "\u0001张三\u0002zhangsan@example.com",
      "skills/frontend/代码审查/SKILL.md",
      "skills/qa/lower-case/skill.md",
      "skills/frontend/foo/MY_SKILL.md",
      "SKILL.md",
    ].join("\n");

    const index = parseAuthorIdentityIndexFromGitLog(stdout);
    expect(index).toEqual({
      "skills/frontend/代码审查": {
        name: "张三",
        email: "zhangsan@example.com",
      },
      "skills/qa/lower-case": {
        name: "张三",
        email: "zhangsan@example.com",
      },
    });
  });

  it("P2-1 & P2-2: getTeamSkillAuthorIdentities 传 core.quotepath=false、失败不毒化缓存且按 repoDir 隔离", async () => {
    const capturedLogArgs: string[][] = [];
    let logCallsForA = 0;

    const fakeGit = async (
      repoDir: string,
      args: string[],
    ): Promise<string | null> => {
      if (args[0] === "rev-parse") return "deadbeef1234";
      capturedLogArgs.push(args);
      if (repoDir.endsWith("/repo-a")) {
        logCallsForA += 1;
        // 首次瞬态失败 → 返回 null，不能写入缓存
        if (logCallsForA === 1) return null;
        return "\u0001Alice\u0002alice@example.com\nskills/qa/中文技能/SKILL.md\n";
      }
      return "\u0001Bob\u0002bob@example.com\nskills/qa/other/SKILL.md\n";
    };

    // 1. 首次失败返回空表
    const first = await getTeamSkillAuthorIdentities("/tmp/repo-a", fakeGit);
    expect(first).toEqual({});
    expect(capturedLogArgs[0]?.slice(0, 3)).toEqual([
      "-c",
      "core.quotepath=false",
      "log",
    ]);

    // 2. 同 HEAD 再次调用应重试并成功缓存
    const second = await getTeamSkillAuthorIdentities("/tmp/repo-a", fakeGit);
    expect(second).toEqual({
      "skills/qa/中文技能": { name: "Alice", email: "alice@example.com" },
    });
    expect(logCallsForA).toBe(2);

    // 3. 第三次同 repoDir + 同 HEAD 命中缓存，不再调 git log
    const third = await getTeamSkillAuthorIdentities("/tmp/repo-a", fakeGit);
    expect(third).toEqual(second);
    expect(logCallsForA).toBe(2);

    // 4. 不同 repoDir 即使同 HEAD 也不串用缓存
    const otherRepo = await getTeamSkillAuthorIdentities("/tmp/repo-b", fakeGit);
    expect(otherRepo).toEqual({
      "skills/qa/other": { name: "Bob", email: "bob@example.com" },
    });
  });

  it("P2-3: scanSensitiveFiles 同行（含注释行）占位连接串前置不掩盖真实连接串，且多条真实连接串全检出", () => {
    const sep = `:${"//"}`;
    const placeholderConn = `postgres${sep}u:<password>@db-local/app`;
    const realConn1 = `postgres${sep}admin:RealPass99@db-prod/app`;
    const realConn2 = `rediss${sep}:RedisSecret88@cache-prod:6379/0`;

    const hits = scanSensitiveFiles([
      {
        path: "skills/qa/demo/SKILL.md",
        content: [
          `| 示例 | ${placeholderConn} | 线上 | ${realConn1} |`,
          `# ${placeholderConn} ${realConn1} ${realConn2} ${realConn1}`,
        ].join("\n"),
      },
    ]);

    const connHits = hits.filter((h) => h.kind === "connection-string");
    expect(connHits).toEqual([
      {
        file: "skills/qa/demo/SKILL.md",
        line: 1,
        kind: "connection-string",
        snippet: "连接串口令 Rea***",
      },
      {
        file: "skills/qa/demo/SKILL.md",
        line: 2,
        kind: "connection-string",
        snippet: "连接串口令 Rea***",
      },
      {
        file: "skills/qa/demo/SKILL.md",
        line: 2,
        kind: "connection-string",
        snippet: "连接串口令 Red***",
      },
    ]);
  });

  it("P2-4: 4 个 team-library POST 路由对 null / [] / 标量请求体返回 400 而非 500", async () => {
    const routes = [uploadPost, installPost, uninstallPost, deletePost];
    const invalidBodies: unknown[] = [null, [], "str", 123];

    for (const handler of routes) {
      for (const body of invalidBodies) {
        const res = await handler(makeJsonReq(body));
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error?: string };
        expect(json.error).toContain("JSON 对象");
      }
    }
  });

  it("P2-4 & P3-2: upload 路由拦截空白 skillNames 返回 400，且部分失败已建 MR 时 409 透传 pendingReview/mrUrl", async () => {
    const blankOnlyRes = await uploadPost(
      makeJsonReq({ skillNames: ["   "], category: "qa" }),
    );
    expect(blankOnlyRes.status).toBe(400);

    const mixedBlankRes = await uploadPost(
      makeJsonReq({ skillNames: ["valid-skill", ""], category: "qa" }),
    );
    expect(mixedBlankRes.status).toBe(400);

    const fakeMrUrl = "mr-pending-42";
    vi.mocked(uploadSkillsToTeamLibrary).mockResolvedValueOnce({
      ok: false,
      error: "部分 skill 准备失败",
      results: [
        { name: "ok-skill", ok: true },
        { name: "bad-skill", ok: false, error: "conflict" },
      ],
      pendingReview: true,
      mrUrl: fakeMrUrl,
    });

    const partialMrRes = await uploadPost(
      makeJsonReq({ skillNames: ["ok-skill", "bad-skill"], category: "qa" }),
    );
    expect(partialMrRes.status).toBe(409);
    const partialJson = (await partialMrRes.json()) as Record<string, unknown>;
    expect(partialJson.ok).toBe(false);
    expect(partialJson.pendingReview).toBe(true);
    expect(partialJson.mrUrl).toBe(fakeMrUrl);
  });

  it("P3-1: team-library-ownership 归一化不依赖 locale（不调用 toLocaleLowerCase）", () => {
    const localeSpy = vi.spyOn(String.prototype, "toLocaleLowerCase");

    const ownerMatch = decideSharedSkillUpdate({
      exists: true,
      owner: {
        schemaVersion: 1,
        gitlabHost: "GITLAB.INTERNAL.TEST",
        gitlabUserId: 7,
        gitlabUsername: "alice",
        displayName: "Alice",
      },
      currentUser: {
        host: "gitlab.internal.test",
        userId: 7,
        username: "alice",
        name: "Alice",
        emails: ["ALICE.ID@EXAMPLE.COM"],
      },
    });
    expect(ownerMatch).toEqual({ allowed: true, source: "owner-file" });

    const legacyMatch = decideSharedSkillUpdate({
      exists: true,
      owner: null,
      legacyAuthor: "Alice",
      legacyAuthorEmail: "alice.id@example.com",
      currentUser: {
        host: "gitlab.internal.test",
        userId: 7,
        username: "alice",
        name: "Alice",
        emails: ["ALICE.ID@EXAMPLE.COM"],
      },
    });
    expect(legacyMatch).toEqual({ allowed: true, source: "legacy-author" });
    expect(localeSpy).not.toHaveBeenCalled();
  });
});
