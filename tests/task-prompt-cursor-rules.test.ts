/**
 * task super prompt 里 Cursor 专属的两段 + 「0 份上下文文档整段不注入」+ `[TASK_UPDATED]` 描述对账。
 * 真调 buildSuperPromptWithBudget / buildInitialPrompt（不是源码字符串断言）；接线和模板另用源码 / 文件断言补一层。
 *
 * 为什么只对 Cursor 后端注入：
 * - 「Cursor 账号级 User Rules 忽略声明」：账号级规则是 Cursor 服务端按 API key 归属账号注入 SDK agent 上下文的（settingSources:[] 关不掉），
 *   pi / 自定义后端不走 Cursor 账号，对它们这句声明是纯噪音；
 * - 「项目规则（必读）」：Cursor 链路 settingSources:[]，仓库根的 AGENTS.md 一个都不会自动进入上下文 → 有几个列几个；
 *   pi 链路的 resource-loader 只从 cwd 往上找（cwd 及其祖先目录里的会带上、子目录里的不会）→ 单仓（cwd = 仓库根）不用补，
 *   多仓（cwd = 各仓的公共父目录，各仓根都在它下面）一个都带不上、照样要列（审代码 r28 P2-3；此前按后端一刀切「pi 一律不补」）。
 *   chat 与 task 用同一套选择 / 文案（task-prompts 的 selectProjectRulesFiles / formatProjectRulesSection）。
 *
 * 默认值（不传 isCursorBackend）= true：保持旧行为，漏传的调用方多一句声明比少一句强。
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { __buildChatInitialPromptForTest } from "@/lib/server/chat-runner";
import {
  CURSOR_ACCOUNT_RULES_NOTE,
  PROJECT_RULES_FILE_CANDIDATES,
  buildSuperPromptWithBudget,
  buildTaskUpdateHint,
  captureTaskFieldsSnapshot,
  findProjectRulesFile,
  formatProjectRulesSection,
  isAutoLoadedByPi,
  renderProjectRulesSection,
  selectProjectRulesFiles,
} from "@/lib/server/task-prompts";
import type { Task } from "@/lib/types";

import { readSource } from "./helpers/source-text";

const ROOT = path.resolve(import.meta.dirname, "..");
const TMP_ROOT = path.join(os.tmpdir(), `fe-task-prompt-cursor-rules-${Date.now()}`);
const DIR_WITH = path.join(TMP_ROOT, "repo-with-agents");
const DIR_WITH_2 = path.join(TMP_ROOT, "repo-with-agents-2");
const DIR_WITHOUT = path.join(TMP_ROOT, "repo-without-agents");

beforeAll(async () => {
  for (const d of [DIR_WITH, DIR_WITH_2, DIR_WITHOUT]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(DIR_WITH, "AGENTS.md"), "# rules\n");
  await fs.writeFile(path.join(DIR_WITH_2, "AGENTS.md"), "# rules 2\n");
});
afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

const ACCOUNT_RULES = "Cursor 账号级 User Rules";
const PROJECT_RULES = "## 项目规则（必读）";
/** 带 "## " 前缀 = 只匹配章节标题本身：action-plan 的文案里也会提到「用户提供的上下文文档」这个章节名，不带前缀会误伤 */
const CONTEXT_DOCS_HEADING = "## 用户提供的上下文文档";

const taskOf = (repoPaths: string[], extra: Record<string, unknown> = {}): Task =>
  ({
    id: "t_task_cursor_rules",
    title: "cursor rules",
    mode: "task",
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths,
    createdAt: 1,
    updatedAt: 1,
    events: [],
    ...extra,
  }) as unknown as Task;

const firstAction = () => ({
  action: {
    id: "act_1",
    n: 1,
    type: "plan",
    status: "pending",
    userInstruction: "",
    artifactPath: "actions/1-plan.md",
    startedAt: null,
    endedAt: null,
  } as never,
  userInstruction: "",
});

/** isCursorBackend 不传 = 走默认值；budget 传 undefined 同理 */
const build = async (task: Task, isCursorBackend?: boolean, budget?: number): Promise<string> =>
  (await buildSuperPromptWithBudget(task, [], firstAction(), "", "", "", "", budget, isCursorBackend)).prompt;

const TEXT_DOC = { id: "doc_1", type: "text", title: "需求说明", content: "这是一份需求", createdAt: 1 };

