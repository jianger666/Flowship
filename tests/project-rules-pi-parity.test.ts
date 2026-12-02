/**
 * 项目规则文件的挑选 `findProjectRulesFile`（task-prompts.ts）与 pi 自己的 `loadProjectContextFiles` 对拍（评审 r6178 P3 第 6 组）。
 *
 * 「口径与 pi 一致」此前只靠读 `resource-loader.js` 的源码（task-prompts.ts / HANDOFF 里抄着候选顺序），pi 升级、或我们的候选常量被改歪时没有任何东西会红。
 * pi 从包入口公开导出了 `loadProjectContextFiles({ cwd, agentDir })`，这里在临时目录里造各种文件组合直接对拍：
 *  - pi 取到 AGENTS 家族（它前三个候选：AGENTS.override.md / AGENTS.md / AGENTS.MD）→ 我们必须取到**同一个文件**；
 *  - pi 取到 CLAUDE.md / CLAUDE.MD → 我们必须取不到（null）。这是有意的、已记录的产品决定（见 `PROJECT_RULES_FILE_CANDIDATES` 的注释与 HANDOFF）：
 *    单仓 + pi 时 pi 自己会带上，缺口只在 Cursor 与多仓——本测试只是把这个决定钉成可执行的，不是要改它；
 *  - pi 什么都没取到 → 我们也是 null（含「名字对但不是文件」的目录）。
 *
 * 隔离：
 *  - `agentDir` 传空的临时目录——pi 会把 agentDir 里的全局 AGENTS 文件（默认 `~/.pi/agent`）并进结果，别让本机环境影响结果；
 *  - pi 还会沿 cwd 一路往上找祖先目录里的文件，所以只看「就在被测目录里」的那一项。
 *
 * 大小写（macOS / Windows 的文件系统默认大小写不敏感，`AGENTS.md` 与 `AGENTS.MD`、`CLAUDE.md` 与 `CLAUDE.MD` 不能在同一目录共存）：
 *  - 每个用例单独一个目录；
 *  - 「pi 取到的是哪个文件」不看路径怎么写（不敏感的文件系统上，只有 `AGENTS.MD` 时 pi 返回的是候选名拼出来的 `…/AGENTS.md`，不是磁盘真名），
 *    而看内容：每个文件的内容就是它的磁盘真名；目录里到底有什么，用 readdir 的精确文件名核对（不用 existsSync——它在不敏感的文件系统上大小写都说「在」）；
 *  - 必须两者共存的组合只在大小写敏感的文件系统上跑（探测一次）；
 *  - 不敏感的文件系统上行为对拍**看不出**候选里有没有 `AGENTS.MD`（`AGENTS.md` 候选会替它命中同一个文件），所以另读 pi 的 resource-loader.js 源码、
 *    把候选数组抠出来与我们的常量逐项对拍；`AGENTS.MD` 候选的优先级本身另在 task-prompt-cursor-rules.test.ts 里用候选顺序常量断言。
 *
 * 「对拍函数 / 候选对拍真的会红」用纯函数在测试里直接构造（同形的 finder 副本、改写过的 pi 源码文本），不改 task-prompts.ts 也不改 node_modules。
 *
 * 对拍的盲区（已知、没对齐）：pi 对「存在但读不了」（没有读权限）的候选会警告并往后试下一个，而 `findProjectRulesFile` 只 `statSync().isFile()`、不读，
 * 会挑出那份读不了的。这个组合没放进对拍表（放进去就是红的）——要不要对齐是口径决定，不在本测试里替它拍板。
 *
 * 第 40 轮评审 P3-9 补的（文件末尾的 describe「isAutoLoadedByPi」）：上面对拍的只是「同一个目录里挑哪一份」；
 * 「这一份会不会被 pi 自动带进上下文」（`isAutoLoadedByPi`：决定 pi / 自定义后端要不要在 prompt 里再补一遍「必读」）此前没有对拍——
 * 它只靠 `path.relative` 的目录关系判断，pi 实际是沿 cwd 的祖先链一层层 `loadContextFileFromDir`。
 * 这里在临时目录树里造「父 / 子 / 多仓 / 前缀同名 / `..` 打头的目录名」等组合，对着 pi 实际加载的结果逐仓核对；
 * 并把 pi 与我们**已知不一致**的三处（符号链接拼写、嵌套 linked worktree 遮蔽、CLAUDE 家族）钉成现状（不是认可，pi 改了行为这里先红）。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";

import {
  findProjectRulesFile,
  isAutoLoadedByPi,
  PROJECT_RULES_FILE_CANDIDATES,
  selectProjectRulesFiles,
} from "@/lib/server/task-prompts";

const ROOT = path.resolve(import.meta.dirname, "..");
const PI_RESOURCE_LOADER = path.join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js");

/** 当前文件系统区分大小写吗：建 probe 后再「独占创建」PROBE——不敏感的文件系统上它就是 probe，会 EEXIST（探测目录用完即删） */
const detectCaseSensitiveFs = (): boolean => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rules-pi-parity-case-"));
  try {
    writeFileSync(path.join(dir, "probe"), "");
    try {
      writeFileSync(path.join(dir, "PROBE"), "", { flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const CASE_SENSITIVE_FS = detectCaseSensitiveFs();

type Layout = {
  /** 用例名（也是 fixture 的索引，必须唯一） */
  label: string;
  /** 目录里放什么：磁盘真名 → 文件 / 目录（名字对但不是文件：pi 与我们都要跳过）。文件的内容 = 它的磁盘真名 */
  entries: Readonly<Record<string, "file" | "dir">>;
  /** pi 应该取到的磁盘真名（null = 什么都取不到）：钉住 pi 自己的口径，pi 升级改了行为这里先红 */
  piPicks: string | null;
};

/** 任何文件系统上都造得出来的组合（同目录里没有「只差大小写」的两个名字） */
const COMMON: readonly Layout[] = [
  { label: "空目录", entries: {}, piPicks: null },
  { label: "只有 AGENTS.override.md", entries: { "AGENTS.override.md": "file" }, piPicks: "AGENTS.override.md" },
  { label: "只有 AGENTS.md", entries: { "AGENTS.md": "file" }, piPicks: "AGENTS.md" },
  { label: "只有 AGENTS.MD", entries: { "AGENTS.MD": "file" }, piPicks: "AGENTS.MD" },
  { label: "只有 CLAUDE.md", entries: { "CLAUDE.md": "file" }, piPicks: "CLAUDE.md" },
  { label: "只有 CLAUDE.MD", entries: { "CLAUDE.MD": "file" }, piPicks: "CLAUDE.MD" },
  { label: "override + AGENTS.md", entries: { "AGENTS.override.md": "file", "AGENTS.md": "file" }, piPicks: "AGENTS.override.md" },
  { label: "override + AGENTS.MD", entries: { "AGENTS.override.md": "file", "AGENTS.MD": "file" }, piPicks: "AGENTS.override.md" },
  { label: "override + CLAUDE.md", entries: { "AGENTS.override.md": "file", "CLAUDE.md": "file" }, piPicks: "AGENTS.override.md" },
  { label: "AGENTS.md + CLAUDE.md", entries: { "AGENTS.md": "file", "CLAUDE.md": "file" }, piPicks: "AGENTS.md" },
  { label: "AGENTS.md + CLAUDE.MD", entries: { "AGENTS.md": "file", "CLAUDE.MD": "file" }, piPicks: "AGENTS.md" },
  { label: "AGENTS.MD + CLAUDE.md", entries: { "AGENTS.MD": "file", "CLAUDE.md": "file" }, piPicks: "AGENTS.MD" },
  { label: "AGENTS.MD + CLAUDE.MD", entries: { "AGENTS.MD": "file", "CLAUDE.MD": "file" }, piPicks: "AGENTS.MD" },
  {
    label: "override + AGENTS.md + CLAUDE.md",
    entries: { "AGENTS.override.md": "file", "AGENTS.md": "file", "CLAUDE.md": "file" },
    piPicks: "AGENTS.override.md",
  },
  {
    label: "override + AGENTS.MD + CLAUDE.MD",
    entries: { "AGENTS.override.md": "file", "AGENTS.MD": "file", "CLAUDE.MD": "file" },
    piPicks: "AGENTS.override.md",
  },
  { label: "AGENTS.override.md 是目录 + AGENTS.md 是文件", entries: { "AGENTS.override.md": "dir", "AGENTS.md": "file" }, piPicks: "AGENTS.md" },
  { label: "AGENTS.override.md 是目录 + AGENTS.MD 是文件", entries: { "AGENTS.override.md": "dir", "AGENTS.MD": "file" }, piPicks: "AGENTS.MD" },
  { label: "AGENTS.override.md 是目录 + 只有 CLAUDE.md", entries: { "AGENTS.override.md": "dir", "CLAUDE.md": "file" }, piPicks: "CLAUDE.md" },
  { label: "只有一个叫 AGENTS.md 的目录", entries: { "AGENTS.md": "dir" }, piPicks: null },
  { label: "只有一个叫 AGENTS.MD 的目录", entries: { "AGENTS.MD": "dir" }, piPicks: null },
];

/** 只有大小写敏感的文件系统才造得出来的组合：同目录里 AGENTS.md 与 AGENTS.MD（CLAUDE.md 与 CLAUDE.MD）共存 */
const CASE_SENSITIVE_ONLY: readonly Layout[] = [
  { label: "AGENTS.md 与 AGENTS.MD 共存", entries: { "AGENTS.md": "file", "AGENTS.MD": "file" }, piPicks: "AGENTS.md" },
  {
    label: "override + AGENTS.md 与 AGENTS.MD 共存",
    entries: { "AGENTS.override.md": "file", "AGENTS.md": "file", "AGENTS.MD": "file" },
    piPicks: "AGENTS.override.md",
  },
  // 唯一能在行为上区分「候选里有 AGENTS.MD」的组合：AGENTS.md 是目录被跳过，往后找到的必须是 AGENTS.MD 这个真文件
  { label: "AGENTS.md 是目录 + AGENTS.MD 是文件", entries: { "AGENTS.md": "dir", "AGENTS.MD": "file" }, piPicks: "AGENTS.MD" },
  { label: "CLAUDE.md 与 CLAUDE.MD 共存", entries: { "CLAUDE.md": "file", "CLAUDE.MD": "file" }, piPicks: "CLAUDE.md" },
  {
    label: "AGENTS.md / AGENTS.MD / CLAUDE.md / CLAUDE.MD 全部共存",
    entries: { "AGENTS.md": "file", "AGENTS.MD": "file", "CLAUDE.md": "file", "CLAUDE.MD": "file" },
    piPicks: "AGENTS.md",
  },
];

/** 与 `findProjectRulesFile` 同形的副本（候选顺序 + `statSync().isFile()`），候选可以自己指定——用来构造「改坏的实现」，不动 task-prompts.ts */
const finderWith =
  (candidates: readonly string[]) =>
  (dir: string): string | null => {
    for (const name of candidates) {
      const file = path.join(dir, name);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // 没有 / 读不到：试下一个
      }
    }
    return null;
  };

describe("项目规则文件的挑选：与 pi 的 loadProjectContextFiles 对拍（评审 r6178 P3 第 6 组）", () => {
  let tmpRoot = "";
  let agentDir = "";
  const dirs = new Map<string, string>();
  const dirOf = (label: string): string => {
    const d = dirs.get(label);
    if (!d) throw new Error(`没有为「${label}」建 fixture`);
    return d;
  };

  beforeAll(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "rules-pi-parity-"));
    agentDir = path.join(tmpRoot, "agent-dir");
    mkdirSync(agentDir); // 空目录：别让本机 ~/.pi/agent 里的全局 AGENTS 文件并进 pi 的结果
    const all = CASE_SENSITIVE_FS ? [...COMMON, ...CASE_SENSITIVE_ONLY] : COMMON;
    all.forEach((l, i) => {
      const dir = path.join(tmpRoot, `case-${i}`);
      mkdirSync(dir);
      for (const [name, kind] of Object.entries(l.entries)) {
        if (kind === "dir") mkdirSync(path.join(dir, name));
        else writeFileSync(path.join(dir, name), `${name}\n`);
      }
      // fixture 自检：readdir 的精确文件名 = 声明的。不敏感的文件系统上硬凑 AGENTS.md / AGENTS.MD 会被合并成一个，这里就会红（而不是静默测了别的东西）
      expect(readdirSync(dir).sort(), `fixture「${l.label}」没按声明建出来`).toEqual(Object.keys(l.entries).sort());
      dirs.set(l.label, dir);
    });
  });
  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** pi 在这个目录里取到的那一项（只看就在该目录里的；祖先目录、agentDir 里的不算）；没取到 = null */
  const piPickOf = (dir: string): { path: string; content: string } | null =>
    loadProjectContextFiles({ cwd: dir, agentDir }).find((f) => path.dirname(f.path) === path.resolve(dir)) ?? null;

  /**
   * 对拍一个目录，返回口径分歧的描述（空数组 = 一致）。`find` 参数化，是为了把「改坏的实现」也喂进来证明对拍有区分力。
   * 「同一个文件」两层：路径相等（都是候选名拼出来的）+ 读到的内容相等（物理文件，不受大小写写法影响）。
   */
  const diffWithPi = (dir: string, find: (dir: string) => string | null): string[] => {
    const hit = piPickOf(dir);
    const ours = find(dir);
    if (hit === null) return ours === null ? [] : [`pi 什么都没取到，我们却取到了 ${ours}`];
    const picked = hit.content.trim(); // 磁盘真名（fixture 把真名写进了内容）
    if (picked.startsWith("AGENTS")) {
      if (ours === null) return [`pi 取到了 ${picked}，我们没取到`];
      const out: string[] = [];
      if (ours !== hit.path) out.push(`路径不同：pi=${hit.path} 我们=${ours}`);
      const oursContent = readFileSync(ours, "utf8");
      if (oursContent !== hit.content) out.push(`不是同一个物理文件：pi 读到 ${JSON.stringify(hit.content)}，我们读到 ${JSON.stringify(oursContent)}`);
      return out;
    }
    if (!picked.startsWith("CLAUDE")) return [`pi 取到了一个没见过的家族：${picked}`];
    return ours === null ? [] : [`pi 取到的是 ${picked}（CLAUDE 家族，我们有意不认），我们却取到了 ${ours}`];
  };

  /** 一个组合的两层断言：pi 自己的口径没变（= 表里声明的 piPicks），且我们与它一致 */
  const checkLayout = ({ label, piPicks }: Layout): void => {
    const dir = dirOf(label);
    expect(piPickOf(dir)?.content.trim() ?? null, "pi 自己的口径变了？先确认 pi 的升级，再回头看 PROJECT_RULES_FILE_CANDIDATES").toBe(piPicks);
    expect(diffWithPi(dir, findProjectRulesFile), "我们的挑选与 pi 出现分歧").toEqual([]);
  };

  describe("行为对拍：临时目录里造文件组合", () => {
    it.each(COMMON)("$label", checkLayout);

    describe.runIf(CASE_SENSITIVE_FS)("大小写敏感的文件系统上才造得出来的组合（本机文件系统是敏感的才会跑）", () => {
      it.each(CASE_SENSITIVE_ONLY)("$label", checkLayout);
    });
  });

  /** 从 pi 的 resource-loader.js 源码里抠出 `loadContextFileFromDir` 的候选数组；抠不到就抛（pi 改了写法，要人工核对口径，而不是静默空转） */
  const parsePiCandidates = (src: string): string[] => {
    const m = /function loadContextFileFromDir\(\w+\)\s*\{\s*const candidates = \[([^\]]*)\]/.exec(src);
    if (!m) throw new Error("抠不到 pi 的 loadContextFileFromDir 候选数组：pi 的写法变了，请人工核对候选顺序后再更新本测试");
    return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
  };
  /** pi 的候选与我们的常量的分歧：前 N 项必须逐项同序，其后只有 CLAUDE.md / CLAUDE.MD（有意不认的就是它们；pi 再加别的候选要重新评估口径） */
  const candidateDiff = (piSrc: string): string[] => {
    const pi = parsePiCandidates(piSrc);
    const ours = [...PROJECT_RULES_FILE_CANDIDATES];
    const out: string[] = [];
    if (JSON.stringify(pi.slice(0, ours.length)) !== JSON.stringify(ours)) {
      out.push(`前 ${ours.length} 项不一致：pi=${JSON.stringify(pi.slice(0, ours.length))} 我们=${JSON.stringify(ours)}`);
    }
    if (JSON.stringify(pi.slice(ours.length)) !== JSON.stringify(["CLAUDE.md", "CLAUDE.MD"])) {
      out.push(`pi 在前 ${ours.length} 项之后的候选是 ${JSON.stringify(pi.slice(ours.length))}（我们有意不认的只有 CLAUDE.md / CLAUDE.MD）`);
    }
    return out;
  };

  describe("候选名对拍：读 pi 的 resource-loader.js 源码（大小写不敏感的文件系统上行为对拍看不出 AGENTS.MD，靠它补）", () => {
    it("pi 的候选前三项 = 我们的 PROJECT_RULES_FILE_CANDIDATES（逐项、同序），其后只有 CLAUDE.md / CLAUDE.MD", () => {
      const src = readFileSync(PI_RESOURCE_LOADER, "utf8");
      expect(parsePiCandidates(src).length).toBeGreaterThan(PROJECT_RULES_FILE_CANDIDATES.length); // 抠出来的不是空数组
      expect(candidateDiff(src), "pi 的候选与我们的常量对不上（见 docs/HANDOFF.md 与 task-prompts.ts 的注释）").toEqual([]);
    });
  });

  describe("区分力：对拍函数 / 候选对拍对「改坏的实现」会红（同形副本 + 改写过的 pi 源码文本，不改 task-prompts.ts / node_modules）", () => {
    it("前提：同形副本在每个目录上都和真实现挑的是同一个（副本没偏离，下面的红才算数）", () => {
      const same = finderWith(PROJECT_RULES_FILE_CANDIDATES);
      for (const { label } of COMMON) expect(same(dirOf(label)), label).toBe(findProjectRulesFile(dirOf(label)));
    });

    it.each([
      { what: "AGENTS.md 排到了 override 前面", candidates: ["AGENTS.md", "AGENTS.override.md", "AGENTS.MD"], on: "override + AGENTS.md" },
      { what: "漏了 AGENTS.override.md", candidates: ["AGENTS.md", "AGENTS.MD"], on: "override + AGENTS.md" },
      { what: "漏了 AGENTS.md（AGENTS.MD 顶上来，挑出的路径写法不同）", candidates: ["AGENTS.override.md", "AGENTS.MD"], on: "只有 AGENTS.md" },
      { what: "把 CLAUDE.md / CLAUDE.MD 也纳进了候选", candidates: [...PROJECT_RULES_FILE_CANDIDATES, "CLAUDE.md", "CLAUDE.MD"], on: "只有 CLAUDE.md" },
      { what: "只认 override，其余候选全丢", candidates: ["AGENTS.override.md"], on: "只有 AGENTS.md" },
    ])("行为对拍会红：$what", ({ candidates, on }) => {
      expect(diffWithPi(dirOf(on), finderWith(candidates)).length, `在「${on}」上本该抓到分歧`).toBeGreaterThan(0);
    });

    it.runIf(CASE_SENSITIVE_FS)("行为对拍会红（仅大小写敏感的文件系统）：漏了 AGENTS.MD → 「AGENTS.md 是目录 + AGENTS.MD 是文件」抓得到", () => {
      const lost = finderWith(["AGENTS.override.md", "AGENTS.md"]);
      expect(diffWithPi(dirOf("AGENTS.md 是目录 + AGENTS.MD 是文件"), lost).length).toBeGreaterThan(0);
    });

    it.each([
      { what: "pi 把 AGENTS.MD 挪到了 AGENTS.md 前面", rewrite: (s: string) => s.replace('"AGENTS.md", "AGENTS.MD"', '"AGENTS.MD", "AGENTS.md"') },
      { what: "pi 去掉了 AGENTS.MD", rewrite: (s: string) => s.replace('"AGENTS.MD", ', "") },
      { what: "pi 去掉了 AGENTS.override.md", rewrite: (s: string) => s.replace('"AGENTS.override.md", ', "") },
      { what: "pi 把 CLAUDE.md 排到了 AGENTS 家族中间", rewrite: (s: string) => s.replace('"AGENTS.MD", "CLAUDE.md"', '"CLAUDE.md", "AGENTS.MD"') },
      { what: "pi 新增了一个候选 GEMINI.md", rewrite: (s: string) => s.replace('"CLAUDE.MD"]', '"CLAUDE.MD", "GEMINI.md"]') },
    ])("候选对拍会红：$what", ({ rewrite }) => {
      const src = readFileSync(PI_RESOURCE_LOADER, "utf8");
      const rewritten = rewrite(src);
      expect(rewritten, "前提：改写真的改了文本，否则这条是空操作（pi 的写法变了？）").not.toBe(src);
      expect(candidateDiff(rewritten).length).toBeGreaterThan(0);
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────
// 第 40 轮评审 P3-9：isAutoLoadedByPi 与 pi 沿祖先链加载结果的对拍
// ───────────────────────────────────────────────────────────────────────────────────────────────────

/** 当前环境建得出目录符号链接吗（Windows 没权限时建不了）：建不了就跳过符号链接那两条已知分歧，不影响别的用例 */
const detectCanSymlink = (): boolean => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rules-pi-parity-symlink-"));
  try {
    mkdirSync(path.join(dir, "target"));
    symlinkSync(path.join(dir, "target"), path.join(dir, "link"), "dir");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const CAN_SYMLINK = detectCanSymlink();

type TreeLayout = {
  /** 短键：区分力用例按它找布局（唯一） */
  id: string;
  label: string;
  /** 布局根下的文件（相对路径，`/` 分隔）：内容 = 相对路径本身，所以「pi 带的是哪一份」看内容就知道 */
  files: readonly string[];
  /** 额外要建的空目录（cwd 所在目录、或「名字叫 AGENTS.md 的目录」） */
  dirs?: readonly string[];
  /** 任务的 cwd（相对布局根；"" = 布局根本身） */
  cwd: string;
  /** 任务的仓库根（相对布局根；"" = 布局根本身），逐个对拍 */
  repos: readonly string[];
  /** pi 在布局内实际带进上下文的文件（磁盘相对路径，最外层祖先在前、cwd 在后）：钉住 pi 自己的口径，pi 升级改了行为这里先红 */
  piLoads: readonly string[];
};

/**
 * 布局表。Flowship 里的对应关系：单仓 = cwd 就是仓库根（`getEffectiveCwd` / worktree 自身）；多仓 = cwd 是各仓的公共父目录（隔离任务是 worktrees/<taskId> 容器）。
 * 「父 / 子」组合是 monorepo 子目录当 cwd、或仓库在别的仓库目录里的情形。每个布局单独一个目录树，互不干扰。
 */
const TREES: readonly TreeLayout[] = [
  { id: "single", label: "单仓：cwd 就是仓库根", files: ["AGENTS.md"], cwd: "", repos: [""], piLoads: ["AGENTS.md"] },
  {
    id: "override",
    label: "单仓：有 AGENTS.override.md（pi 与我们都取它）",
    files: ["AGENTS.override.md", "AGENTS.md"],
    cwd: "",
    repos: [""],
    piLoads: ["AGENTS.override.md"],
  },
  {
    id: "claude-only",
    label: "单仓：只有 CLAUDE.md（有意不认：我们挑不到；pi 自己会带）",
    files: ["CLAUDE.md"],
    cwd: "",
    repos: [""],
    piLoads: ["CLAUDE.md"],
  },
  {
    id: "ancestor",
    label: "子目录当 cwd，AGENTS.md 在上层（祖先继承：pi 会往上找）",
    files: ["AGENTS.md"],
    dirs: ["pkg/a"],
    cwd: "pkg/a",
    repos: [""],
    piLoads: ["AGENTS.md"],
  },
  {
    id: "both",
    label: "父、子都有 AGENTS.md（both have）：两份 pi 都带",
    files: ["AGENTS.md", "pkg/AGENTS.md"],
    cwd: "pkg",
    repos: ["", "pkg"],
    piLoads: ["AGENTS.md", "pkg/AGENTS.md"],
  },
  {
    id: "parent-only",
    label: "父有 AGENTS.md、子（cwd）没有",
    files: ["AGENTS.md"],
    dirs: ["pkg"],
    cwd: "pkg",
    repos: ["", "pkg"],
    piLoads: ["AGENTS.md"],
  },
  {
    id: "parent-claude",
    label: "父只有 CLAUDE.md、子有 AGENTS.md（父那份我们有意不认，pi 会带）",
    files: ["CLAUDE.md", "pkg/AGENTS.md"],
    cwd: "pkg",
    repos: ["", "pkg"],
    piLoads: ["CLAUDE.md", "pkg/AGENTS.md"],
  },
  {
    id: "agents-over-claude",
    label: "父同时有 AGENTS.md 与 CLAUDE.md（同目录 pi 只取 AGENTS）",
    files: ["AGENTS.md", "CLAUDE.md"],
    dirs: ["pkg"],
    cwd: "pkg",
    repos: [""],
    piLoads: ["AGENTS.md"],
  },
  {
    id: "child-override",
    label: "子有 override、父有 AGENTS.md",
    files: ["AGENTS.md", "pkg/AGENTS.override.md", "pkg/AGENTS.md"],
    cwd: "pkg",
    repos: ["", "pkg"],
    piLoads: ["AGENTS.md", "pkg/AGENTS.override.md"],
  },
  {
    id: "dir-named-agents",
    label: "cwd 里有个叫 AGENTS.md 的目录（名字对但不是文件），父有 AGENTS.md",
    files: ["AGENTS.md"],
    dirs: ["pkg/AGENTS.md"],
    cwd: "pkg",
    repos: ["", "pkg"],
    piLoads: ["AGENTS.md"],
  },
  {
    id: "multi",
    label: "多仓：cwd 是公共父目录，各仓的 AGENTS.md 都在它下面（pi 只往上找、不往下找）",
    files: ["a/AGENTS.md", "b/AGENTS.md"],
    cwd: "",
    repos: ["a", "b"],
    piLoads: [],
  },
  {
    id: "multi-container",
    label: "多仓：公共父目录自己也有 AGENTS.md",
    files: ["AGENTS.md", "a/AGENTS.md"],
    cwd: "",
    repos: ["", "a"],
    piLoads: ["AGENTS.md"],
  },
  { id: "deep-repo", label: "仓库根在 cwd 下面两层", files: ["x/y/AGENTS.md"], cwd: "", repos: ["x/y"], piLoads: [] },
  {
    id: "sibling",
    label: "兄弟目录：cwd 在 a，仓库在 b",
    files: ["a/AGENTS.md", "b/AGENTS.md"],
    cwd: "a",
    repos: ["a", "b"],
    piLoads: ["a/AGENTS.md"],
  },
  {
    id: "prefix-1",
    label: "前缀陷阱：cwd=proj-2，仓库=proj（proj-2 的字符串以 proj 开头，但不是它的子目录）",
    files: ["proj/AGENTS.md", "proj-2/AGENTS.md"],
    cwd: "proj-2",
    repos: ["proj", "proj-2"],
    piLoads: ["proj-2/AGENTS.md"],
  },
  {
    id: "prefix-2",
    label: "前缀陷阱：cwd=proj，仓库=proj-2",
    files: ["proj/AGENTS.md", "proj-2/AGENTS.md"],
    cwd: "proj",
    repos: ["proj", "proj-2"],
    piLoads: ["proj/AGENTS.md"],
  },
  {
    id: "dotdot-cwd",
    label: "cwd 所在目录以两个点打头（..cache）：上层的 AGENTS.md 仍是祖先（相对路径是 `..cache`，不是往上跳）",
    files: ["pkg/AGENTS.md"],
    dirs: ["pkg/..cache"],
    cwd: "pkg/..cache",
    repos: ["pkg"],
    piLoads: ["pkg/AGENTS.md"],
  },
  {
    id: "dotdot-mid",
    label: "目录名里夹着两个点（a..b）",
    files: ["a..b/AGENTS.md"],
    dirs: ["a..b/c"],
    cwd: "a..b/c",
    repos: ["a..b"],
    piLoads: ["a..b/AGENTS.md"],
  },
  {
    id: "dotdot-repo",
    label: "仓库在以两个点打头的目录里（..repo），cwd 在它上层：pi 不往下找",
    files: ["..repo/AGENTS.md"],
    cwd: "",
    repos: ["..repo"],
    piLoads: [],
  },
  {
    id: "unicode-space",
    label: "路径里有空格和中文",
    files: ["我的 项目/AGENTS.md"],
    dirs: ["我的 项目/源码"],
    cwd: "我的 项目/源码",
    repos: ["我的 项目"],
    piLoads: ["我的 项目/AGENTS.md"],
  },
];

const AGENTS_FAMILY: readonly string[] = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD"];
const absOf = (root: string, rel: string): string => (rel === "" ? root : path.join(root, ...rel.split("/")));
/** 独立于被测实现的「在 root 里面」判断（测试自己的尺子，不复用 isAutoLoadedByPi） */
const isInside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
/** cwd 的几种拼写：Flowship 里 cwd 来自 getEffectiveCwd / getTaskCwd（单仓会去尾斜杠，别的不保证规范）；pi 与我们都该先归一再比 */
const SPELLINGS: ReadonlyArray<{ name: string; of: (abs: string, root: string) => string }> = [
  { name: "原样", of: (p) => p },
  { name: "尾斜杠", of: (p) => `${p}${path.sep}` },
  { name: "末尾带冗余的 x/..", of: (p) => `${p}${path.sep}x${path.sep}..` },
  { name: "末尾带冗余的 .", of: (p) => `${p}${path.sep}.` },
  // 冗余段在中间（布局根之后）：按字符串比前缀的实现在这里会错，path.relative / pi 的 resolvePath 都会先归一
  { name: "中间带冗余的 x/..", of: (p, root) => `${root}${path.sep}x${path.sep}..${p.slice(root.length)}` },
];

describe("isAutoLoadedByPi：「pi 会不会自动带这份项目规则」与 pi 沿祖先链加载的结果对拍（第 40 轮评审 P3-9）", () => {
  let tmpRoot = "";
  let agentDir = "";
  const roots = new Map<string, string>();
  const rootOf = (id: string): string => {
    const r = roots.get(id);
    if (!r) throw new Error(`没有为布局「${id}」建目录树`);
    return r;
  };

  beforeAll(() => {
    // realpath：macOS 的 tmpdir 在 /var → /private/var 符号链接下面，别让它搅进「路径拼写」（符号链接拼写另有专门的已知分歧用例）
    tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "rules-pi-parity-tree-")));
    agentDir = path.join(tmpRoot, "agent-dir");
    mkdirSync(agentDir); // 空目录：别让本机 ~/.pi/agent 里的全局 AGENTS 文件并进 pi 的结果
    for (const l of TREES) {
      const root = path.join(tmpRoot, `tree-${roots.size}`);
      mkdirSync(root);
      for (const f of l.files) {
        mkdirSync(path.dirname(absOf(root, f)), { recursive: true });
        writeFileSync(absOf(root, f), `${f}\n`);
      }
      for (const d of [...(l.dirs ?? []), l.cwd, ...l.repos]) mkdirSync(absOf(root, d), { recursive: true });
      roots.set(l.id, root);
    }
  });
  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** pi 在这个目录树里实际带进上下文的文件（只留树里面的：树之上的祖先目录、agentDir 里的不算） */
  const piLoadedIn = (root: string, cwd: string): Array<{ path: string; content: string }> =>
    loadProjectContextFiles({ cwd, agentDir }).filter((f) => isInside(root, f.path));

  type Spelling = (typeof SPELLINGS)[number];
  type Decide = (agentsFile: string, cwd: string) => boolean;
  /**
   * 一个布局 + 一种 cwd 拼写下：pi 实际带了什么、每个仓库根（我们挑得到文件的）pi 是否带了「同一份」。
   * 「同一份」看内容：每个文件的内容就是它的相对路径（磁盘真名），不受大小写不敏感文件系统上路径拼写的影响。
   */
  const claimsOf = (layout: TreeLayout, spelling: Spelling) => {
    const root = rootOf(layout.id);
    const cwd = spelling.of(absOf(root, layout.cwd), root);
    const loaded = piLoadedIn(root, cwd);
    const picks = layout.repos.flatMap((repo) => {
      const ours = findProjectRulesFile(absOf(root, repo));
      if (ours === null) return []; // 这个仓库里没有 AGENTS 家族文件：没有「会不会被带」可问（CLAUDE 家族是有意不认的）
      return [{ repo, ours, piClaim: loaded.some((f) => f.content === readFileSync(ours, "utf8")) }];
    });
    return { cwd, loaded, picks };
  };
  /** 对拍一个布局 × 拼写，返回口径分歧的描述（空数组 = 一致）。`decide` 参数化，是为了把「改坏的实现」也喂进来证明对拍有区分力 */
  const treeDiff = (layout: TreeLayout, spelling: Spelling, decide: Decide): string[] => {
    const { cwd, picks } = claimsOf(layout, spelling);
    return picks.flatMap(({ repo, ours, piClaim }) => {
      const ourClaim = decide(ours, cwd);
      return ourClaim === piClaim
        ? []
        : [`仓库「${repo || "."}」：我们判「${ourClaim ? "pi 会带" : "pi 不会带"}」，pi 实际${piClaim ? "带了" : "没带"}（cwd=「${layout.cwd || "."}」，拼写：${spelling.name}）`];
    });
  };

  describe("行为对拍：临时目录树里造「父 / 子 / 多仓 / 前缀同名 / `..` 打头的目录名」组合", () => {
    it.each(TREES)("$label", (layout) => {
      for (const spelling of SPELLINGS) {
        const { loaded } = claimsOf(layout, spelling);
        expect(
          loaded.map((f) => f.content.trim()),
          `pi 自己的口径变了？（cwd 拼写：${spelling.name}）先确认 pi 的升级，再回头看 isAutoLoadedByPi`,
        ).toEqual(layout.piLoads);
        expect(treeDiff(layout, spelling, isAutoLoadedByPi), "isAutoLoadedByPi 与 pi 出现分歧").toEqual([]);
      }
    });

    it("fixture 自检：每个仓库根「挑得到 / 挑不到」与表里的文件声明一致（挑不到的只能是没有 AGENTS 家族文件的目录，不是被对拍悄悄跳过）", () => {
      for (const l of TREES) {
        for (const repo of l.repos) {
          const declared = l.files.some(
            (f) => path.posix.dirname(f) === (repo === "" ? "." : repo) && AGENTS_FAMILY.includes(path.posix.basename(f)),
          );
          expect(findProjectRulesFile(absOf(rootOf(l.id), repo)) !== null, `${l.id} / ${repo || "."}`).toBe(declared);
        }
      }
    });

    it("表自检：「pi 会带」与「pi 不会带」两侧都有足够的样本（对拍没有空转成全真 / 全假）", () => {
      const picks = TREES.flatMap((l) => claimsOf(l, SPELLINGS[0] as Spelling).picks);
      expect(picks.filter((p) => p.piClaim).length).toBeGreaterThanOrEqual(15);
      expect(picks.filter((p) => !p.piClaim).length).toBeGreaterThanOrEqual(6);
    });

    it("selectProjectRulesFiles：pi 后端只补 pi 没带的，Cursor 后端全补（isAutoLoadedByPi 的使用方也对拍到 pi 的实际行为）", () => {
      for (const l of TREES) {
        const { cwd, loaded } = claimsOf(l, SPELLINGS[0] as Spelling);
        const found = l.repos.map((r) => findProjectRulesFile(absOf(rootOf(l.id), r))).filter((f): f is string => f !== null);
        expect(selectProjectRulesFiles(found, cwd, true), `${l.id}：Cursor 后端全补`).toEqual(found);
        expect(selectProjectRulesFiles(found, cwd, false), `${l.id}：pi 后端只补 pi 没带的`).toEqual(
          found.filter((f) => !loaded.some((p) => p.content === readFileSync(f, "utf8"))),
        );
      }
    });
  });

  describe("区分力：把 isAutoLoadedByPi 换成「改坏的实现」，对拍会红（同形副本，不改 task-prompts.ts）", () => {
    /** 与真实现同形：目录 → cwd 的相对路径不往上跳 */
    const notUp = (rel: string): boolean => rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    const realShape: Decide = (f, cwd) => notUp(path.relative(path.dirname(f), cwd));

    it("前提：同形副本在每个布局 × 每种拼写上都和真实现判得一样（副本没偏离，下面的红才算数）", () => {
      for (const l of TREES) {
        for (const s of SPELLINGS) {
          const { cwd, picks } = claimsOf(l, s);
          for (const p of picks) expect(realShape(p.ours, cwd), `${l.id} / ${p.repo || "."} / ${s.name}`).toBe(isAutoLoadedByPi(p.ours, cwd));
        }
      }
    });

    it.each<{ what: string; decide: Decide; on: string }>([
      { what: "只认 cwd 本身（漏了祖先继承）", decide: (f, cwd) => path.dirname(f) === path.resolve(cwd), on: "ancestor" },
      { what: "只认 cwd 和它的上一层（漏了更高的祖先）", decide: (f, cwd) => [path.resolve(cwd), path.dirname(path.resolve(cwd))].includes(path.dirname(f)), on: "ancestor" },
      { what: "方向写反（cwd 的子孙里的也算「会带」）", decide: (f, cwd) => notUp(path.relative(cwd, path.dirname(f))), on: "multi" },
      { what: "用字符串前缀代替目录关系（proj-2 以 proj 开头）", decide: (f, cwd) => path.resolve(cwd).startsWith(path.dirname(f)), on: "prefix-1" },
      {
        what: "按字符串比「目录 + 分隔符」前缀、不先归一路径（cwd 带冗余的 x/.. 就错）",
        decide: (f, cwd) => cwd === path.dirname(f) || cwd.startsWith(`${path.dirname(f)}${path.sep}`),
        on: "both",
      },
      {
        what: "把「往上跳」写成 startsWith('..')（..cache 这类目录名被当成往上跳）",
        decide: (f, cwd) => {
          const rel = path.relative(path.dirname(f), cwd);
          return rel === "" || !rel.startsWith("..");
        },
        on: "dotdot-cwd",
      },
      {
        what: "漏了 rel !== '..'（仓库在 cwd 的直接子目录时被当成祖先）",
        decide: (f, cwd) => {
          const rel = path.relative(path.dirname(f), cwd);
          return rel === "" || (!rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
        },
        on: "multi",
      },
      { what: "恒 false（pi 一律不带：多仓之前的一刀切口径，单仓会重复列出）", decide: () => false, on: "single" },
      { what: "恒 true（pi 一律带：多仓的各仓约定会全程看不到）", decide: () => true, on: "multi" },
    ])("对拍会红：$what", ({ decide, on }) => {
      const layout = TREES.find((l) => l.id === on);
      if (!layout) throw new Error(`没有布局「${on}」`);
      expect(
        SPELLINGS.some((s) => treeDiff(layout, s, decide).length > 0),
        `在布局「${on}」上本该抓到分歧`,
      ).toBe(true);
    });
  });

  describe("已知分歧（钉住现状，不是认可；pi 改了行为这里先红，真遇到了再决定要不要对齐）", () => {
    it.runIf(CAN_SYMLINK)(
      "cwd 是仓库目录的符号链接：pi 按 cwd 的拼写走祖先链、读到了同一份物理文件，我们认不出两个拼写是同一目录 → 判「不会带」、多列一份（保守：重复，不是遗漏）",
      () => {
        const root = path.join(tmpRoot, "sym-cwd");
        mkdirSync(path.join(root, "repo"), { recursive: true });
        writeFileSync(path.join(root, "repo", "AGENTS.md"), "repo/AGENTS.md\n");
        symlinkSync(path.join(root, "repo"), path.join(root, "link"), "dir");
        const ours = findProjectRulesFile(path.join(root, "repo")) as string;
        const cwd = path.join(root, "link");
        expect(piLoadedIn(root, cwd).map((f) => f.content.trim()), "pi：在 link/ 里读到了同一份物理文件").toEqual(["repo/AGENTS.md"]);
        expect(isAutoLoadedByPi(ours, cwd), "我们：repo/ 不是 link/ 的祖先（不解析符号链接）").toBe(false);
        // Flowship 里仓库路径与 cwd 由同一个拼写算出（getEffectiveCwd / getTaskCwd 不做 realpath），所以实际不会走到这里
      },
    );

    it.runIf(CAN_SYMLINK)("仓库路径是 cwd 的符号链接（反过来）：同样判「不会带」、多列一份", () => {
      const root = path.join(tmpRoot, "sym-repo");
      mkdirSync(path.join(root, "repo"), { recursive: true });
      writeFileSync(path.join(root, "repo", "AGENTS.md"), "repo/AGENTS.md\n");
      symlinkSync(path.join(root, "repo"), path.join(root, "link"), "dir");
      const ours = findProjectRulesFile(path.join(root, "link")) as string;
      const cwd = path.join(root, "repo");
      expect(piLoadedIn(root, cwd).map((f) => f.content.trim())).toEqual(["repo/AGENTS.md"]);
      expect(isAutoLoadedByPi(ours, cwd)).toBe(false);
    });

    it("嵌套 linked worktree（worktree 目录在主仓内部）：pi 把主仓里「被 worktree 自己那份顶替」的同名文件遮蔽了，我们仍按目录关系判「会带」；Flowship 的用法（仓库路径 = cwd = 同一个 worktree）不受影响", () => {
      const root = path.join(tmpRoot, "nested-worktree");
      const main = path.join(root, "main");
      const wt = path.join(main, "wt", "feat");
      const admin = path.join(main, ".git", "worktrees", "feat");
      // 不调 git，直接造 pi 的 findGitPaths 认的结构：主仓 .git 目录 + worktrees/<名>/{HEAD,commondir} + worktree 里的 .git 指针文件
      mkdirSync(admin, { recursive: true });
      writeFileSync(path.join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/feat\n");
      writeFileSync(path.join(admin, "commondir"), "../..\n");
      mkdirSync(wt, { recursive: true });
      writeFileSync(path.join(wt, ".git"), `gitdir: ${admin}\n`);
      writeFileSync(path.join(main, "AGENTS.md"), "main/AGENTS.md\n");
      writeFileSync(path.join(wt, "AGENTS.md"), "main/wt/feat/AGENTS.md\n");

      expect(
        piLoadedIn(root, wt).map((f) => f.content.trim()),
        "pi：只带 worktree 自己那份，主仓的被遮蔽（pi 若不再遮蔽，分歧就没了，这条可以删）",
      ).toEqual(["main/wt/feat/AGENTS.md"]);
      expect(isAutoLoadedByPi(findProjectRulesFile(main) as string, wt), "我们：主仓是 worktree 的祖先 → 判「会带」，但 pi 实际没带主仓那份").toBe(true);

      const oursWt = findProjectRulesFile(wt) as string;
      expect(isAutoLoadedByPi(oursWt, wt)).toBe(true);
      expect(piLoadedIn(root, wt).some((f) => f.content === readFileSync(oursWt, "utf8")), "仓库路径 = cwd = worktree：pi 带的正是我们挑的那份").toBe(true);
    });
  });
});
