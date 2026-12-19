/**
 * playbook 条件块（`<!--@name-->` … `<!--@/name-->`）
 *
 * 为什么有这个机制：dev 的「直推 / 提 PR」两套流程、ship / dev 的「WK 源分支」段，本次任务只会用到其中一部分，
 * 没被选中的块不该进 agent 上下文（每个 action 默认全新 agent、每次都要重付 playbook 的 token）。
 *
 * 锁三件事：
 * 1) applyPlaybookConditionals / playbookConditionFlags 的纯函数语义
 * 2) 原文件里的标记结构：成对、不嵌套、不落进代码围栏、name 都是已知开关（写错一个就会整段漏进 / 漏掉）
 * 3) loadActionPrompt 的实际效果：被选中的块（含 git 命令）原样在、没被选中的块真的不在
 *
 * ⚠️ FLOWSHIP_DATA_DIR 必须在 import task-fs-core 之前设好（DATA_DIR 在模块加载时冻结）、用动态 import。
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ActionRecord, Task } from "@/lib/types";

const TMP_ROOT = path.join(os.tmpdir(), `fe-playbook-cond-${Date.now()}`);
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const {
  loadActionPrompt,
  applyPlaybookConditionals,
  playbookConditionFlags,
  resolveDevPushMode,
  buildNextActionDirective,
} = await import("@/lib/server/task-prompts");

const PROMPTS_DIR = path.join(process.cwd(), "prompts");
const KNOWN_FLAGS = new Set([
  "wk",
  "direct",
  "mr",
  "hasFeishu",
  "hasMultiRepo",
  "testersPending",
  "testersAutoProbe",
  "hasPlan",
  "hasPrevBuild",
  "hasReview",
  "isWorktree",
  "isDirectRun",
  "hasShipScript",
  "noShipScript",
]);
const PURE_PLAYBOOK_FLAGS = new Set([
  "wk",
  "direct",
  "mr",
  "hasFeishu",
  "hasMultiRepo",
  "testersPending",
  "testersAutoProbe",
  "hasPlan",
  "hasPrevBuild",
  "hasReview",
  "isWorktree",
  "isDirectRun",
]);

const makeAction = (over: Partial<ActionRecord> = {}): ActionRecord =>
  ({
    id: "act_5",
    n: 5,
    type: "dev",
    status: "running",
    userInstruction: "",
    artifactPath: "actions/5-dev.md",
    startedAt: 1_700_000_000_000,
    endedAt: null,
    ...over,
  }) as ActionRecord;

const makeTask = (over: Partial<Task> = {}): Task =>
  ({
    id: "t_playbook_cond",
    title: "条件块任务",
    repoStatus: "developing",
    runStatus: "running",
    currentActionId: "act_5",
    actions: [],
    events: [],
    mrs: [],
    repoPaths: ["/w/crm-web"],
    repoTestBranches: { "/w/crm-web": "test" },
    repoDevBranches: { "/w/crm-web": "dev" },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...over,
  }) as unknown as Task;

/** 走 wk 主流程的任务：历史里最早的主流程 action 是 wk:* 九指令壳 */
const wkTask = (): Task =>
  makeTask({
    actions: [
      makeAction({
        id: "act_1",
        n: 1,
        type: "custom",
        customActionId: "app:wk-repo-design",
        status: "completed",
      }),
    ],
  });