describe("Cursor 账号级 User Rules 忽略声明（task）：只对 Cursor 后端注入", () => {
  it("默认（不传）= Cursor：带完整声明，且夹在「用户规则」与「核心机制」之间", async () => {
    const p = await build(taskOf([]));
    expect(p).toContain(CURSOR_ACCOUNT_RULES_NOTE);
    expect(p.indexOf("## 用户规则（必遵守）")).toBeLessThan(p.indexOf(ACCOUNT_RULES));
    expect(p.indexOf(ACCOUNT_RULES)).toBeLessThan(p.indexOf("## 核心机制"));
  });

  it("显式 Cursor 同默认；pi / 自定义后端：整句都不带（那个注入只有 Cursor 服务端会做）", async () => {
    expect(await build(taskOf([]), true)).toContain(CURSOR_ACCOUNT_RULES_NOTE);
    const p = await build(taskOf([]), false);
    expect(p).not.toContain(ACCOUNT_RULES);
    expect(p).not.toContain(CURSOR_ACCOUNT_RULES_NOTE);
  });

  it("条件注入没误伤相邻章节：两种后端「用户规则」「核心机制」都还在", async () => {
    for (const cursor of [true, false]) {
      const p = await build(taskOf([]), cursor);
      expect(p, String(cursor)).toContain("## 用户规则（必遵守）");
      expect(p, String(cursor)).toContain("## 核心机制：工具 + 消息循环");
    }
  });

  it("两种后端的 prompt 里都没有「（未提供）」：模板变量（cursorAccountRulesNote / projectRulesSection）漏了传参，渲染器会拿它占位、漏进 pi 的 prompt（审代码 r28 P2-4）", async () => {
    for (const cursor of [true, false]) {
      expect(await build(taskOf([DIR_WITH]), cursor), `task ${cursor}`).not.toContain("（未提供）");
    }
    const chat = (cursor: boolean): string =>
      __buildChatInitialPromptForTest(taskOf([], { id: "t_chat_unprovided", mode: "chat" }), [], "（用户规则占位）", { text: "hi" }, "", "", "", "", cursor, { turns: [], truncated: false });
    for (const cursor of [true, false]) expect(chat(cursor), `chat ${cursor}`).not.toContain("（未提供）");
  });

  it("声明文案的关键语义留着（忽略 / 不适用于 Flowship / 只认上面那一节）——别被人当成冗余改丢", () => {
    expect(CURSOR_ACCOUNT_RULES_NOTE).toContain("不适用于 Flowship");
    expect(CURSOR_ACCOUNT_RULES_NOTE).toContain("一律忽略");
    // 「上面这一节」会随位置漂移：task 的 `_super.md` 里它与「用户规则」之间夹着「项目规则（必读）」，指代会错到项目规则上（第 28 轮评审 P3）→ 点名章节标题
    expect(CURSOR_ACCOUNT_RULES_NOTE).toContain("只有「用户规则（必遵守）」那一节");
    expect(CURSOR_ACCOUNT_RULES_NOTE).not.toContain("上面这一节");
  });

  it("chat 与 task 共用同一份声明（单一源）：chat 的 Cursor 起手 prompt 里是同一个常量，pi 里没有", () => {
    const chat = (cursor: boolean): string =>
      __buildChatInitialPromptForTest(
        taskOf([], { id: "t_chat_cursor_rules", mode: "chat" }),
        [],
        "（用户规则占位）",
        { text: "hi" },
        "",
        "",
        "",
        "",
        cursor,
        { turns: [], truncated: false },
      );
    expect(chat(true)).toContain(CURSOR_ACCOUNT_RULES_NOTE);
    expect(chat(false)).not.toContain(ACCOUNT_RULES);
    // 声明里点名的章节标题在 chat 里真的存在、且排在声明之前（task 侧由上面「位置」用例钉着）——改标题要连声明一起改
    expect(chat(true).indexOf("## 用户规则（必遵守）")).toBeGreaterThanOrEqual(0);
    expect(chat(true).indexOf("## 用户规则（必遵守）")).toBeLessThan(chat(true).indexOf(CURSOR_ACCOUNT_RULES_NOTE));
  });
});

