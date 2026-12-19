/**
 * prompts/action-dev.md 直推联调的 git 流程契约（review #10）
 *
 * 任务工作区是 `git worktree`、与用户主仓共享分支 refs：在里面 `git checkout -B "$DEV" "origin/$DEV"`
 * 会把用户主仓同名本地 dev 分支一并重置成 origin、并在主仓留下「已暂存的反向 diff」，随手 commit 就会
 * 把同事已合入 dev 的提交回滚掉。所以直推必须走 detached HEAD：
 *   fetch → checkout --detach origin/$DEV → merge --no-ff $FEATURE → push origin HEAD:refs/heads/$DEV → checkout $FEATURE
 *
 * 这里是 prompt 文本契约（agent 照文本执行、文本一改回去就是回归）+ 用真 git 在 worktree 里跑一遍
 * 文本里的命令序列，证明它确实不会动主仓的本地 dev 分支。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

const PROMPTS_DIR = path.join(process.cwd(), "prompts");
const read = (name: string): string => readFileSync(path.join(PROMPTS_DIR, name), "utf8");

/** 抽出所有 ``` 围栏代码块（带语言标记的首行去掉） */
const fencedBlocks = (text: string): string[] => {
  const blocks: string[] = [];
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) blocks.push(m[1]);
  return blocks;
};

const dev = read("action-dev.md");
const devBlocks = fencedBlocks(dev);

/** 「流程 A」直推脚本块 / push 块 */
const directScript = devBlocks.find((b) => b.includes('git merge --no-ff "$FEATURE"'));
const directPush = devBlocks.find((b) => b.includes("git push origin") && b.includes("pushed origin/$DEV"));