beforeAll(async () => {
  await fs.mkdir(TMP_ROOT, { recursive: true });
});

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("applyPlaybookConditionals（纯函数）", () => {
  const tpl = [
    "头",
    "<!--@a-->",
    "A 块第一行",
    "A 块第二行",
    "<!--@/a-->",
    "中",
    "<!--@b-->",
    "B 块",
    "<!--@/b-->",
    "尾",
    "",
  ].join("\n");

  it("在 active 里 → 只去掉两行标记、内容原样保留", () => {
    expect(applyPlaybookConditionals(tpl, new Set(["a", "b"]))).toBe(
      "头\nA 块第一行\nA 块第二行\n中\nB 块\n尾\n",
    );
  });

  it("不在 active 里 → 整块（含两行标记）删掉、前后文不留空洞", () => {
    expect(applyPlaybookConditionals(tpl, new Set(["a"]))).toBe(
      "头\nA 块第一行\nA 块第二行\n中\n尾\n",
    );
    expect(applyPlaybookConditionals(tpl, new Set(["b"]))).toBe(
      "头\n中\nB 块\n尾\n",
    );
    expect(applyPlaybookConditionals(tpl, new Set())).toBe("头\n中\n尾\n");
  });

  it("同名块可出现多次；块体里的代码围栏 / --- / {{占位符}} 原样不动", () => {
    const t = [
      "<!--@x-->",
      "```bash",
      "echo {{taskId}}",
      "```",
      "---",
      "<!--@/x-->",
      "中间",
      "<!--@x-->",
      "第二个 x",
      "<!--@/x-->",
      "",
    ].join("\n");
    expect(applyPlaybookConditionals(t, new Set(["x"]))).toBe(
      "```bash\necho {{taskId}}\n```\n---\n中间\n第二个 x\n",
    );
    expect(applyPlaybookConditionals(t, new Set())).toBe("中间\n");
  });

  it("没有标记 → 原样返回；正文里行内提到标记语法（不在行首）不会被误识别", () => {
    expect(applyPlaybookConditionals("普通正文\n", new Set())).toBe("普通正文\n");
    const inline = "说明：用 `<!--@wk-->` 开头、`<!--@/wk-->` 收尾。\n";
    expect(applyPlaybookConditionals(inline, new Set())).toBe(inline);
  });

  it("CRLF 文件（Windows autocrlf 检出）也能识别标记行", () => {
    const crlf = tpl.replace(/\n/g, "\r\n");
    expect(applyPlaybookConditionals(crlf, new Set(["a"]))).toBe(
      "头\r\nA 块第一行\r\nA 块第二行\r\n中\r\n尾\r\n",
    );
  });
});

describe("playbookConditionFlags（本次任务该开哪些块）", () => {
  it("dev：devPushMode 缺省 / direct → direct；mr → mr（与 buildDevDirective 同口径）", () => {
    const task = makeTask();
    expect([...playbookConditionFlags(task, makeAction())]).toEqual(["direct"]);
    expect([
      ...playbookConditionFlags(task, makeAction({ devPushMode: "direct" })),
    ]).toEqual(["direct"]);
    expect([
      ...playbookConditionFlags(task, makeAction({ devPushMode: "mr" })),
    ]).toEqual(["mr"]);
  });

  it("非 dev action 不带 direct / mr（哪怕记录上残留了 devPushMode）", () => {
    const flags = playbookConditionFlags(
      makeTask(),
      makeAction({ type: "ship", devPushMode: "mr" }),
    );
    expect(flags.has("mr")).toBe(false);
    expect(flags.has("direct")).toBe(false);
  });

  it("wk：填了合法 REQ-ID 或主流程锁定到 wk → 开；都没有 → 不开；非法 REQ-ID 当没填", () => {
    const action = makeAction();
    expect(playbookConditionFlags(makeTask(), action).has("wk")).toBe(false);
    expect(
      playbookConditionFlags(makeTask({ reqId: "REQ-2026-001" }), action).has(
        "wk",
      ),
    ).toBe(true);
    expect(playbookConditionFlags(wkTask(), action).has("wk")).toBe(true);
    expect(
      playbookConditionFlags(makeTask({ reqId: "../etc" }), action).has("wk"),
    ).toBe(false);
  });

  it("内置主流程（plan）在前 → 锁定 legacy、不开 wk；老数据没有 actions 字段不抛", () => {
    const legacy = makeTask({
      actions: [
        makeAction({ id: "act_1", n: 1, type: "plan", status: "completed" }),
      ],
    });
    expect(playbookConditionFlags(legacy, makeAction()).has("wk")).toBe(false);
    const noActions = makeTask();
    delete (noActions as unknown as { actions?: unknown }).actions;
    expect(() => playbookConditionFlags(noActions, makeAction())).not.toThrow();
  });

  it("KNOWN_FLAGS（结构扫描认的开关名）= playbookConditionFlags 实际能产出的全部开关 + ship 脚本开关（加 / 改名一边另一边必红）", () => {
    const emitted = new Set<string>();
    const tasks = [
      makeTask(),
      makeTask({ reqId: "REQ-2026-001" }),
      wkTask(),
      makeTask({ feishuStoryUrl: "https://project.feishu.cn/x/story/detail/1", repoPaths: ["/w/a", "/w/b"], isolateWorktree: true }),
      makeTask({
        feishuStoryUrl: "https://project.feishu.cn/x/story/detail/1",
        actions: [
          makeAction({ id: "a1", type: "plan", status: "completed" }),
          makeAction({ id: "a2", type: "build", status: "completed" }),
          makeAction({ id: "a3", type: "review", status: "completed" }),
        ],
      }),
    ];
    const actions = [
      makeAction(),
      makeAction({ devPushMode: "direct" }),
      makeAction({ devPushMode: "mr" }),
      makeAction({ type: "ship" }),
      makeAction({ type: "build" }),
      makeAction({ type: "review" }),
      makeAction({ type: "plan" }),
    ];
    for (const t of tasks) {
      for (const a of actions) {
        for (const f of playbookConditionFlags(t, a)) emitted.add(f);
      }
    }
    expect(emitted).toEqual(PURE_PLAYBOOK_FLAGS);
    expect(new Set([...PURE_PLAYBOOK_FLAGS, "hasShipScript", "noShipScript"])).toEqual(KNOWN_FLAGS);
  });
});