describe("「项目规则（必读）」（task）：Cursor 全列、pi 只补够不着的；只列真有 AGENTS.md 的工作路径", () => {
  it("Cursor + 仓库根有 AGENTS.md：带该段并列出绝对路径；位置在「用户规则」之后、Cursor 声明之前", async () => {
    const p = await build(taskOf([DIR_WITH]), true);
    expect(p).toContain(PROJECT_RULES);
    expect(p).toContain(`- \`${path.join(DIR_WITH, "AGENTS.md")}\``);
    expect(p).toContain("必须先用 read 工具读一次");
    expect(p.indexOf("## 用户规则（必遵守）")).toBeLessThan(p.indexOf(PROJECT_RULES));
    expect(p.indexOf(PROJECT_RULES)).toBeLessThan(p.indexOf(ACCOUNT_RULES));
  });

  it("多仓：只列有 AGENTS.md 的那几个，没有的不列", async () => {
    const p = await build(taskOf([DIR_WITH, DIR_WITHOUT, DIR_WITH_2]), true);
    expect(p).toContain(path.join(DIR_WITH, "AGENTS.md"));
    expect(p).toContain(path.join(DIR_WITH_2, "AGENTS.md"));
    expect(p).not.toContain(path.join(DIR_WITHOUT, "AGENTS.md"));
  });

  it("Cursor + 没有任何 AGENTS.md / 没绑仓库：整段不注入（空串不占位）", async () => {
    for (const repos of [[DIR_WITHOUT], []]) {
      const p = await build(taskOf(repos), true);
      expect(p, repos.join()).not.toContain(PROJECT_RULES);
    }
  });

  it("pi / 自定义后端 + 单仓：仓库根有 AGENTS.md 也不补（cwd 就是仓库根，resource-loader 会自动注入，补了就重复）", async () => {
    const p = await build(taskOf([DIR_WITH]), false);
    expect(p).not.toContain(PROJECT_RULES);
    expect(p).not.toContain(path.join(DIR_WITH, "AGENTS.md"));
  });

  it("pi / 自定义后端 + 多仓：cwd 是公共父目录，各仓根的 AGENTS.md 都在它下面、resource-loader 够不着 → 照样列（只列真有的）", async () => {
    // 审代码 r28 P2-3：此前 pi 一律不补，多仓 pi 任务全程看不到各仓约定；注释还拿单仓夹具把「pi 会自动加载」钉成了测试
    const p = await build(taskOf([DIR_WITH, DIR_WITHOUT, DIR_WITH_2]), false);
    expect(p).toContain(PROJECT_RULES);
    expect(p).toContain(`- \`${path.join(DIR_WITH, "AGENTS.md")}\``);
    expect(p).toContain(`- \`${path.join(DIR_WITH_2, "AGENTS.md")}\``);
    expect(p).not.toContain(path.join(DIR_WITHOUT, "AGENTS.md"));
    // pi 仍没有 Cursor 账号级声明（两段是独立的条件）
    expect(p).not.toContain(ACCOUNT_RULES);
  });

  it("多仓里没有任何 AGENTS.md：pi 也不注入（空串不占位）", async () => {
    expect(await build(taskOf([DIR_WITHOUT, path.join(TMP_ROOT, "repo-without-agents-b")]), false)).not.toContain(PROJECT_RULES);
  });

  it("同一个多仓任务：Cursor 与 pi 列出的文件相同（多仓时两个后端都没有自动加载）；单仓：Cursor 列、pi 不列", async () => {
    const multi = taskOf([DIR_WITH, DIR_WITH_2]);
    expect(await renderProjectRulesSection(multi, false)).toBe(await renderProjectRulesSection(multi, true));
    const single = taskOf([DIR_WITH]);
    expect(await renderProjectRulesSection(single, true)).toContain(path.join(DIR_WITH, "AGENTS.md"));
    expect(await renderProjectRulesSection(single, false)).toBe("");
  });

  it("renderProjectRulesSection 的产物形状：标题 + 一句说明 + 每个文件一行列表（不传后端 = Cursor，保持旧行为）", async () => {
    const s = await renderProjectRulesSection(taskOf([DIR_WITH, DIR_WITH_2]));
    const lines = s.split("\n");
    expect(lines[0]).toBe(PROJECT_RULES);
    expect(lines.filter((l) => l.startsWith("- `"))).toEqual([
      `- \`${path.join(DIR_WITH, "AGENTS.md")}\``,
      `- \`${path.join(DIR_WITH_2, "AGENTS.md")}\``,
    ]);
    expect(await renderProjectRulesSection(taskOf([DIR_WITHOUT]))).toBe("");
  });

  it("取的是「工作路径」getTaskWorkRepoPaths（隔离任务 = worktree 路径），不是原仓库路径（源码形状；行为版见下面「隔离 task」一组）", () => {
    const src = readSource("src/lib/server/task-prompts.ts");
    const at = src.indexOf("export const renderProjectRulesSection");
    expect(at).toBeGreaterThan(0);
    const body = src.slice(at, at + 900);
    expect(body).toContain("getTaskWorkRepoPaths(task)");
    expect(body).not.toContain("task.repoPaths");
  });
});

