/**
 * Flowship Skills Loader
 *
 * 加载 SKILL.md 风格的能力扩展（Anthropic Agent Skills 标准）。
 *
 * 设计要点（settingSources:[] 后全部 fe 自管注入 prompt）：
 *   - **只读六源**：`<Flowship>/skills/`（随包）+ `<dataRoot>/skills/`（能力页自管）
 *     + 飞书 CLI skills（`<dataRoot>/tools/skills/`）+ agentskills.io 标准目录
 *     （全局 `~/.agents/skills/` + 项目 `<repo>/.agents/skills/`，见 loadSkills /
 *     loadSkillsForTask）+ 组共享库 team（clone 的 skills/ + knowledge/skills/）。
 *   - **不扫 `~/.cursor/skills/`**：Cursor 全局不再注入；要从 IDE 带过来用能力页「从 Cursor 导入」拷成自管副本。
 *   - **不读 repo `.cursor/skills/`**：SDK 已不再加载 project 层；仓库级 skill 若要用、
 *     请导入到 app 自管 skills（能力页）。
 *   - **progressive loading**：启动 agent 时只把每个 skill 的 name + description + absPath 拼进 prompt、
 *     agent 看到场景匹配时**主动用 `read` 工具读** 完整 SKILL.md 拿到详情。
 *     节省 prompt token、跟 Cursor IDE 加载行为一致。
 *
 * 不做的事（V1）：
 *   - 读 `<repo>/.cursor/rules/` 注入（repo rules 不进；app 自管 rules 在 cursor-config 读）
 *   - `paths` 字段的 file-scope 过滤（V2 再做、需要知道当前 agent 在动哪些文件）
 *   - `disable-model-invocation`（slash-command 触发、SDK chat 模式用不上）
 *
 * 错误语义：单个 SKILL.md 解析失败 → warn + skip、不让整个 loader 炸
 */

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter";

import { dataRoot } from "./data-root";
import { getToolsSkillsDir } from "./feishu-cli";
import { readSettingsFile } from "./settings-fs";
// 路径 + 白名单零依赖（不 import team-library、防循环）
import {
  getTeamLibraryKnowledgeRoot,
  getTeamLibraryKnowledgeSkillsDir,
  getTeamLibrarySkillsDir,
  isSafeTeamSkillName,
} from "./team-library-paths";
// team skill 启停独立存储（零依赖小模块、不 import team-library 防循环）
import { readTeamSkillStates } from "./team-skill-states";

/** app 自管 skills 目录（V0.13 独立化、设置页可视化管理、随 data 目录走） */
export const getAppSkillsDir = (): string => path.join(dataRoot(), "skills");

/**
 * agentskills.io 标准全局目录：`~/.agents/skills/`
 * 用户按规范自装 skill 的跨 harness 位置；作为低优先级源并入
 * （fe 私有源同名时覆盖它——比如 lark-cli 升级后的新版压过这里的历史副本）。
 */
export const getGlobalAgentsSkillsDir = (): string =>
  path.join(os.homedir(), ".agents", "skills");

// 组共享库路径 re-export（调用方原从本模块拿；实现已下沉 team-library-paths）
export {
  getTeamLibraryKnowledgeSkillsDir,
  getTeamLibrarySkillsDir,
};

// Flowship 平台自身 skills 目录的相对路径
// V0.3 起：从 `.ai-flow/skills/` 挪到顶级 `skills/`、跟 `prompts/` 平级、
// 命名直白、避免「Flowship inside Flowship」的冗余目录层
const FLOWSHIP_OWN_SKILLS_DIR = "skills";

// 递归深度上限：防止 skills 嵌套过深、扫描爆栈 / 卡 IO
// 实际 SKILL.md 一般 2~3 层（category/skill-name/SKILL.md）、5 层够用
const MAX_SCAN_DEPTH = 5;