describe("dev 推送方式：playbook 条件块与 [DEV_PUSH_MODE] 指令同源（resolveDevPushMode）", () => {
  // 老数据 / 手改 meta 里可能有脏值：只有明确是 "mr" 才算提 PR，其余一律直推——两处必须同判
  const cases: Array<[unknown, "direct" | "mr"]> = [
    [undefined, "direct"],
    [null, "direct"],
    ["direct", "direct"],
    ["mr", "mr"],
    ["MR", "direct"],
    ["bogus", "direct"],
  ];
  it.each(cases)("devPushMode=%j → %s：resolveDevPushMode / 条件块开关 / 指令文案三者一致", (raw, want) => {
    const action = makeAction({ devPushMode: raw as never });
    expect(resolveDevPushMode(action)).toBe(want);
    expect([...playbookConditionFlags(makeTask(), action)]).toEqual([want]);
    const directive = buildNextActionDirective({ action, userInstruction: "" });
    expect(directive).toContain(
      want === "mr" ? "本次联调走「提 PR」" : "本次联调走「直推」",
    );
    expect(directive).not.toContain(
      want === "mr" ? "本次联调走「直推」" : "本次联调走「提 PR」",
    );
  });

  it("非 dev action：没有 [DEV_PUSH_MODE] 指令、也没有 direct / mr 开关", () => {
    for (const type of ["plan", "build", "review", "ship"] as const) {
      const action = makeAction({ type, devPushMode: "mr" });
      expect(buildNextActionDirective({ action, userInstruction: "" })).not.toContain(
        "[DEV_PUSH_MODE]",
      );
      const flags = playbookConditionFlags(makeTask(), action);
      expect(flags.has("direct")).toBe(false);
      expect(flags.has("mr")).toBe(false);
    }
  });
});