describe("isAutoLoadedByPi / selectProjectRulesFiles：按 pi resource-loader 的真实规则（只从 cwd 往上找）判定", () => {
  const A = path.join(path.sep, "work", "proj");
  it("文件在 cwd 本身 / cwd 的祖先目录 → 会被自动带上", () => {
    expect(isAutoLoadedByPi(path.join(A, "AGENTS.md"), A)).toBe(true);
    expect(isAutoLoadedByPi(path.join(path.sep, "work", "AGENTS.md"), A)).toBe(true);
    expect(isAutoLoadedByPi(path.join(path.sep, "AGENTS.md"), A)).toBe(true);
    // cwd 带尾斜杠 / 含 .. 也按规整后的路径算
    expect(isAutoLoadedByPi(path.join(A, "AGENTS.md"), `${A}${path.sep}`)).toBe(true);
    expect(isAutoLoadedByPi(path.join(A, "AGENTS.md"), path.join(A, "sub", ".."))).toBe(true);
  });

  it("文件在 cwd 的子目录 / 兄弟目录 / 名字只是前缀相同的目录 → 够不着", () => {
    expect(isAutoLoadedByPi(path.join(A, "repo-a", "AGENTS.md"), A)).toBe(false);
    expect(isAutoLoadedByPi(path.join(A, "repo-a", "deep", "AGENTS.md"), A)).toBe(false);
    expect(isAutoLoadedByPi(path.join(path.sep, "work", "other", "AGENTS.md"), A)).toBe(false);
    // 前缀陷阱：/work/proj-2 不是 /work/proj 的祖先、也不是子孙
    expect(isAutoLoadedByPi(path.join(path.sep, "work", "proj-2", "AGENTS.md"), A)).toBe(false);
    expect(isAutoLoadedByPi(path.join(path.sep, "work", "pro", "AGENTS.md"), A)).toBe(false);
    expect(isAutoLoadedByPi(path.join(A, "..foo", "AGENTS.md"), A)).toBe(false);
  });

  it("目录名恰好以 .. 开头（..foo）也不误判：cwd 在 ..foo 里、文件在它的祖先 → 仍是自动带上（粗判 startsWith('..') 会把 ../..foo 型的相对路径当成「往上跳」）", () => {
    expect(isAutoLoadedByPi(path.join(A, "AGENTS.md"), path.join(A, "..foo"))).toBe(true);
    expect(isAutoLoadedByPi(path.join(A, "..foo", "AGENTS.md"), path.join(A, "..foo"))).toBe(true);
  });

  it("selectProjectRulesFiles：Cursor 一个不筛；pi / 自定义后端只留够不着的", () => {
    const own = path.join(A, "AGENTS.md");
    const sub1 = path.join(A, "a", "AGENTS.md");
    const sub2 = path.join(A, "b", "AGENTS.md");
    expect(selectProjectRulesFiles([own, sub1, sub2], A, true)).toEqual([own, sub1, sub2]);
    expect(selectProjectRulesFiles([own, sub1, sub2], A, false)).toEqual([sub1, sub2]);
    expect(selectProjectRulesFiles([], A, false)).toEqual([]);
  });

  it("formatProjectRulesSection：空 = 空串；非空 = 标题 + 说明 + 每个文件一行", () => {
    expect(formatProjectRulesSection([])).toBe("");
    const s = formatProjectRulesSection(["/x/AGENTS.md", "/y/AGENTS.md"]);
    expect(s.split("\n")[0]).toBe(PROJECT_RULES);
    expect(s).toContain("- `/x/AGENTS.md`\n- `/y/AGENTS.md`");
  });
});

describe("「项目规则（必读）」（chat）：与 task 同一套选择 / 文案；多仓逐仓列（此前只查「公共父目录/AGENTS.md」一个文件）", () => {
  const chat = (repoPaths: string[], cursor: boolean): string =>
    __buildChatInitialPromptForTest(
      taskOf(repoPaths, { id: "t_chat_project_rules", mode: "chat" }),
      [],
      "（用户规则占位）",
      { text: "hi" },
      "",
      "",
      "",
      "",
      cursor,
      { turns: [], truncated: false },
    );

  it("单仓：Cursor 列出该仓的 AGENTS.md（与 task 同款列表文案）；pi 不列（cwd = 仓库根，会自动注入）", () => {
    const c = chat([DIR_WITH], true);
    expect(c).toContain(PROJECT_RULES);
    expect(c).toContain(formatProjectRulesSection([path.join(DIR_WITH, "AGENTS.md")]));
    expect(chat([DIR_WITH], false)).not.toContain(PROJECT_RULES);
  });

  it("多仓：Cursor 与 pi 都逐仓列出有 AGENTS.md 的那几个，没有的不列（此前多仓时一个都不列）", () => {
    for (const cursor of [true, false]) {
      const c = chat([DIR_WITH, DIR_WITHOUT, DIR_WITH_2], cursor);
      expect(c, String(cursor)).toContain(
        formatProjectRulesSection([path.join(DIR_WITH, "AGENTS.md"), path.join(DIR_WITH_2, "AGENTS.md")]),
      );
      expect(c, String(cursor)).not.toContain(path.join(DIR_WITHOUT, "AGENTS.md"));
    }
  });

  it("没有 AGENTS.md / 没绑工作目录：不注入", () => {
    for (const cursor of [true, false]) {
      expect(chat([DIR_WITHOUT], cursor), `without ${cursor}`).not.toContain(PROJECT_RULES);
      expect(chat([], cursor), `unbound ${cursor}`).not.toContain(PROJECT_RULES);
    }
  });

  it("chat-runner 不再自己拼一份「项目规则」文案：走 task-prompts 的 selectProjectRulesFiles / formatProjectRulesSection（单一源）", () => {
    const src = readSource("src/lib/server/chat-runner.ts");
    expect(src).toContain("selectProjectRulesFiles(");
    expect(src).toContain("formatProjectRulesSection(");
    expect(src).not.toContain("## 项目规则（必读）");
    expect(src).not.toContain("本任务绑定了工作目录，其中的");
  });
});