describe("action-dev.md 直推：detached HEAD、不碰本地 dev 分支（review #10）", () => {
  it("找得到直推脚本块与 push 块（文档结构没被改乱）", () => {
    expect(directScript).toBeDefined();
    expect(directPush).toBeDefined();
  });

  it("直推脚本：fetch → checkout --detach origin/$DEV → merge feature，且 detach 在 merge 之前", () => {
    const s = directScript!;
    const iFetch = s.indexOf('git fetch origin "$DEV"');
    const iDetach = s.indexOf('git checkout --detach "origin/$DEV"');
    const iMerge = s.indexOf('git merge --no-ff "$FEATURE"');
    expect(iFetch).toBeGreaterThanOrEqual(0);
    expect(iDetach).toBeGreaterThan(iFetch);
    expect(iMerge).toBeGreaterThan(iDetach);
  });

  it("所有代码块里没有任何会创建 / 重置 / 移动本地 $DEV 分支的命令", () => {
    const mutating = /git\s+(?:checkout\s+-[Bb]|branch\s+-[fFmM]|reset\b|update-ref\b)[^\n]*\$\{?DEV\b/;
    for (const block of devBlocks) {
      expect(block).not.toMatch(mutating);
      // 旧写法的两个特征串
      expect(block).not.toContain('checkout -B "$DEV"');
      expect(block).not.toContain('"$DEV":"$DEV"');
    }
  });

  it("正文里提到 `checkout -B \"$DEV\"` 的每一行都是在「禁止」它（铁律 / 反例 / 注释）", () => {
    const lines = dev.split("\n").filter((l) => l.includes('checkout -B "$DEV"'));
    expect(lines.length).toBeGreaterThan(0); // 铁律 + 反例 + 脚本注释至少要讲清为什么不能
    for (const l of lines) {
      expect(l).toMatch(/不许|不要|绝不|❌|⚠️|不能/);
    }
  });

  it("push 块：push 的是 HEAD、目标写全名 refs/heads/$DEV，之后 checkout 回 $FEATURE", () => {
    const p = directPush!;
    expect(p).toContain('git push origin HEAD:"refs/heads/$DEV"');
    expect(p).not.toMatch(/--force|\s-f\s|--force-with-lease/);
    // push 被拒与成功两条路径都要回 feature（至少 2 次 checkout "$FEATURE"）
    expect(p.match(/git checkout "\$FEATURE"/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    // HEAD_SHA 要在切回 feature 之前取（否则取到的是 feature 的 sha）
    expect(p.indexOf("HEAD_SHA=$(git rev-parse HEAD)")).toBeLessThan(
      p.lastIndexOf('git checkout "$FEATURE"'),
    );
  });

  it("冲突处理：直推 AI 解 = 解标记 → add → commit → push HEAD:refs/heads/$DEV → 回 $FEATURE；不再说「本地 dev 分支」", () => {
    const line = dev.split("\n").find((l) => l.includes("直推模式 + 选 AI 解"));
    expect(line).toBeDefined();
    const iCommit = line!.indexOf("git commit --no-edit");
    const iPush = line!.indexOf('git push origin HEAD:"refs/heads/$DEV"');
    const iBack = line!.indexOf('git checkout "$FEATURE"');
    expect(iCommit).toBeGreaterThan(0);
    expect(iPush).toBeGreaterThan(iCommit);
    expect(iBack).toBeGreaterThan(iPush);
    expect(line).toContain("detached HEAD");
    expect(line).not.toContain('"$DEV":"$DEV"');
    // 不能再让 agent「已在本地 dev 分支上」操作（提到「别新建本地 dev 分支」是禁止语境、允许）
    expect(line).not.toContain("已在本地 dev 分支");
    expect(line).toContain("别新建本地 dev 分支");
    // 选自己解：abort → 回 feature
    const manual = dev.split("\n").find((l) => l.includes("选自己解"));
    expect(manual).toContain("git merge --abort");
    expect(manual).toContain('git checkout "$FEATURE"');
  });

  it("不引入 `&&` 命令链（PowerShell 5.x 不支持）：代码块里没有、正文里也没有 git … && git …", () => {
    for (const block of devBlocks) expect(block).not.toContain("&&");
    expect(dev).not.toMatch(/git[^\n`]*&&\s*git/);
  });

  it("提 PR 模式的 __conflict 一次性分支保持原样（agent 自建的 feature__conflict、不是用户的 dev 分支）", () => {
    expect(dev).toContain('git checkout -B "${FEATURE}__conflict" "origin/$DEV"');
  });

  it("全部 prompts/*.md：凡 `checkout -B` 只允许落在 agent 自建的 __conflict 分支上、或出现在禁止语境里", () => {
    for (const f of readdirSync(PROMPTS_DIR).filter((n) => n.endsWith(".md"))) {
      const text = read(f);
      for (const line of text.split("\n")) {
        // 只看「checkout -B <目标>」这种带目标的用法；纯文字提到 `checkout -B`（后面直接是反引号）不算
        const m = line.match(/checkout\s+-B\s+("[^"]+"|[^\s`]+)/);
        if (!m) continue;
        const ok =
          /CONFLICT|__conflict/.test(m[1]) || /不许|不要|绝不|❌|不能/.test(line);
        expect(ok, `${f}: ${line.trim()}`).toBe(true);
      }
    }
  });

  it("action-ship-conflict.md（从 action-ship.md 拆出的按需解冲突手册）的 `checkout -B \"$CONFLICT\"` 目标确实是 ${FEATURE}__conflict（一次性、可重置）", () => {
    const shipConflict = read("action-ship-conflict.md");
    expect(shipConflict).toContain('CONFLICT="${FEATURE}__conflict"');
    expect(shipConflict).toContain('git checkout -B "$CONFLICT" "origin/$TARGET"');
  });

  it("运行时 [DEV_PUSH_MODE] 指令（task-prompts.ts）与 prompt 一致：不再叫 agent「切本地 dev」", () => {
    const src = readFileSync(path.join(process.cwd(), "src/lib/server/task-prompts.ts"), "utf8");
    expect(src).not.toContain("本地基于 origin/dev 切 dev");
    expect(src).not.toContain("在本地 dev 上 AI 智能解");
    expect(src).toContain("git checkout --detach origin/<dev>");
  });
});