describe("prompts/*.md 里的条件块标记结构", () => {
  type Marker = { name: string; kind: "open" | "close"; line: number };

  const scan = (text: string) => {
    const markers: Marker[] = [];
    let inFence = false;
    const fenceViolations: number[] = [];
    text.split("\n").forEach((raw, i) => {
      const line = raw.replace(/\r$/, "");
      if (/^\s*```/.test(line)) inFence = !inFence;
      const m = /^<!--@(\/?)(\w+)-->$/.exec(line);
      if (!m) return;
      if (inFence) fenceViolations.push(i + 1);
      markers.push({
        name: m[2]!,
        kind: m[1] ? "close" : "open",
        line: i + 1,
      });
    });
    return { markers, fenceViolations };
  };

  it("每个 prompts/*.md：开闭成对、不嵌套、不在代码围栏里、name 都是已知开关、块体非空", async () => {
    const files = (await fs.readdir(PROMPTS_DIR)).filter((f) =>
      f.endsWith(".md"),
    );
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = await fs.readFile(path.join(PROMPTS_DIR, f), "utf8");
      const { markers, fenceViolations } = scan(text);
      expect(fenceViolations, `${f}: 标记不能落在代码围栏里`).toEqual([]);
      let open: Marker | null = null;
      for (const mk of markers) {
        expect(KNOWN_FLAGS.has(mk.name), `${f}:${mk.line} 未知开关 ${mk.name}`).toBe(
          true,
        );
        if (mk.kind === "open") {
          expect(open, `${f}:${mk.line} 条件块不能嵌套 / 上一个没闭合`).toBeNull();
          open = mk;
        } else {
          expect(open, `${f}:${mk.line} 闭标记没有对应的开标记`).not.toBeNull();
          expect(open!.name, `${f}:${mk.line} 开闭 name 不一致`).toBe(mk.name);
          expect(mk.line - open!.line, `${f}:${open!.line} 空块`).toBeGreaterThan(1);
          open = null;
        }
      }
      expect(open, `${f}: 有开标记没闭合`).toBeNull();
    }
  });

  it("凡是带 `<!--@` 的行：要么是严格的标记行，要么只在行内代码里提到（写成 `<!--@mr -->` / 尾随文字的错标记不会被运行时识别、也躲得过上面的扫描）", async () => {
    const files = (await fs.readdir(PROMPTS_DIR)).filter((f) => f.endsWith(".md"));
    const strict = /^<!--@\/?(?:wk|direct|mr|hasFeishu|hasMultiRepo|testersPending|testersAutoProbe|hasPlan|hasPrevBuild|hasReview|isWorktree|isDirectRun|hasShipScript|noShipScript)-->\r?$/;
    for (const f of files) {
      const text = await fs.readFile(path.join(PROMPTS_DIR, f), "utf8");
      text.split("\n").forEach((line, i) => {
        if (!line.includes("<!--@")) return;
        const outsideInlineCode = line.replace(/`[^`]*`/g, "");
        if (!outsideInlineCode.includes("<!--@")) return; // 只在行内代码里提语法
        expect(strict.test(line), `${f}:${i + 1} 疑似写错的条件块标记：${line.slice(0, 60)}`).toBe(true);
      });
    }
  });

  it("该有标记的地方都有（防止重构时悄悄把标记删了、条件块退化成全量注入）", async () => {
    const names = async (f: string) =>
      new Set(
        scan(await fs.readFile(path.join(PROMPTS_DIR, f), "utf8")).markers.map(
          (m) => m.name,
        ),
      );
    expect(await names("action-dev.md")).toEqual(new Set(["wk", "direct", "mr"]));
    expect(await names("action-ship.md")).toEqual(
      new Set(["wk", "hasMultiRepo", "testersPending", "testersAutoProbe", "hasShipScript", "noShipScript", "hasFeishu"]),
    );
    expect(await names("action-ship-update.md")).toEqual(
      new Set(["hasShipScript", "noShipScript", "hasFeishu"]),
    );
    expect(await names("action-build.md")).toEqual(
      new Set(["isWorktree", "isDirectRun", "hasPlan", "hasReview", "hasPrevBuild"]),
    );
    expect(await names("action-review.md")).toEqual(new Set(["hasPlan"]));
  });
});