export interface SkillEntry {
  // skill 唯一名字（取 frontmatter.name、不存在则用 SKILL.md 父目录名）
  name: string;
  // skill 简介、agent 看 description 决定要不要 read 完整内容
  description: string;
  // 可选：限定该 skill 对哪些 paths 生效（V1 列出但不强制过滤、给 LLM 做参考）
  paths?: string[];
  // SKILL.md 绝对路径、agent 用这个调 `read` 工具读
  absPath: string;
  /**
   * 知识库根（仅 team 源 knowledge/skills/** 有）：
   * skill 内相对路径（如 knowledge-base/projects/...、scripts/*.py）以此目录为根解析。
   */
  kbRoot?: string;
  /**
   * 该 skill 同时挂成了推进面板里的自定义 action（`.flowship-action.json`）：
   * `id` 是 `advance_next` 的 `custom_action_id` 规范写法，`label` 是面板上的名字。
   * 只在「任务会话」渲染 skill 索引前由 {@link attachActionsToSkills} 现挂（聊天没有 advance_next，不挂）；
   * loader 扫盘出来的条目不带它。
   */
  action?: { id: string; label: string };
}

/** parseSkillFile / scanSkillsDir 可选行为 */
export type ParseSkillFileOpts = {
  /**
   * 仅 team 源打开：frontmatter name 过 isSafeTeamSkillName 白名单；
   * 不过 → fallback 目录名；目录名也不过 → null + warn。
   * app 自管 / 内置 / 飞书 CLI 不要开（各自有自己的命名规则）。
   */
  enforceTeamName?: boolean;
};

/**
 * 递归扫描某个目录下所有 SKILL.md
 *
 * @param rootDir   要扫的根目录绝对路径
 * @param opts      传给 parseSkillFile（team 源传 enforceTeamName）
 * @returns         所有解析出的 SkillEntry（解析失败的 silent skip）
 * export：app-skills.ts（设置页 Skill 管理）复用
 */