describe("项目规则文件的挑选 findProjectRulesFile：口径与 pi 的 AGENTS 家族一致（第 38 轮评审 P3-8）", () => {
  const OVERRIDE_DIR = path.join(TMP_ROOT, "repo-with-override"); // AGENTS.override.md + AGENTS.md
  const CLAUDE_ONLY_DIR = path.join(TMP_ROOT, "repo-claude-only"); // 只有 CLAUDE.md
  const FAKE_OVERRIDE_DIR = path.join(TMP_ROOT, "repo-fake-override"); // 名叫 AGENTS.override.md 的是目录，真文件是 AGENTS.md
  const UPPER_ONLY_DIR = path.join(TMP_ROOT, "repo-agents-upper-only"); // 只有 AGENTS.MD（大写扩展名）

  beforeAll(async () => {
    await fs.mkdir(UPPER_ONLY_DIR, { recursive: true });
    await fs.writeFile(path.join(UPPER_ONLY_DIR, "AGENTS.MD"), "# upper\n");
    await fs.mkdir(OVERRIDE_DIR, { recursive: true });
    await fs.writeFile(path.join(OVERRIDE_DIR, "AGENTS.md"), "# base\n");
    await fs.writeFile(path.join(OVERRIDE_DIR, "AGENTS.override.md"), "# override\n");
    await fs.mkdir(CLAUDE_ONLY_DIR, { recursive: true });
    await fs.writeFile(path.join(CLAUDE_ONLY_DIR, "CLAUDE.md"), "# claude\n");
    await fs.mkdir(path.join(FAKE_OVERRIDE_DIR, "AGENTS.override.md"), { recursive: true });
    await fs.writeFile(path.join(FAKE_OVERRIDE_DIR, "AGENTS.md"), "# real\n");
  });

  it("同目录里有 AGENTS.override.md：挑它、不挑 AGENTS.md（pi 每个目录只加载第一个存在的）；只有 AGENTS.md → 挑 AGENTS.md；都没有 → null", () => {
    expect(findProjectRulesFile(OVERRIDE_DIR)).toBe(path.join(OVERRIDE_DIR, "AGENTS.override.md"));
    expect(findProjectRulesFile(DIR_WITH)).toBe(path.join(DIR_WITH, "AGENTS.md"));
    expect(findProjectRulesFile(DIR_WITHOUT)).toBeNull();
    expect(findProjectRulesFile(path.join(TMP_ROOT, "not-there"))).toBeNull(); // 目录不存在也不抛
  });

  it("名字对但不是文件（目录）的候选被跳过，往后找真正的文件", () => {
    expect(findProjectRulesFile(FAKE_OVERRIDE_DIR)).toBe(path.join(FAKE_OVERRIDE_DIR, "AGENTS.md"));
  });

  it("候选顺序常量：AGENTS.override.md → AGENTS.md → AGENTS.MD——优先级只由这个数组决定，不靠文件系统怎么处理大小写；不含 CLAUDE.*（有意不认）", () => {
    // AGENTS.md 与 AGENTS.MD 在大小写不敏感的文件系统（macOS / Windows 默认）上不能同目录共存、没法用文件造出「两者都在」，所以优先级钉在常量上；
    // 与 pi 的候选逐项对拍见 tests/project-rules-pi-parity.test.ts
    expect([...PROJECT_RULES_FILE_CANDIDATES]).toEqual(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD"]);
  });

  it("目录里只有 AGENTS.MD（大写扩展名）：挑到它", async () => {
    // 前提用 readdir 的精确文件名核对（existsSync 在大小写不敏感的文件系统上大小写都说「在」）：磁盘上真的是 AGENTS.MD，没被规范成 AGENTS.md
    expect(await fs.readdir(UPPER_ONLY_DIR)).toEqual(["AGENTS.MD"]);
    const got = findProjectRulesFile(UPPER_ONLY_DIR);
    expect(got).not.toBeNull();
    // 不敏感的文件系统上 AGENTS.md 候选会先命中同一个文件，返回的路径写法是候选名（AGENTS.md）而不是磁盘真名：所以不区分大小写比名字、再按内容确认读到的就是它
    expect(path.dirname(got!)).toBe(UPPER_ONLY_DIR);
    expect(path.basename(got!).toLowerCase()).toBe("agents.md");
    expect(await fs.readFile(got!, "utf8")).toBe("# upper\n");
  });

  it("只有 CLAUDE.md 的仓库：不在 Flowship 的项目规则机制里（有意不扩，见 PROJECT_RULES_FILE_CANDIDATES 的注释）→ null", () => {
    expect(findProjectRulesFile(CLAUDE_ONLY_DIR)).toBeNull();
  });

  it("task（Cursor / pi 多仓）与 chat 都列 override、不列被它顶掉的 AGENTS.md", async () => {
    const overrideFile = path.join(OVERRIDE_DIR, "AGENTS.override.md");
    const baseFile = path.join(OVERRIDE_DIR, "AGENTS.md");
    for (const cursor of [true, false]) {
      const section = await renderProjectRulesSection(taskOf([OVERRIDE_DIR, DIR_WITH]), cursor);
      expect(section, `task ${cursor}`).toContain(`- \`${overrideFile}\``);
      expect(section, `task ${cursor}`).toContain(`- \`${path.join(DIR_WITH, "AGENTS.md")}\``);
      expect(section, `task ${cursor}`).not.toContain(baseFile);
      const prompt = await build(taskOf([OVERRIDE_DIR, DIR_WITH]), cursor);
      expect(prompt, `prompt ${cursor}`).toContain(`- \`${overrideFile}\``);
      expect(prompt, `prompt ${cursor}`).not.toContain(baseFile);
      const chatPrompt = __buildChatInitialPromptForTest(
        taskOf([OVERRIDE_DIR, DIR_WITH], { id: "t_chat_override", mode: "chat" }),
        [],
        "（用户规则占位）",
        { text: "hi" },
        "",
        "",
        "",
        "",
        cursor,
        { turns: [], truncated: false },
      );
      expect(chatPrompt, `chat ${cursor}`).toContain(`- \`${overrideFile}\``);
      expect(chatPrompt, `chat ${cursor}`).not.toContain(baseFile);
    }
  });

  it("单仓 + pi：仓库根有 override 时同样不补（pi 加载的就是它，目录在 cwd 上）；Cursor 列 override", async () => {
    expect(await renderProjectRulesSection(taskOf([OVERRIDE_DIR]), false)).toBe("");
    expect(await renderProjectRulesSection(taskOf([OVERRIDE_DIR]), true)).toContain(path.join(OVERRIDE_DIR, "AGENTS.override.md"));
  });
});

describe("隔离 task（git worktree）：项目规则取的是 worktree 里的文件、不是原仓库里的（行为用例，第 38 轮评审 P3-8）", () => {
  const DATA = path.join(TMP_ROOT, "data-iso");
  const TASK_ID = "t_iso_rules";
  const ORIG_A = path.join(TMP_ROOT, "orig", "svc-a");
  const ORIG_B = path.join(TMP_ROOT, "orig", "svc-b");
  const ORIG_C = path.join(TMP_ROOT, "orig", "svc-c");
  const wt = (name: string) => path.join(DATA, "worktrees", TASK_ID, name);
  let prevDataDir: string | undefined;

  const iso = (repoPaths: string[]): Task => taskOf(repoPaths, { id: TASK_ID, isolateWorktree: true });

  beforeAll(async () => {
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    process.env.FLOWSHIP_DATA_DIR = DATA;
    for (const d of [ORIG_A, ORIG_B, ORIG_C, wt("svc-a"), wt("svc-b"), wt("svc-c")]) await fs.mkdir(d, { recursive: true });
    for (const d of [ORIG_A, ORIG_B, ORIG_C]) await fs.writeFile(path.join(d, "AGENTS.md"), "# orig\n");
    await fs.writeFile(path.join(wt("svc-a"), "AGENTS.md"), "# wt a\n");
    await fs.writeFile(path.join(wt("svc-b"), "AGENTS.override.md"), "# wt b override\n"); // worktree 分支上只有 override
    // svc-c 的 worktree 里没有任何规则文件（分支上没有）：原仓库里有也不能越过去读
  });
  afterAll(() => {
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
  });

  it("多仓：两个后端都列 worktree 里的文件（含只有 override 的那个），一个原仓库路径都不出现；worktree 里没有规则文件的仓不列、不回退到原仓库", async () => {
    for (const cursor of [true, false]) {
      const section = await renderProjectRulesSection(iso([ORIG_A, ORIG_B, ORIG_C]), cursor);
      expect(section, String(cursor)).toContain(`- \`${path.join(wt("svc-a"), "AGENTS.md")}\``);
      expect(section, String(cursor)).toContain(`- \`${path.join(wt("svc-b"), "AGENTS.override.md")}\``);
      expect(section, String(cursor)).not.toContain(wt("svc-c"));
      for (const orig of [ORIG_A, ORIG_B, ORIG_C]) expect(section, `${cursor} ${orig}`).not.toContain(orig);
      const prompt = await build(iso([ORIG_A, ORIG_B, ORIG_C]), cursor);
      expect(prompt, `prompt ${cursor}`).toContain(path.join(wt("svc-a"), "AGENTS.md"));
      for (const orig of [ORIG_A, ORIG_B, ORIG_C]) expect(prompt.includes(path.join(orig, "AGENTS.md")), `prompt ${cursor} ${orig}`).toBe(false);
    }
  });

  it("单仓：cwd 就是 worktree 本身——Cursor 列 worktree 里的文件；pi 不补（resource-loader 会从 cwd 自动带上）", async () => {
    expect(await renderProjectRulesSection(iso([ORIG_A]), true)).toContain(path.join(wt("svc-a"), "AGENTS.md"));
    expect(await renderProjectRulesSection(iso([ORIG_A]), true)).not.toContain(path.join(ORIG_A, "AGENTS.md"));
    expect(await renderProjectRulesSection(iso([ORIG_A]), false)).toBe("");
  });

  it("对照：不隔离的同款任务取的是原仓库里的文件（证明上面的用例不是空转）", async () => {
    const section = await renderProjectRulesSection(taskOf([ORIG_A, ORIG_B], { id: TASK_ID }), true);
    expect(section).toContain(path.join(ORIG_A, "AGENTS.md"));
    expect(section).not.toContain(wt("svc-a"));
  });
});

describe("「项目规则（必读）」文案：两种触发时机都写（第 38 轮评审 P3-8）", () => {
  it("回答涉及仓库的问题前、动手改前都要先读：chat 常常只是答疑，只写「动手改前」会让它回答仓库问题时跳过约定", () => {
    const s = formatProjectRulesSection(["/x/AGENTS.md"]);
    expect(s).toContain("回答涉及某个仓库的问题");
    expect(s).toContain("动手改它的代码 / 文档前");
    expect(s).toContain("必须先用 read 工具读一次");
    expect(s).toContain("AGENTS.override.md");
  });

  it("chat 与 task 的真实 prompt 里都是这同一段话（单一源）", async () => {
    const section = formatProjectRulesSection([path.join(DIR_WITH, "AGENTS.md")]);
    const chatPrompt = __buildChatInitialPromptForTest(
      taskOf([DIR_WITH], { id: "t_chat_wording", mode: "chat" }),
      [],
      "（用户规则占位）",
      { text: "hi" },
      "",
      "",
      "",
      "",
      true,
      { turns: [], truncated: false },
    );
    expect(chatPrompt).toContain(section);
    expect(await build(taskOf([DIR_WITH]), true)).toContain(section);
  });
});

describe("预算统计按真实注入量算", () => {
  it("Cursor 后端：两段的字节计入 perSectionBytes / totalBytes；pi / 自定义后端：都是 0", async () => {
    const run = (cursor: boolean) =>
      buildSuperPromptWithBudget(taskOf([DIR_WITH]), [], firstAction(), "", "", "", "", undefined, cursor);
    const cursor = await run(true);
    const pi = await run(false);
    expect(cursor.perSectionBytes["cursorAccountRulesNote"]).toBe(Buffer.byteLength(CURSOR_ACCOUNT_RULES_NOTE, "utf-8"));
    expect(cursor.perSectionBytes["projectRulesSection"]).toBeGreaterThan(0);
    expect(pi.perSectionBytes["cursorAccountRulesNote"]).toBe(0);
    expect(pi.perSectionBytes["projectRulesSection"]).toBe(0);
    expect(cursor.totalBytes).toBeGreaterThan(pi.totalBytes);
  });

  it("pi + 多仓：项目规则段照样计字节（账号级声明仍是 0）", async () => {
    const pi = await buildSuperPromptWithBudget(taskOf([DIR_WITH, DIR_WITH_2]), [], firstAction(), "", "", "", "", undefined, false);
    expect(pi.perSectionBytes["projectRulesSection"]).toBeGreaterThan(0);
    expect(pi.perSectionBytes["cursorAccountRulesNote"]).toBe(0);
  });
});

describe("接线与模板", () => {
  it("task-runner 把 isCursorProvider(createdProviderId) 原样（不取反）作为 buildSuperPromptWithBudget 的最后一个实参（不传就永远走默认 Cursor）", () => {
    const src = readSource("src/lib/server/task-runner.ts");
    const at = src.indexOf("buildSuperPromptWithBudget(");
    expect(at).toBeGreaterThan(0);
    const call = src.slice(at, at + 1800);
    // 位置：作为调用的最后一个实参（前面只允许逗号 / 注释行，后面只允许尾逗号和收口括号）。极性：不能被取反——
    // 取反后 Cursor 反而不带声明和项目规则、pi 反而带，而「包含这段子串」的断言照样绿（审代码 r28 P2-4）
    // 允许末尾追加可选 extraOpts（backendKind / gitlabState），isCursorProvider(createdProviderId) 仍须原样不取反
    expect(call).toMatch(/,\s*(?:\/\/[^\n]*\n\s*)*isCursorProvider\(createdProviderId\)\s*,\s*\{[^}]*backendKind:[^}]*\}\s*,?\s*\)/);
    expect(call).not.toMatch(/!\s*isCursorProvider\(/);
  }, 20_000);

  it("chat-runner 把 isCursorProvider(providerId) 原样（不取反）传给 buildInitialPrompt——调用点实参的接线（行为由上面 __buildChatInitialPromptForTest 的用例钉；这一跳此前没有任何测试）", () => {
    const src = readSource("src/lib/server/chat-runner.ts");
    const at = src.indexOf("const initialPrompt = buildInitialPrompt(");
    expect(at).toBeGreaterThan(0);
    const call = src.slice(at, at + 700);
    // 后面新增了保活通道的专业实参（loop-wait curl），所以只钉到 keepAliveOn 为止；极性与顺序不变
    expect(call).toMatch(
      /companyEnvBriefSection,\s*isCursorProvider\(providerId\),\s*historyInject,\s*keepAliveOn,/,
    );
    expect(call).not.toMatch(/!\s*isCursorProvider\(/);
  });

  it("chat-runner 用同一个常量，没有第二份内联文案", () => {
    const chat = readSource("src/lib/server/chat-runner.ts");
    expect(chat).toContain("CURSOR_ACCOUNT_RULES_NOTE");
    expect(chat).not.toContain(ACCOUNT_RULES);
  });

  it("_super.md 用两个模板变量，不再内联声明", async () => {
    const md = await fs.readFile(path.join(ROOT, "prompts/_super.md"), "utf-8");
    expect(md).toContain("{{cursorAccountRulesNote}}");
    expect(md).toContain("{{projectRulesSection}}");
    expect(md).not.toContain(ACCOUNT_RULES);
  });
});