describe("loadActionPrompt：dev 只带本次推送方式那一套流程", () => {
  it("direct（含缺省）：有直推流程与直推的冲突分支、没有提 PR 流程；没有残留标记 / 占位符", async () => {
    for (const mode of [undefined, "direct"] as const) {
      const out = await loadActionPrompt(
        makeAction(mode ? { devPushMode: mode } : {}),
        makeTask(),
      );
      expect(out).toContain("## 流程 A：直推");
      expect(out).toContain('git push origin HEAD:"refs/heads/$DEV"');
      expect(out).toContain("- **直推模式 + 选 AI 解**");
      expect(out).not.toContain("## 流程 B：提 PR");
      expect(out).not.toContain("submit_mr({");
      expect(out).not.toContain("- **提 PR 模式 + 选 AI 解**");
      expect(out).not.toContain("<!--@");
      expect(out).not.toMatch(/\{\{\w+\}\}/);
    }
  });

  it("mr：有提 PR 流程（含 submit_mr 与 __conflict 配方的 last_commit_hash）、没有直推流程", async () => {
    const out = await loadActionPrompt(
      makeAction({ devPushMode: "mr" }),
      makeTask(),
    );
    expect(out).toContain("## 流程 B：提 PR");
    expect(out).toContain("submit_mr({");
    expect(out).toContain("- **提 PR 模式 + 选 AI 解**");
    expect(out).toContain("`last_commit_hash` = 这个 HEAD_SHA");
    expect(out).not.toContain("## 流程 A：直推");
    expect(out).not.toContain("git checkout --detach");
    expect(out).not.toContain("- **直推模式 + 选 AI 解**");
    expect(out).not.toContain("<!--@");
    expect(out).not.toMatch(/\{\{\w+\}\}/);
  });

  it("两种模式都保留：铁律 / 冲突处理通用段 / artifact 骨架 / 选自己解", async () => {
    for (const mode of ["direct", "mr"] as const) {
      const out = await loadActionPrompt(
        makeAction({ devPushMode: mode }),
        makeTask(),
      );
      expect(out).toContain("绝不把 dev 分支的内容弄到 feature 分支上");
      expect(out).toContain("绝不在任务工作区里创建 / 重置 / 移动本地 `<dev>` 分支");
      expect(out).toContain("## 冲突处理（两种模式共用）");
      expect(out).toContain("- **选自己解**");
      expect(out).toContain("### artifact 骨架");
      // artifact 路径是填好的绝对路径、不是相对 `actions/…`
      expect(out).toContain(`${path.join(TMP_ROOT, "data")}`);
      expect(out).not.toContain("artifact 路径：`actions/");
    }
  });

  it("体积：只带一套流程 → 比原文件小 2KB 以上（条件块真的在省 token）", async () => {
    const raw = await fs.readFile(path.join(PROMPTS_DIR, "action-dev.md"), "utf8");
    for (const mode of ["direct", "mr"] as const) {
      const out = await loadActionPrompt(
        makeAction({ devPushMode: mode }),
        makeTask(),
      );
      expect(Buffer.byteLength(raw) - Buffer.byteLength(out)).toBeGreaterThan(
        2000,
      );
    }
  });
});

describe("loadActionPrompt：WK 源分支段只给走 wk 的任务", () => {
  it("普通任务：dev / ship 都没有 WK 源分支段（那段里的专有字样不出现）", async () => {
    const dev = await loadActionPrompt(makeAction(), makeTask());
    const ship = await loadActionPrompt(makeAction({ type: "ship" }), makeTask());
    for (const out of [dev, ship]) {
      expect(out).not.toContain("expected_git_branch");
      expect(out).not.toContain("## 源分支：普通流程与 WK 流程");
    }
    // ship / dev 的其余规则还在
    expect(ship).toContain("绝不把测试分支的内容弄到 feature 分支上");
    expect(dev).toContain("## 🔒 铁律（务必遵守）");
  });

  it("填了 REQ-ID：dev / ship 都带 WK 源分支段（status.yaml → expected_git_branch → REQ-ID 分支规则）", async () => {
    const task = makeTask({ reqId: "REQ-2026-001" });
    for (const type of ["dev", "ship"] as const) {
      const out = await loadActionPrompt(makeAction({ type }), task);
      expect(out).toContain("## 源分支：普通流程与 WK 流程");
      expect(out).toContain("expected_git_branch");
      expect(out).toContain("禁止直接把 `REQ-ID` 当完整分支名");
      expect(out).not.toContain("<!--@");
    }
  });

  it("主流程锁定到 wk（没填 REQ-ID）：同样带 WK 段（保守口径、宁多勿漏）", async () => {
    for (const type of ["dev", "ship"] as const) {
      const out = await loadActionPrompt(makeAction({ type }), wkTask());
      expect(out).toContain("expected_git_branch");
    }
  });

  it("ship 原文件始终带 WK 段（ship-update 兜底读完整版时要看得到）", async () => {
    const raw = await fs.readFile(path.join(PROMPTS_DIR, "action-ship.md"), "utf8");
    expect(raw).toContain("expected_git_branch");
  });

  it("plan 无条件块（恒等变换）；build / review / ship / dev 经 loadActionPrompt 后无残留标记", async () => {
    const rawPlan = await fs.readFile(path.join(PROMPTS_DIR, "action-plan.md"), "utf8");
    expect(rawPlan).not.toMatch(/^<!--@/m);
    for (const flags of [new Set(["wk", "direct", "mr"]), new Set<string>(), new Set(["mr"])]) {
      expect(applyPlaybookConditionals(rawPlan, flags)).toBe(rawPlan);
    }
    for (const type of ["plan", "build", "review", "ship", "dev"] as const) {
      const out = await loadActionPrompt(
        makeAction({ type }),
        makeTask({ reqId: "REQ-2026-001" }),
      );
      expect(out, type).not.toContain("<!--@");
      expect(out.length, type).toBeGreaterThan(1000);
    }
  });
});