describe("按 prompt 里的命令序列在真 worktree 里跑一遍：主仓本地 dev 分支纹丝不动", () => {
  const ROOT = mkdtempSync(path.join(os.tmpdir(), "fs-dev-prompt-"));
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

  /** origin(bare) + 主仓 clone（用户的主仓、本地 develop 停在旧提交）+ 同事后来推到 origin/develop 的新提交 + 任务 worktree */
  const setup = (name: string) => {
    const base = path.join(ROOT, name);
    const origin = path.join(base, "origin.git");
    const main = path.join(base, "main");
    const colleague = path.join(base, "colleague");
    const wt = path.join(base, "task-wt");
    execFileSync("git", ["init", "--bare", "-b", "develop", origin], { stdio: "pipe" });
    execFileSync("git", ["clone", origin, main], { stdio: "pipe" });
    git(main, "symbolic-ref", "HEAD", "refs/heads/develop");
    writeFileSync(path.join(main, "base.txt"), "base\n");
    git(main, "add", "-A");
    git(main, "commit", "-m", "base");
    git(main, "push", "-u", "origin", "develop");
    // 用户主仓本地 develop 停在 base；同事随后向 origin/develop 推了一个新提交
    execFileSync("git", ["clone", origin, colleague], { stdio: "pipe" });
    git(colleague, "checkout", "develop");
    writeFileSync(path.join(colleague, "colleague.txt"), "from colleague\n");
    git(colleague, "add", "-A");
    git(colleague, "commit", "-m", "colleague work");
    git(colleague, "push", "origin", "develop");
    // 任务 worktree：feature 分支（从 base 起）+ 一个 feature 提交
    git(main, "worktree", "add", "-b", "feature/x", wt, "develop");
    writeFileSync(path.join(wt, "feature.txt"), "feature work\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-m", "feature work");
    return { origin, main, wt };
  };

  it("detached 流程：origin/develop 带上 feature、主仓本地 develop / index / 工作区都没变、worktree 回到 feature", () => {
    const { origin, main, wt } = setup("detach-ok");
    const localDevBefore = git(main, "rev-parse", "develop");
    const statusBefore = git(main, "status", "--porcelain");

    // —— 以下就是 action-dev.md 流程 A 的命令序列（DEV / FEATURE 取值同文档）——
    const DEV = "develop";
    const FEATURE = git(wt, "branch", "--show-current"); // 与 action-dev.md 一致（不用 rev-parse --abbrev-ref，见文末同名标签用例）
    expect(FEATURE).toBe("feature/x");
    git(wt, "fetch", "origin", DEV);
    git(wt, "checkout", "--detach", `origin/${DEV}`);
    git(wt, "merge", "--no-ff", FEATURE, "-m", `merge ${FEATURE} into ${DEV}（联调）`);
    git(wt, "push", "origin", `HEAD:refs/heads/${DEV}`);
    const headSha = git(wt, "rev-parse", "HEAD");
    git(wt, "checkout", FEATURE);

    // 远程 develop = 同事提交 + feature 合入（merge commit）
    expect(git(origin, "rev-parse", DEV)).toBe(headSha);
    const files = git(origin, "ls-tree", "-r", "--name-only", DEV).split("\n");
    expect(files).toEqual(expect.arrayContaining(["base.txt", "colleague.txt", "feature.txt"]));
    // worktree 回到 feature 分支（不是 detached）
    expect(git(wt, "branch", "--show-current")).toBe(FEATURE);
    // 主仓：本地 develop 没被重置、没有「已暂存的反向 diff」
    expect(git(main, "rev-parse", "develop")).toBe(localDevBefore);
    expect(git(main, "status", "--porcelain")).toBe(statusBefore);
    expect(git(main, "diff", "--cached", "--stat")).toBe("");
  });

  it("对照（旧写法）：主仓正检出 develop 时，worktree 里 checkout -B develop origin/develop 会重置共享的 develop 并让主仓出现反向暂存 diff", () => {
    const { main, wt } = setup("legacy-bad");
    // 用户主仓就停在 develop 上（最常见）、本地 develop 比 origin 旧
    git(main, "checkout", "develop");
    expect(git(main, "status", "--porcelain")).toBe("");
    git(wt, "fetch", "origin", "develop");
    let accepted = true;
    try {
      git(wt, "checkout", "-B", "develop", "origin/develop");
    } catch {
      // 较新的 git 可能直接拒绝「分支已在别处检出」——那旧写法就是失败而不是破坏，下面无需再断言
      accepted = false;
    }
    if (accepted) {
      // review #10 的现场：主仓 develop 被改写、主仓 index / 工作区还停在旧版本 → 「已暂存的 colleague.txt 删除」
      expect(git(main, "rev-parse", "develop")).toBe(git(wt, "rev-parse", "origin/develop"));
      expect(git(main, "status", "--porcelain")).toMatch(/^D\s+colleague\.txt/m);
    }
  });

  it("冲突分支：detached 上 merge 冲突 → 解 → commit → push → 回 feature；自己解则 abort → 回 feature", () => {
    const base = path.join(ROOT, "conflict");
    const origin = path.join(base, "origin.git");
    const main = path.join(base, "main");
    const colleague = path.join(base, "colleague");
    const wt = path.join(base, "task-wt");
    execFileSync("git", ["init", "--bare", "-b", "develop", origin], { stdio: "pipe" });
    execFileSync("git", ["clone", origin, main], { stdio: "pipe" });
    git(main, "symbolic-ref", "HEAD", "refs/heads/develop");
    writeFileSync(path.join(main, "shared.txt"), "base\n");
    git(main, "add", "-A");
    git(main, "commit", "-m", "base");
    git(main, "push", "-u", "origin", "develop");
    execFileSync("git", ["clone", origin, colleague], { stdio: "pipe" });
    git(colleague, "checkout", "develop");
    writeFileSync(path.join(colleague, "shared.txt"), "colleague\n");
    git(colleague, "commit", "-am", "colleague edit");
    git(colleague, "push", "origin", "develop");
    git(main, "worktree", "add", "-b", "feature/y", wt, "develop");
    writeFileSync(path.join(wt, "shared.txt"), "feature\n");
    git(wt, "commit", "-am", "feature edit");
    const localDevBefore = git(main, "rev-parse", "develop");

    git(wt, "fetch", "origin", "develop");
    git(wt, "checkout", "--detach", "origin/develop");
    expect(() => git(wt, "merge", "--no-ff", "feature/y", "-m", "merge")).toThrow();
    // 选自己解：abort + 回 feature
    git(wt, "merge", "--abort");
    git(wt, "checkout", "feature/y");
    expect(git(wt, "branch", "--show-current")).toBe("feature/y");
    expect(git(wt, "status", "--porcelain")).toBe("");

    // 选 AI 解：再来一遍、就地解冲突标记 → add → commit → push → 回 feature
    git(wt, "checkout", "--detach", "origin/develop");
    expect(() => git(wt, "merge", "--no-ff", "feature/y", "-m", "merge")).toThrow();
    writeFileSync(path.join(wt, "shared.txt"), "colleague+feature\n");
    expect(() => git(wt, "diff", "--check")).not.toThrow();
    git(wt, "add", "-A");
    git(wt, "commit", "--no-edit");
    git(wt, "push", "origin", "HEAD:refs/heads/develop");
    const pushed = git(wt, "rev-parse", "HEAD");
    git(wt, "checkout", "feature/y");

    expect(git(origin, "rev-parse", "develop")).toBe(pushed);
    expect(git(origin, "show", "develop:shared.txt")).toBe("colleague+feature");
    expect(git(wt, "branch", "--show-current")).toBe("feature/y");
    expect(git(main, "rev-parse", "develop")).toBe(localDevBefore);
  });
});