describe("0 份上下文文档：整段不注入（有文档时照旧）", () => {
  it("task：0 份没有「（0 份）」章节，也没有「摸资料」那句；有 1 份时章节还在、带标题", async () => {
    const empty = await build(taskOf([]));
    expect(empty).not.toContain(CONTEXT_DOCS_HEADING);
    expect(empty).not.toContain("摸资料");
    const one = await build(taskOf([], { contextDocs: [TEXT_DOC] }));
    expect(one).toContain(`${CONTEXT_DOCS_HEADING}（1 份）`);
    expect(one).toContain("需求说明");
  });

  it("task：预算极小时 0 份也不会冒出「共 0 份、已因预算裁剪」的怪占位", async () => {
    const p = await build(taskOf([]), true, 1);
    expect(p).not.toContain(CONTEXT_DOCS_HEADING);
    expect(p).not.toContain("共 0 份");
  });

  it("chat：同样 0 份不注入、有文档照常注入", () => {
    const chat = (extra: Record<string, unknown>): string =>
      __buildChatInitialPromptForTest(
        taskOf([], { id: "t_chat_ctx_docs", mode: "chat", ...extra }),
        [],
        "（用户规则占位）",
        { text: "hi" },
        "",
        "",
        "",
        "",
        true,
        { turns: [], truncated: false },
      );
    expect(chat({})).not.toContain(CONTEXT_DOCS_HEADING);
    expect(chat({ contextDocs: [TEXT_DOC] })).toContain(CONTEXT_DOCS_HEADING);
  });

  it("action-plan 不再引用一个 0 份时不存在的章节而不交代：写明「没有该章节 = 用户没加文档」", async () => {
    const md = await fs.readFile(path.join(ROOT, "prompts/action-plan.md"), "utf-8");
    expect(md).toContain("没有该章节 = 用户没加文档");
  });
});

describe("[TASK_UPDATED]：_super.md 的描述与真实输出对账（只有标题和飞书链接，没有「角色」）", () => {
  it("真实输出只含任务标题 / 飞书链接两类行，不含角色", () => {
    const old = taskOf([], { title: "旧标题", feishuStoryUrl: "https://f/old" });
    const snapshot = captureTaskFieldsSnapshot(old);
    const hint = buildTaskUpdateHint(taskOf([], { title: "新标题", feishuStoryUrl: "https://f/new" }), snapshot);
    expect(hint).toContain("任务标题已更新为「新标题」");
    expect(hint).toContain("飞书链接已更新为 https://f/new");
    expect(hint).not.toContain("角色");
  });

  it("_super.md 不再说「列出最新角色 / 角色变了切视角」（角色来自全局设置、没有热更路径），并把飞书链接指向它真实所在的上下文文档", async () => {
    const md = await fs.readFile(path.join(ROOT, "prompts/_super.md"), "utf-8");
    expect(md).not.toContain("新角色视角");
    expect(md).not.toContain("title / 角色");
    expect(md).toContain("上下文文档里的飞书链接");
    expect(md).toContain("用户在详情页改了标题 / 飞书链接、列出最新值");
  });
});