export const scanSkillsDir = async (
  rootDir: string,
  opts?: ParseSkillFileOpts,
): Promise<SkillEntry[]> => {
  // 目录不存在 / 不可读、直接当作 0 个 skill、不抛错
  // skill 是「可选能力」、没装就是没装、不该让 chat 启动失败
  try {
    const stat = await fs.stat(rootDir);
    if (!stat.isDirectory()) return [];
  } catch {
    return [];
  }

  const found: SkillEntry[] = [];

  // 已访问的 realpath（目录级 symlink 解析后防环：A→B→A 会死循环；同时纳入 rootDir 与普通目录，防 self/parent 软链重复扫描）
  const seenRealDirs = new Set<string>([
    await fs.realpath(rootDir).catch(() => path.resolve(rootDir)),
  ]);

  // 递归 walk、深度限制 + 跳过隐藏目录（.git 之类）
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      // 跳过 . 开头隐藏文件 / 目录（含根目录下的 .git / .skill-import-* / .DS_Store 等）
      if (ent.name.startsWith(".")) continue;
      let abs = path.join(dir, ent.name);
      // 目录级 symlink 解析一次再跟进（agentskills 规范里常见的链接装法，
      // 如 <repo>/.agents/skills/<name> → .cursor/skills/<name>）；
      // 文件 symlink / 断链 / 环一律跳过。原「不跟随 symlink 防扫出仓外」
      // 的意图收敛为：只跟目录 + realpath 防环（跨仓软链本身是标准装法）。
      let symlinkedDir = false;
      if (ent.isSymbolicLink()) {
        try {
          const real = await fs.realpath(abs);
          if (seenRealDirs.has(real)) continue;
          const st = await fs.stat(real);
          if (!st.isDirectory()) continue;
          seenRealDirs.add(real);
          abs = real;
          symlinkedDir = true;
        } catch {
          continue;
        }
      }
      if (ent.isDirectory()) {
        const real = await fs.realpath(abs).catch(() => path.resolve(abs));
        if (seenRealDirs.has(real)) continue;
        seenRealDirs.add(real);
        await walk(abs, depth + 1);
        continue;
      }
      if (symlinkedDir) {
        await walk(abs, depth + 1);
        continue;
      }
      // 只要文件名是 SKILL.md（大小写不敏感、避免 macOS HFS+ 大小写差异）
      if (ent.name.toUpperCase() !== "SKILL.MD") continue;
      try {
        const parsed = await parseSkillFile(abs, opts);
        if (parsed) found.push(parsed);
      } catch (err) {
        console.warn(
          `[skills-loader] 解析 SKILL.md 失败、跳过：${abs}`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  };
  await walk(rootDir, 0);
  return found;
};

/**
 * 解析单个 SKILL.md 文件
 *
 * frontmatter 字段（按 Anthropic Agent Skills 标准）：
 *   - name (required): 跟父目录名一致、用于 LLM 引用
 *   - description (required): agent 看这个判断是否加载
 *   - paths (optional): glob list、限定文件范围
 *
 * 缺失 name / description 视为非法 skill、return null
 */
export const parseSkillFile = async (
  absPath: string,
  opts?: ParseSkillFileOpts,
): Promise<SkillEntry | null> => {
  const raw = await fs.readFile(absPath, "utf-8");
  const parsed = parseFrontmatter(raw);
  const data = parsed.data as Record<string, unknown>;

  // name 必填、缺省用 SKILL.md 父目录名作为兜底
  let name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name) {
    name = path.basename(path.dirname(absPath));
  }

  // 仅 team 源收紧：frontmatter name 不过白名单 → 目录名；目录名也不过 → skip
  if (opts?.enforceTeamName) {
    if (!isSafeTeamSkillName(name)) {
      const dirName = path.basename(path.dirname(absPath));
      if (isSafeTeamSkillName(dirName)) {
        console.warn(
          `[skills-loader] team skill frontmatter name「${name}」非法、改用目录名「${dirName}」：${absPath}`,
        );
        name = dirName;
      } else {
        console.warn(
          `[skills-loader] team skill name「${name}」与目录名「${dirName}」均非法、skip：${absPath}`,
        );
        return null;
      }
    }
  }

  const description =
    typeof data.description === "string" ? data.description.trim() : "";
  if (!description) {
    console.warn(
      `[skills-loader] ${absPath} 缺 description、skip。skill 必须有 description 才能被 agent 看到。`,
    );
    return null;
  }

  let paths: string[] | undefined;
  if (Array.isArray(data.paths)) {
    paths = data.paths.filter((s) => typeof s === "string").map(String);
  } else if (typeof data.paths === "string") {
    // 标准允许逗号分隔字符串、按 spec 拆开
    paths = data.paths
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return {
    name,
    description,
    paths,
    absPath,
  };
};

/**
 * 加载本次 agent 可用的 skills：平台自带 + app 自管 + 飞书 CLI + 组共享库
 *
 * 来源（都由 fe 注入 prompt、`settingSources:[]` 不靠 SDK 加载 .cursor）：
 *   1. **平台自带** `<Flowship>/skills/`（跟 git 仓库发布、所有用户共享）
 *   2. **app 自管** `<dataRoot>/skills/`（V0.13 独立化：设置页可视化增删改、见 app-skills.ts）
 *   3. **飞书 CLI 官方** `<dataRoot>/tools/skills/`（V0.12 一键安装时落盘）
 *   4. **组共享库 team** clone 的 `skills/` + `knowledge/skills/`（最低优先级）
 *
 * 不读 `~/.cursor/skills/`（导入源仅供「从 Cursor 导入」、不注入）；
 * 不读 repo `.cursor/skills/`（SDK 已不加载 project 层；要用请导入到 app 自管）。
 *
 * 同名去重优先级：app 自管 > 平台自带 > 飞书 CLI > 全局标准(~/.agents/skills)
 *   > 项目标准(<repo>/.agents/skills，见 loadSkillsForTask) > team
 * （用户自建覆盖平台默认；agentskills 标准目录被 fe 私有源同名覆盖——
 *   如 lark-cli 升级后的 data/tools/skills 新版压过 ~/.agents 历史副本；
 *   与 findSkillByName / playbook 注入一致）。
 */
/**
 * 用户禁用的 skill 名单（settings.disabledSkills、按 name 记）。
 * 作用域：全部「可管理」源——app 自管 / 飞书 CLI / 全局 ~/.agents/skills /
 * 项目 <repo>/.agents/skills，同名一关全关；内置恒开不受影响；team 走自己的 skill-states。
 */
export const readDisabledSkills = async (): Promise<Set<string>> => {
  try {
    const result = await readSettingsFile();
    const raw = result.status === "ok" ? result.settings : null;
    const arr = raw?.disabledSkills;
    return new Set(
      Array.isArray(arr) ? arr.filter((s): s is string => typeof s === "string") : [],
    );
  } catch {
    return new Set();
  }
};

/**
 * 团队规范总开关（settings.teamKnowledgeEnabled）——一键隔离 wk 知识库那套。
 * 缺省 / 非 false → true；关了日常 loadSkills / loadSkillsForTask 跳过 knowledge
 *（含按仓自动匹配）。共享 skills/ 无总开关（市场模型、装不装用户按 skill 定）。
 * findSkillByName / readSkillBodyByName 不读此开关（action 挂载直读语义保留）。
 */
export const readTeamKnowledgeEnabled = async (): Promise<boolean> => {
  try {
    const result = await readSettingsFile();
    const raw = result.status === "ok" ? result.settings : null;
    return raw?.teamKnowledgeEnabled !== false;
  } catch {
    return true;
  }
};

/** 给 knowledge/skills 扫出的条目打 kbRoot（库内相对路径解析根） */
const withKbRoot = (
  entries: SkillEntry[],
  kbRoot: string,
): SkillEntry[] => entries.map((e) => ({ ...e, kbRoot }));

export const loadSkills = async (): Promise<SkillEntry[]> => {
  const own = await scanSkillsDir(
    path.join(process.cwd(), FLOWSHIP_OWN_SKILLS_DIR),
  );
  // app 自管 <dataRoot>/skills/（V0.13、设置页管理）
  const app = await scanSkillsDir(getAppSkillsDir());
  // V0.12：内置飞书 CLI 的官方 skills（<dataRoot>/tools/skills、一键安装时落盘）
  const feishuCli = await scanSkillsDir(getToolsSkillsDir());
  // agentskills.io 标准全局目录（用户自装能力；低优先级、被 fe 私有源同名覆盖）
  const globalStd = await scanSkillsDir(getGlobalAgentsSkillsDir());
  // 组共享库：shared 无总开关（市场模型）；knowledge 受团队规范开关控制
  // team 源扫 name 白名单（app / 内置 / 飞书 CLI 不收紧）
  const knowledgeEnabled = await readTeamKnowledgeEnabled();
  const teamGroup = await scanSkillsDir(getTeamLibrarySkillsDir(), {
    enforceTeamName: true,
  });
  const teamKb = knowledgeEnabled
    ? withKbRoot(
        await scanSkillsDir(getTeamLibraryKnowledgeSkillsDir(), {
          enforceTeamName: true,
        }),
        getTeamLibraryKnowledgeRoot(),
      )
    : [];
  // 合并去重（后 set 的覆盖先 set 的、所以低优先级先放）；带来源标记——启停过滤三分：
  //   team → skill-states（enabled=已安装才注入）；内置 → 必备恒开（不查禁用表）；
  //   可管理源（app 自管 / 飞书 CLI / 全局标准 / 项目标准）→ 统一按 settings.disabledSkills
  //   按 name 关——同名多层副本一关全关（设置页「我的」分组与这里的语义一致）。
  // 优先级：app 自管 > 平台自带 > 飞书 CLI > 全局标准 > 项目标准(见 loadSkillsForTask)
  //   > team（team 内：组 skills/ > 知识库 knowledge/skills/）
  type Gate = "team" | "builtin" | "manageable";
  const byName = new Map<string, { entry: SkillEntry; gate: Gate }>();
  for (const s of teamKb) byName.set(s.name, { entry: s, gate: "team" });
  for (const s of teamGroup) byName.set(s.name, { entry: s, gate: "team" });
  // 全局标准目录：低于飞书 CLI（lark 新版压历史副本）、高于 team（用户显式自装优先于公司默认）
  for (const s of globalStd)
    byName.set(s.name, { entry: s, gate: "manageable" });
  for (const s of feishuCli)
    byName.set(s.name, { entry: s, gate: "manageable" });
  for (const s of own) byName.set(s.name, { entry: s, gate: "builtin" });
  for (const s of app) byName.set(s.name, { entry: s, gate: "manageable" });
  // team：单一 owner 的 skill-states（disabled=未安装不注入；不在表里 = 默认已安装、
  // sync 后策略会补写——fail-open 保证首次 sync 前 loader 不空转）
  const disabled = await readDisabledSkills();
  const teamStates = await readTeamSkillStates();
  // 按 name 字母序、稳定输出顺序、方便 prompt 复用 / 调试 diff
  return [...byName.values()]
    .filter(({ entry, gate }) => {
      if (gate === "team") return teamStates[entry.name] !== "disabled";
      if (gate === "builtin") return true; // 内置随包必备、恒开
      return !disabled.has(entry.name); // 可管理源统一一张禁用表
    })
    .map(({ entry }) => entry)
    .sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * 在 knowledge/skills/<category>/<basename>/ 下扫 SKILL.md（目录名精确匹配 basename）。
 * category 不写死枚举——列 knowledge/skills 下一层目录即可。
 */
const scanRepoMatchedTeamSkills = async (
  basenames: string[],
): Promise<SkillEntry[]> => {
  const kbSkillsDir = getTeamLibraryKnowledgeSkillsDir();
  const kbRoot = getTeamLibraryKnowledgeRoot();
  let categories: string[] = [];
  try {
    const ents = await fs.readdir(kbSkillsDir, { withFileTypes: true });
    categories = ents
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const found: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const cat of categories) {
    for (const basename of basenames) {
      const dir = path.join(kbSkillsDir, cat, basename);
      const entries = withKbRoot(
        await scanSkillsDir(dir, { enforceTeamName: true }),
        kbRoot,
      );
      for (const e of entries) {
        if (seen.has(e.name)) continue;
        seen.add(e.name);
        found.push(e);
      }
    }
  }
  return found;
};

/**
 * 任务 / chat 注入用：在 loadSkills() 之上，并入两层——
 *   1. 项目级 agentskills 标准目录 `<repo>/.agents/skills/`（低优先级、base 同名覆盖）；
 *   2. 按仓库 basename 强制并入 knowledge/skills/<cat>/<basename>/ 命中的工程 skill
 *     （即使 skill-states 标 disabled 也加）。
 * 团队规范开关为 false 时跳过第 2 层（与 knowledge 同源）；chat 无仓传 [] ≡ loadSkills + 项目标准目录。
 */
export const loadSkillsForTask = async (
  repoPaths: string[],
): Promise<SkillEntry[]> => {
  const base = await loadSkills();
  const disabled = await readDisabledSkills();

  // 第 1 层：项目级标准目录（每个绑仓各扫一份、同名取先到者；base 同名覆盖；
  // 与其它可管理源同一张 disabledSkills 禁用表——同名一关全关）
  const projStd: SkillEntry[] = [];
  const seenStd = new Set<string>();
  for (const repo of repoPaths) {
    const root = String(repo ?? "").trim();
    if (!root) continue;
    const dir = path.join(root, ".agents", "skills");
    for (const s of await scanSkillsDir(dir)) {
      if (seenStd.has(s.name) || disabled.has(s.name)) continue;
      seenStd.add(s.name);
      projStd.push(s);
    }
  }

  const knowledgeEnabled = await readTeamKnowledgeEnabled();
  if (!knowledgeEnabled) {
    if (projStd.length === 0) return base;
    const byName = new Map(projStd.map((s) => [s.name, s]));
    for (const s of base) byName.set(s.name, s); // base 覆盖项目标准同名
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const basenames = [
    ...new Set(
      repoPaths
        .map((p) => path.basename(String(p ?? "").trim()))
        .filter((b) => !!b && b !== "." && b !== ".."),
    ),
  ];
  const matched = basenames.length
    ? await scanRepoMatchedTeamSkills(basenames)
    : [];
  if (projStd.length === 0 && matched.length === 0) return base;

  // 合并顺序：项目标准目录 → base（fe 私有源 + 全局标准，更高优先级）→ team 强制并入（缺的才加）
  const byName = new Map<SkillEntry["name"], SkillEntry>([
    ...projStd.map((s) => [s.name, s] as const),
    ...base.map((s) => [s.name, s] as const),
  ]);
  for (const s of matched) {
    if (!byName.has(s.name)) byName.set(s.name, s);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * 按名找 skill（自定义 action 主 skill 注入用）。
 * 优先级：app 自管 > 平台自带 > 飞书 CLI > team（与 loadSkills 同名去重一致；
 * 用户自建覆盖平台默认）。
 * 不走 disabledSkills 过滤——action 已显式挂载、关掉开关也不该让壳跑空
 *（推进面板入口另由 filterAdvanceByDisabledAppSkills 拦、历史任务重启仍直读）。
 */
export const findSkillByName = async (
  name: string,
): Promise<SkillEntry | null> => {
  const needle = name.trim();
  if (!needle) return null;
  // 高优先级在前；team 两个目录排最后（team 扫强制 name 白名单）
  const sources: Array<{
    dir: string;
    kbRoot?: string;
    enforceTeamName?: boolean;
  }> = [
    { dir: getAppSkillsDir() },
    { dir: path.join(process.cwd(), FLOWSHIP_OWN_SKILLS_DIR) },
    { dir: getToolsSkillsDir() },
    // 与 loadSkills 优先级一致：全局标准目录排在飞书 CLI 之后、team 之前
    { dir: getGlobalAgentsSkillsDir() },
    { dir: getTeamLibrarySkillsDir(), enforceTeamName: true },
    {
      dir: getTeamLibraryKnowledgeSkillsDir(),
      kbRoot: getTeamLibraryKnowledgeRoot(),
      enforceTeamName: true,
    },
  ];
  for (const { dir, kbRoot, enforceTeamName } of sources) {
    const entries = await scanSkillsDir(
      dir,
      enforceTeamName ? { enforceTeamName: true } : undefined,
    );
    const hit = entries.find((e) => e.name === needle);
    if (hit) return kbRoot ? { ...hit, kbRoot } : hit;
  }
  return null;
};

/**
 * 读 skill 的 SKILL.md 正文（去掉 frontmatter）**外加它所在目录**。
 *
 * 为什么必须连目录一起返：正文里的 `templates/` `references/` `scripts/` 是
 * **相对 SKILL.md 所在目录**的；只把正文字符串注入 prompt（旧行为）等于把
 * 「这段话从哪个文件读出来的」丢了、agent 无从解析这些相对路径。
 * kbRoot 是另一个根（知识库根、解析 `knowledge-base/…` 用）、不能拿它当 skill 目录。
 *
 * 找不到 / 读失败 → null（调用方出「定义缺失」兜底文案）。
 */
export const readSkillBodyByName = async (
  name: string,
): Promise<{ body: string; skillDir: string; kbRoot?: string } | null> => {
  const entry = await findSkillByName(name);
  if (!entry) return null;
  try {
    const raw = await fs.readFile(entry.absPath, "utf-8");
    return {
      body: parseFrontmatter(raw).content.trim(),
      skillDir: path.dirname(entry.absPath),
      ...(entry.kbRoot ? { kbRoot: entry.kbRoot } : {}),
    };
  } catch {
    return null;
  }
};

/**
 * 自管 skill 目录绝对路径提示行（段首第二行）。
 * pi provider 的 agent shell 会被 `stripHostInjectedEnv` 剥掉 FLOWSHIP_DATA_DIR（故意的、安全需要），
 * skill-creator 等需要「写到数据目录 skills/」的 skill 不能依赖该环境变量——
 * 这里把绝对路径直接写进 prompt，agent 无需环境变量就能定位。
 * 路径只含目录位置、不含任何凭证。
 */
export const renderAppSkillsDirHint = (): string =>
  `自管 skill 目录（新建 / 修改自管 skill 就写这里，数据目录下的 skills/）：\`${path.join(getAppSkillsDir(), "<skill名>", "SKILL.md")}\`。`;

/**
 * 有 action 的 skill 在索引里多出来的一行（完整版 / 压缩版共用，口径只有一个源）。
 * 为什么要标：AI 只知道用户嘴里的「上线审查」，不知道它是推进面板里的一个 action、更不知道 id，
 * `advance_next` 就不敢调（2026-11 实例：AI 已经读到 `.flowship-action.json`，仍说「没有清单、调了是猜」）。
 * label 去掉换行：它是用户起的名字，不让它撑成多行、冒充索引里的下一个条目。
 */
export const renderSkillActionLine = (action: {
  id: string;
  label: string;
}): string =>
  `  action: 「${action.label.replace(/\s*\n\s*/g, " ")}」→ custom_action_id=${action.id}`;

/**
 * 索引里只要有一个 skill 带 action，段首就补这一行说明；一个都没有就整行不出现
 * （聊天等不挂 action 的路径，索引一字不变）。
 * 措辞对齐 `_super.md`「点名要跑一个 action」那条：前提是**用户点名**，不是看见 action 行就推进。
 */
export const SKILL_ACTION_LEGEND =
  "带 `action:` 行的 skill 同时挂成了推进面板里的自定义 action：用户点名要跑它时，按 advance_next 的规则登记，`custom_action_id` 直接抄该行的 id。";

/**
 * 把「推进面板里看得见的自定义 action」挂到同名 skill 上（`def.skill === entry.name`，
 * 与 `findSkillByName(def.skill)` 同一命名空间）。
 * 纯函数、不改入参：对不上的条目原样返回同一个对象，对上的返回带 `action` 的新对象。
 * 同一个 skill 对上多条 action（app 优先去重后理论上不会）：取排在前面的。
 */
export const attachActionsToSkills = (
  skills: readonly SkillEntry[],
  actions: ReadonlyArray<{ id: string; label: string; skill: string }>,
): SkillEntry[] => {
  if (actions.length === 0) return [...skills];
  const bySkill = new Map<string, { id: string; label: string }>();
  for (const a of actions) {
    const name = a.skill.trim();
    if (name && !bySkill.has(name)) bySkill.set(name, { id: a.id, label: a.label });
  }
  return skills.map((s) => {
    const action = bySkill.get(s.name);
    return action ? { ...s, action } : s;
  });
};

/**
 * 把 skills 渲染成 prompt 末尾的 [AVAILABLE_SKILLS] 段
 *
 * 段首一行「相对路径解析」+ 每个 skill 2~4 行：
 *   - skill_name
 *   - desc: 单行简介
 *   - path: SKILL.md 绝对路径（agent 调 `read` 工具用）
 *   - action: 挂成了推进 action 的 skill 才有（只在任务会话里挂，见 attachActionsToSkills）
 *   - kbRoot: 知识库根（只有 team knowledge 源有）
 *
 * 段首那行不是废话——skill 自带资源（`templates/` `references/` `scripts/`）在
 * **SKILL.md 所在目录**下，而 kbRoot 指的是知识库根，两个根不是一回事。
 * 旧版只给 kbRoot 且标注「本 skill 内的相对路径以此目录为根解析」，agent 照做把
 * `templates/business/biz-analysis.md` 解析到 `<kbRoot>/templates/…`（不存在）→
 * 读不到团队模板只能自己编章节 → 团队文档门禁全红（2026-07-28 实测）。
 * 解析规则放段首一行、不逐条重复，省 token 也只有一个源。
 *
 * 整段总 token 量预估：N × 80~120 token；N=10 时 ~1k token、可接受
 */
/**
 * 大目录分级压缩渲染（B4）：按公共根目录分组复用前缀、优先保留 action/kbRoot/paths 技能，
 * 避免 150–300+ 技能时线性膨胀或整段清空丢失发现入口。
 */
export const renderSkillsGrouped = (
  skills: SkillEntry[],
  opts?: { maxDescChars?: number; nameOnlyAfter?: number },
): string => {
  if (skills.length === 0) {
    return "（当前没有可用 skill。）";
  }
  const maxDesc = opts?.maxDescChars ?? 80;
  const nameOnlyAfter = opts?.nameOnlyAfter ?? Infinity;
  // 按「SKILL.md 父目录的父目录」分组（同一源根目录下所有 skill 复用一次根前缀）
  const groups = new Map<string, SkillEntry[]>();
  for (const s of skills) {
    const parent = path.dirname(path.dirname(s.absPath));
    const list = groups.get(parent) ?? [];
    list.push(s);
    groups.set(parent, list);
  }
  const lines: string[] = [
    "相对路径解析：各 skill 的 `templates/` `references/` `scripts/` 在其 `SKILL.md` 所在目录下；`kbRoot` 只用于 `knowledge-base/…`。",
    renderAppSkillsDirHint(),
    ...(skills.some((s) => s.action) ? [SKILL_ACTION_LEGEND] : []),
  ];
  let idx = 0;
  for (const [rootDir, entries] of groups) {
    lines.push("", `根目录 \`${rootDir}\`（\`<名>/SKILL.md\`）：`);
    const namesOnly: string[] = [];
    for (const s of entries) {
      const isPriority = Boolean(s.action || s.kbRoot || (s.paths && s.paths.length > 0));
      const flat = s.description.replace(/\n/g, " ").trim();
      const expectedPath = path.join(rootDir, s.name, "SKILL.md");
      const fileMismatch = s.absPath !== expectedPath && s.absPath.toLowerCase() !== expectedPath.toLowerCase();
      if (!isPriority && idx >= nameOnlyAfter && !fileMismatch) {
        namesOnly.push(s.name);
        idx += 1;
        continue;
      }
      const short = maxDesc > 0 && flat.length > maxDesc ? `${flat.slice(0, maxDesc)}…` : flat;
      const extras = [
        fileMismatch ? `path=${s.absPath}` : "",
        s.action ? `action: 「${s.action.label.replace(/\s*\n\s*/g, " ")}」→ custom_action_id=${s.action.id}` : "",
        s.kbRoot ? `kbRoot: ${s.kbRoot}` : "",
        s.paths && s.paths.length > 0 ? `paths: ${s.paths.join(", ")}` : "",
      ].filter(Boolean);
      lines.push(`- ${s.name}: ${short}${extras.length > 0 ? ` | ${extras.join(" | ")}` : ""}`);
      idx += 1;
    }
    if (namesOnly.length > 0) {
      lines.push(`- 其余（读 \`${rootDir}/<名>/SKILL.md\`）：${namesOnly.join("、")}`);
    }
  }
  return lines.join("\n");
};

export const renderSkillsForPrompt = (skills: SkillEntry[]): string => {
  if (skills.length === 0) {
    return "（当前没有可用 skill。平台 skill 放在 Flowship `skills/<name>/SKILL.md`、自管 skill 在能力页管理；也可从 Cursor 导入为自管副本。）";
  }
  // B4: 超过 20 个技能时自动切换按根前缀分组的紧凑索引，避免线性膨胀撑爆上下文
  if (skills.length > 20) {
    return renderSkillsGrouped(skills, { maxDescChars: 60, nameOnlyAfter: 40 });
  }
  const lines: string[] = [
    "相对路径解析：skill 内 `templates/` `references/` `scripts/` 在其 `path` 所在目录下用 `read` 读；`kbRoot` 只解析 `knowledge-base/…`。",
    renderAppSkillsDirHint(),
    ...(skills.some((s) => s.action) ? [SKILL_ACTION_LEGEND] : []),
    "",
  ];
  for (const s of skills) {
    lines.push(`- **${s.name}**`);
    lines.push(`  desc: ${s.description.replace(/\n/g, " ")}`);
    lines.push(`  path: ${s.absPath}`);
    if (s.action) {
      lines.push(renderSkillActionLine(s.action));
    }
    if (s.kbRoot) {
      lines.push(`  kbRoot: ${s.kbRoot}`);
    }
    if (s.paths && s.paths.length > 0) {
      lines.push(`  paths: ${s.paths.join(", ")}`);
    }
  }
  return lines.join("\n");
};
