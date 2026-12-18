/**
 * Round 25 (Batch 26) 回归测试：
 * - P2-1: uploadSkillsInternal 保留 .flowship-action.json 中的 order 与 requiresCompanyEnv
 * - P2-2: uploadSkillsInternal non-fast-forward 重试 restage 全部失败时显式中止并保留顶层 error
 * - P2-3: team-skill-states.ts 剥离 UTF-8 BOM + 损坏备份走 renameWithRetry
 * - P2-4: app-rules.ts scanRulesDir 跳过隐藏文件、大小写不匹配后缀及非法规则名
 * - P3-1: team-library.ts gitLabIdentityCache 挂 globalThis 跨 chunk/resetModules 复用
 * - P3-2: team-library.ts listTeamActions 大小写不敏感匹配 SKILL.md 且校验 isFile()
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deleteAppRule,
  listAppRules,
  readAppRuleContent,
} from "@/lib/server/app-rules";
import {
  listTeamActions,
  syncTeamLibrary,
  uploadSkillsToTeamLibrary,
} from "@/lib/server/team-library";
import {
  readTeamSkillStates,
  readTeamSkillStatesForSync,
  teamSkillStatesPath,
} from "@/lib/server/team-skill-states";
import { setupTeamLibraryE2E } from "./helpers/team-library-e2e";

const execFileAsync = promisify(execFile);
const T = 60_000;

const git = async (args: string[], cwd: string): Promise<string> =>
  (await execFileAsync("git", args, { cwd })).stdout.trim();

const skillMd = (name: string): string =>
  `---\nname: ${name}\ndescription: ${name} desc\n---\n\n# ${name}\n`;

describe("Round 25 Batch 26 fixes", () => {
  const prevDataDir = process.env.FLOWSHIP_DATA_DIR;
  const tempDirs: string[] = [];

  const mkTempDataDir = async (prefix: string): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    process.env.FLOWSHIP_DATA_DIR = dir;
    return dir;
  };

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevDataDir === undefined) {
      delete process.env.FLOWSHIP_DATA_DIR;
    } else {
      process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it(
    "P2-1: uploadSkillsToTeamLibrary 保留 .flowship-action.json 的 order 与 requiresCompanyEnv",
    async () => {
      const env = await setupTeamLibraryE2E({
        prefix: "fe-r25-p21",
        token: "tok-r25-p21",
        users: {
          "tok-r25-p21": {
            id: 201,
            username: "r25user",
            name: "R25 User",
            email: "r25@example.com",
          },
        },
        seedFiles: { "README.md": "seed\n" },
      });
      try {
        expect((await syncTeamLibrary()).ok).toBe(true);

        await env.writeAppSkill("ordered-env-skill", {
          "SKILL.md": skillMd("ordered-env-skill"),
          ".flowship-action.json": JSON.stringify(
            {
              label: "环境敏感推进",
              order: 2,
              output: "summary.md",
              placeholder: "请输入补充说明",
              requiresKnowledge: true,
              requiresCompanyEnv: true,
              exportedAt: 1700000000000,
            },
            null,
            2,
          ),
        });

        const up = await uploadSkillsToTeamLibrary(["ordered-env-skill"], "qa");
        expect(up.ok).toBe(true);

        const uploadedMetaRaw = await fs.readFile(
          path.join(
            env.repoDir,
            "skills",
            "qa",
            "ordered-env-skill",
            ".flowship-action.json",
          ),
          "utf-8",
        );
        const uploadedMeta = JSON.parse(uploadedMetaRaw) as Record<
          string,
          unknown
        >;
        expect(uploadedMeta.label).toBe("环境敏感推进");
        expect(uploadedMeta.order).toBe(2);
        expect(uploadedMeta.requiresCompanyEnv).toBe(true);
        expect(uploadedMeta.requiresKnowledge).toBe(true);
        expect(uploadedMeta.output).toBe("summary.md");
        expect(uploadedMeta.placeholder).toBe("请输入补充说明");
      } finally {
        await env.cleanup();
      }
    },
    T,
  );

  it(
    "P2-2: non-fast-forward 重试 restage 全部失败时显式中止并保留顶层 error 与单条原因",
    async () => {
      const env = await setupTeamLibraryE2E({
        prefix: "fe-r25-p22",
        token: "tok-r25-p22",
        users: {
          "tok-r25-p22": {
            id: 202,
            username: "r25race",
            name: "R25 Race",
            email: "r25race@example.com",
          },
        },
        seedFiles: { "README.md": "seed\n" },
      });
      const competitorDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "fe-r25-p22-peer-"),
      );
      tempDirs.push(competitorDir);

      try {
        expect((await syncTeamLibrary()).ok).toBe(true);
        const remoteUrl = await git(
          ["config", "--get", "remote.origin.url"],
          env.repoDir,
        );

        await env.writeAppSkill("race-skill", {
          "SKILL.md": skillMd("race-skill"),
        });

        // 在首次 stageAll 落盘 .flowship-owner.json 时，模拟同事抢先往远端 dev 分类推同名 skill，
        // 触发首次 push non-fast-forward → fetch+reset → restage 跨分类冲突全部失败。
        const origWriteFile = fs.writeFile.bind(fs);
        let injectedRace = false;
        const writeSpy = vi
          .spyOn(fs, "writeFile")
          .mockImplementation(async (...args) => {
            const target = String(args[0]);
            const result = await origWriteFile(...args);
            if (
              !injectedRace &&
              target.endsWith(
                path.join("skills", "qa", "race-skill", ".flowship-owner.json"),
              )
            ) {
              injectedRace = true;
              const peerRepo = path.join(competitorDir, "clone");
              await git(["clone", "--branch", "main", remoteUrl, peerRepo], competitorDir);
              await git(["config", "user.name", "Peer Dev"], peerRepo);
              await git(["config", "user.email", "peer@example.com"], peerRepo);
              const peerSkillDir = path.join(peerRepo, "skills", "dev", "race-skill");
              await fs.mkdir(peerSkillDir, { recursive: true });
              await origWriteFile(
                path.join(peerSkillDir, "SKILL.md"),
                skillMd("race-skill"),
                "utf-8",
              );
              await git(["add", "-A"], peerRepo);
              await git(["commit", "-m", "peer add race-skill in dev"], peerRepo);
              await git(["push", "origin", "HEAD:main"], peerRepo);
            }
            return result;
          });

        let up: Awaited<ReturnType<typeof uploadSkillsToTeamLibrary>>;
        try {
          up = await uploadSkillsToTeamLibrary(["race-skill"], "qa");
        } finally {
          writeSpy.mockRestore();
        }

        expect(injectedRace).toBe(true);
        expect(up.ok).toBe(false);
        expect(up.error).toContain("全部 skill 准备失败");
        expect(up.results).toHaveLength(1);
        expect(up.results[0]?.ok).toBe(false);
        expect(up.results[0]?.error).toContain("库里已有同名 skill");
      } finally {
        await env.cleanup();
      }
    },
    T,
  );

  it("P2-3: team-skill-states.ts 剥离 UTF-8 BOM 且损坏备份走 renameWithRetry", async () => {
    const dir = await mkTempDataDir("fe-r25-p23-");
    const statesPath = teamSkillStatesPath();
    await fs.mkdir(path.dirname(statesPath), { recursive: true });

    // 1. UTF-8 BOM 前缀应正常解析且不触发损坏备份
    await fs.writeFile(
      statesPath,
      `\uFEFF${JSON.stringify({ "bom-skill": "disabled" })}\n`,
      "utf-8",
    );
    expect(await readTeamSkillStates()).toEqual({ "bom-skill": "disabled" });
    const syncBom = await readTeamSkillStatesForSync();
    expect(syncBom).toEqual({
      states: { "bom-skill": "disabled" },
      trusted: true,
    });
    const afterBomFiles = await fs.readdir(path.dirname(statesPath));
    expect(afterBomFiles.some((f) => f.includes(".corrupt-"))).toBe(false);

    // 2. 损坏 JSON 备份在瞬时 EPERM 下重试成功
    await fs.writeFile(statesPath, "{broken-json", "utf-8");
    const origRename = fs.rename.bind(fs);
    let renameCalls = 0;
    const renameSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        renameCalls += 1;
        if (renameCalls === 1) {
          throw Object.assign(new Error("EPERM: simulated Windows lock"), {
            code: "EPERM",
          });
        }
        return origRename(oldPath, newPath);
      });

    const syncCorrupt = await readTeamSkillStatesForSync();
    renameSpy.mockRestore();

    expect(syncCorrupt).toEqual({ states: {}, trusted: false });
    expect(renameCalls).toBe(2);
    const afterCorruptFiles = await fs.readdir(path.join(dir, "team-library"));
    expect(afterCorruptFiles.some((f) => f.startsWith("skill-states.json.corrupt-"))).toBe(
      true,
    );
  });

  it("P2-4: listAppRules 过滤隐藏文件/非小写后缀/非法名，且列出项均可读可删", async () => {
    const dir = await mkTempDataDir("fe-r25-p24-");
    const rulesDir = path.join(dir, "rules");
    await fs.mkdir(rulesDir, { recursive: true });

    await fs.writeFile(path.join(rulesDir, ".hidden.mdc"), "secret rule\n", "utf-8");
    await fs.writeFile(path.join(rulesDir, "bad name!.mdc"), "invalid name\n", "utf-8");
    await fs.writeFile(path.join(rulesDir, "Upper.MDC"), "upper ext\n", "utf-8");
    await fs.writeFile(path.join(rulesDir, "valid-rule.mdc"), "第一行有效规则\n", "utf-8");
    await fs.writeFile(path.join(rulesDir, "中文规则_1.mdc"), "中文规则正文\n", "utf-8");

    const listed = await listAppRules();
    expect(listed.map((r) => r.name).sort()).toEqual(["valid-rule", "中文规则_1"].sort());

    for (const entry of listed) {
      const content = await readAppRuleContent(entry.name);
      expect(content).not.toBeNull();
      expect(await deleteAppRule(entry.name)).toBeNull();
    }
    expect(await listAppRules()).toEqual([]);
  });

  it(
    "P3-1: gitLabIdentityCache 挂 globalThis，跨模块重载复用缓存不重复请求 /api/v4/user",
    async () => {
      const cacheKey = "__flowshipTeamLibIdentityCacheV1__";
      const g = globalThis as unknown as Record<string, unknown>;
      const prevCache = g[cacheKey];
      delete g[cacheKey];

      const env = await setupTeamLibraryE2E({
        prefix: "fe-r25-p31",
        token: "tok-r25-p31",
        users: {
          "tok-r25-p31": {
            id: 203,
            username: "r25cache",
            name: "R25 Cache",
            email: "r25cache@example.com",
          },
        },
        seedFiles: { "README.md": "seed\n" },
      });
      try {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const mod1 = await import("@/lib/server/team-library");
        const p1 = await mod1.getTeamUploadPermissions();
        expect(p1.ok).toBe(true);
        const firstCalls = fetchSpy.mock.calls.length;
        expect(firstCalls).toBe(1);
        expect(g[cacheKey]).toBeDefined();

        // 模拟 Next.js 不同 route chunk / HMR 重新加载模块：应复用 globalThis 上的同一缓存
        vi.resetModules();
        const mod2 = await import("@/lib/server/team-library");
        const p2 = await mod2.getTeamUploadPermissions();
        expect(p2.ok).toBe(true);
        expect(fetchSpy.mock.calls.length).toBe(firstCalls);
      } finally {
        if (prevCache === undefined) {
          delete g[cacheKey];
        } else {
          g[cacheKey] = prevCache;
        }
        await env.cleanup();
      }
    },
    T,
  );

  it("P3-2: listTeamActions 大小写不敏感识别 skill.md 且忽略目录型同名占位项", async () => {
    const dir = await mkTempDataDir("fe-r25-p32-");
    const repoDir = path.join(dir, "team-library", "repo");

    // 1. 小写 skill.md + 合法 .flowship-action.json → 应被识别
    const lowerDir = path.join(repoDir, "skills", "qa", "lower-skill");
    await fs.mkdir(lowerDir, { recursive: true });
    await fs.writeFile(path.join(lowerDir, "skill.md"), skillMd("lower-skill"), "utf-8");
    await fs.writeFile(
      path.join(lowerDir, ".flowship-action.json"),
      JSON.stringify({ label: "小写 Skill 推进", exportedAt: 1700000000000 }),
      "utf-8",
    );

    // 2. SKILL.md 是目录而非普通文件 → 应跳过
    const dirTrap = path.join(repoDir, "skills", "qa", "dir-trap");
    await fs.mkdir(path.join(dirTrap, "SKILL.md"), { recursive: true });
    await fs.writeFile(
      path.join(dirTrap, ".flowship-action.json"),
      JSON.stringify({ label: "目录陷阱", exportedAt: 1700000000000 }),
      "utf-8",
    );

    // 3. .flowship-action.json 是目录而非普通文件 → 应跳过
    const metaDirTrap = path.join(repoDir, "skills", "qa", "meta-dir-trap");
    await fs.mkdir(path.join(metaDirTrap, ".flowship-action.json"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(metaDirTrap, "SKILL.md"),
      skillMd("meta-dir-trap"),
      "utf-8",
    );

    const actions = await listTeamActions();
    expect(actions.map((a) => a.skillName)).toEqual(["lower-skill"]);
    expect(actions[0]?.label).toBe("小写 Skill 推进");
  });
});