describe("提 PR 模式的 __conflict 配方（r37）：命令序列取自 prompt 本行，在真 git 里两种现场都走得通", () => {
  const ROOT = mkdtempSync(path.join(os.tmpdir(), "fs-dev-conflict-recipe-"));
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

  const recipe = dev.split("\n").find((l) => l.includes("提 PR 模式 + 选 AI 解"));

  it("配方这一行：顺序 = checkout -B → merge -m → diff --check → MERGE_HEAD 守卫 → add → commit → push -f（写全）→ HEAD_SHA → 回 feature → submit_mr", () => {
    expect(recipe).toBeDefined();
    const order = [
      'git checkout -B "${FEATURE}__conflict" "origin/$DEV"',
      'git merge --no-ff "$FEATURE" -m ',
      "git diff --check",
      "git rev-parse -q --verify MERGE_HEAD",
      "git add -A",
      "git commit --no-edit",
      'git push -f origin "${FEATURE}__conflict"',
      "HEAD_SHA=$(git rev-parse HEAD)",
      'git checkout "$FEATURE"',
      "submit_mr",
    ];
    let at = -1;
    for (const frag of order) {
      const i = recipe!.indexOf(frag, at + 1);
      expect(i, `「${frag}」要出现在上一步之后`).toBeGreaterThan(at);
      at = i;
    }
    // 没有裸 push -f：每处 `git push -f` 要么后面跟 origin，要么就是那句「别用裸 `git push -f`」的禁止语境
    const bare = [...recipe!.matchAll(/git push -f(?! origin)/g)].filter((m) => !recipe!.slice(Math.max(0, m.index - 4), m.index).includes("裸"));
    expect(bare.map((m) => m.index)).toEqual([]);
    expect(recipe).not.toContain("&&"); // PowerShell 5.x 不支持
  });

  /** origin(bare) + 同事推到 develop 的提交（可选改同一个文件）+ 任务 worktree 上 feature 的提交（可选改同一个文件） */
  const setup = (name: string, overlap: boolean) => {
    const base = path.join(ROOT, name);
    const origin = path.join(base, "origin.git");
    const main = path.join(base, "main");
    const colleague = path.join(base, "colleague");
    const wt = path.join(base, "task-wt");
    execFileSync("git", ["init", "--bare", "-b", "develop", origin], { stdio: "pipe" });
    execFileSync("git", ["clone", origin, main], { stdio: "pipe" });
    git(main, "symbolic-ref", "HEAD", "refs/heads/develop");
    writeFileSync(path.join(main, "shared.txt"), "base\n");
    git(main, "add", "-A");
    git(main, "commit", "-m", "base");
    git(main, "push", "-u", "origin", "develop");
    execFileSync("git", ["clone", origin, colleague], { stdio: "pipe" });
    git(colleague, "checkout", "develop");
    writeFileSync(path.join(colleague, overlap ? "shared.txt" : "colleague.txt"), "colleague\n");
    git(colleague, "add", "-A");
    git(colleague, "commit", "-m", "colleague edit");
    git(colleague, "push", "origin", "develop");
    git(main, "worktree", "add", "-b", "feature/z", wt, "develop");
    writeFileSync(path.join(wt, overlap ? "shared.txt" : "feature.txt"), "feature\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-m", "feature edit");
    return { origin, wt };
  };

  /** 配方里 merge 之后的收尾（守卫 → add → commit → push → HEAD_SHA → 回 feature），照 prompt 的写法 */
  const finish = (wt: string, DEV: string, FEATURE: string): string => {
    expect(() => git(wt, "diff", "--check")).not.toThrow();
    let mergeState = true;
    try {
      git(wt, "rev-parse", "-q", "--verify", "MERGE_HEAD");
    } catch {
      mergeState = false;
    }
    if (mergeState) {
      git(wt, "add", "-A");
      git(wt, "commit", "--no-edit");
    }
    git(wt, "push", "-f", "origin", `${FEATURE}__conflict`);
    const headSha = git(wt, "rev-parse", "HEAD");
    git(wt, "checkout", FEATURE);
    void DEV;
    return headSha;
  };

  it("有冲突：merge 停在冲突态（返回非 0）→ 解 → 守卫放行 → add + commit → push -f → 回 feature；feature 分支本体没动", () => {
    const { origin, wt } = setup("overlap", true);
    const DEV = "develop";
    const FEATURE = git(wt, "branch", "--show-current");
    const featureBefore = git(wt, "rev-parse", FEATURE);
    git(wt, "fetch", "origin", DEV);
    git(wt, "checkout", "-B", `${FEATURE}__conflict`, `origin/${DEV}`);
    expect(() => git(wt, "merge", "--no-ff", FEATURE, "-m", `merge ${FEATURE} into ${FEATURE}__conflict（解冲突联调）`)).toThrow();
    writeFileSync(path.join(wt, "shared.txt"), "colleague+feature\n");

    const headSha = finish(wt, DEV, FEATURE);
    expect(git(origin, "rev-parse", `${FEATURE}__conflict`)).toBe(headSha);
    expect(git(origin, "show", `${FEATURE}__conflict:shared.txt`)).toBe("colleague+feature");
    expect(git(wt, "branch", "--show-current")).toBe(FEATURE);
    expect(git(wt, "rev-parse", FEATURE)).toBe(featureBefore);
  });

  it("无重叠（GitLab 报冲突但本地能自动合完）：merge 返回 0、MERGE_HEAD 不在 → 守卫跳过 add / commit，照样 push 并取到 HEAD_SHA；没有守卫的旧写法在这里会 nothing to commit", () => {
    const { origin, wt } = setup("no-overlap", false);
    const DEV = "develop";
    const FEATURE = git(wt, "branch", "--show-current");
    git(wt, "fetch", "origin", DEV);
    git(wt, "checkout", "-B", `${FEATURE}__conflict`, `origin/${DEV}`);
    expect(() => git(wt, "merge", "--no-ff", FEATURE, "-m", `merge ${FEATURE} into ${FEATURE}__conflict（解冲突联调）`)).not.toThrow();

    // 旧写法（无守卫）：add -A 后 commit --no-edit 在这里必失败（git 把 nothing to commit 打在 stdout 上）
    git(wt, "add", "-A");
    let commitOutput = "";
    try {
      git(wt, "commit", "--no-edit");
      commitOutput = "（没有失败）";
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      commitOutput = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
    expect(commitOutput).toMatch(/nothing to commit|working tree clean/);

    // 新写法：守卫判断「不在 merge 态」→ 跳过；push / HEAD_SHA / 回 feature 照常
    const headSha = finish(wt, DEV, FEATURE);
    expect(git(origin, "rev-parse", `${FEATURE}__conflict`)).toBe(headSha);
    const files = git(origin, "ls-tree", "-r", "--name-only", `${FEATURE}__conflict`).split("\n");
    expect(files).toEqual(expect.arrayContaining(["shared.txt", "colleague.txt", "feature.txt"]));
    expect(git(wt, "branch", "--show-current")).toBe(FEATURE);
  });
});

describe("当前分支名的取法：不用 `rev-parse --abbrev-ref HEAD`（分支与标签同名时它输出 heads/xxx）", () => {
  const allPrompts = readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"));

  it("prompts/*.md 里没有任何 `$(git rev-parse --abbrev-ref …)` 取分支名的命令", () => {
    for (const name of allPrompts) {
      expect(read(name), name).not.toMatch(/\$\(\s*git\s+rev-parse\s+--abbrev-ref/);
    }
  });

  it("action-dev / action-ship 的 FEATURE / BRANCH 赋值都用 `git branch --show-current`，且紧跟 detached HEAD（空串）的判断", () => {
    for (const name of ["action-dev.md", "action-ship.md", "action-ship-conflict.md"]) {
      const text = read(name);
      const assigns = text.match(/^(?:FEATURE|BRANCH)=\$\(git [^)]*\)/gm) ?? [];
      expect(assigns.length, name).toBeGreaterThan(0);
      for (const a of assigns) expect(a, name).toContain("git branch --show-current");
      for (const m of text.matchAll(/^(FEATURE|BRANCH)=\$\(git branch --show-current\)[^\n]*\n([^\n]*)\n/gm)) {
        expect(m[2], `${name} ${m[1]}`).toContain(`[ -n "$${m[1]}" ]`);
      }
    }
  });

  it("action-build.md 的分支自检铁律也教 agent 用 `git branch --show-current`", () => {
    const text = read("action-build.md");
    expect(text).toContain("`git branch --show-current` 拿当前分支");
    expect(text).not.toContain("`git rev-parse --abbrev-ref HEAD` 拿当前分支");
  });

  it("真 git：分支 foo 与标签 foo 并存时，--abbrev-ref 输出 heads/foo（旧写法的坑），branch --show-current 输出 foo；detached 时为空", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "branch-name-"));
    try {
      const g = (...args: string[]): string =>
        execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
      g("init", "-q", "-b", "main");
      g("commit", "-q", "--allow-empty", "-m", "init");
      g("checkout", "-q", "-b", "foo");
      g("tag", "foo");
      expect(g("rev-parse", "--abbrev-ref", "HEAD")).toBe("heads/foo");
      expect(g("branch", "--show-current")).toBe("foo");
      g("checkout", "-q", "--detach");
      expect(g("branch", "--show-current")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