describe("条件块的边界不漂移 / CRLF 检出下结果与 LF 一致（真实 playbook 文件）", () => {
  // 把某个块的「开头那句」和「结尾那句」钉成字面量：标记上移 / 下移会让块尾的几行漏进另一种模式（或被连带删掉），
  // 而上面那些「提 PR 流程标题 / submit_mr({」之类的断言只盯块里靠前的内容、盯不住块尾。
  const EDGES = {
    direct: {
      head: "## 流程 A：直推",
      tail: "> ⚠️ 直推没有 MR、冲突是本地 `git merge` 当场暴露的（不靠 server poll）。解完直推即触发流水线。",
    },
    mr: {
      head: "## 流程 B：提 PR",
      tail: "- MR 只走 `submit_mr`（task.mrs 要落库）：不用 `git push -o merge_request.create`、不自己 curl GitLab 建 MR。",
    },
  } as const;

  it("dev：direct 模式含流程 A 的头 + 尾、不含流程 B 的头 + 尾；mr 模式反之", async () => {
    const out = {
      direct: await loadActionPrompt(makeAction({ devPushMode: "direct" }), makeTask()),
      mr: await loadActionPrompt(makeAction({ devPushMode: "mr" }), makeTask()),
    };
    for (const mode of ["direct", "mr"] as const) {
      const other = mode === "direct" ? "mr" : "direct";
      for (const edge of ["head", "tail"] as const) {
        expect(out[mode], `${mode} 模式缺自己的${edge}`).toContain(EDGES[mode][edge]);
        expect(out[mode], `${mode} 模式漏进了 ${other} 流程的${edge}`).not.toContain(
          EDGES[other][edge],
        );
      }
    }
  });

  it("WK 段：dev / ship 各自的头 + 尾——开 wk 时都在、不开时都不在", async () => {
    const WK = {
      dev: {
        head: "## 源分支：普通流程与 WK 流程",
        tail: "WK 流程的提交说明和联调记录读取各仓 `status.yaml`",
      },
      ship: {
        head: "## 源分支：普通流程与 WK 流程",
        tail: "多仓逐仓解析，不得拿第一个仓的分支套给其它仓。",
      },
    } as const;
    for (const type of ["dev", "ship"] as const) {
      const on = await loadActionPrompt(makeAction({ type }), makeTask({ reqId: "REQ-2026-001" }));
      const off = await loadActionPrompt(makeAction({ type }), makeTask());
      for (const edge of ["head", "tail"] as const) {
        expect(on, `${type} 开 wk 缺${edge}`).toContain(WK[type][edge]);
        expect(off, `${type} 不开 wk 却漏进${edge}`).not.toContain(WK[type][edge]);
      }
    }
  });

  it("CRLF 检出（Windows autocrlf）：dev / ship 的过滤结果与 LF 版逐字一致（只差换行符）", async () => {
    const cases: Array<[string, string[]]> = [
      ["action-dev.md", ["direct"]],
      ["action-dev.md", ["mr"]],
      ["action-dev.md", ["direct", "wk"]],
      ["action-dev.md", ["mr", "wk"]],
      ["action-ship.md", []],
      ["action-ship.md", ["wk"]],
    ];
    for (const [file, flags] of cases) {
      const lf = await fs.readFile(path.join(PROMPTS_DIR, file), "utf8");
      expect(lf, `${file} 本身不该带 CR（否则这个对照没有意义）`).not.toContain("\r");
      const crlf = lf.replace(/\n/g, "\r\n");
      const active = new Set(flags);
      const fromLf = applyPlaybookConditionals(lf, active);
      const fromCrlf = applyPlaybookConditionals(crlf, active);
      expect(fromCrlf, `${file} [${flags.join(",")}]`).toBe(fromLf.replace(/\n/g, "\r\n"));
      expect(fromCrlf).not.toContain("<!--@");
    }
  });
});
