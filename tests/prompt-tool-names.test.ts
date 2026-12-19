/**
 * 提示词里的工具名和真实注册表对账（审代码 r34 / r37：B4 删 `set_plan_batches` 时只能靠 grep 确认清零，没有测试）
 *
 * 提示词是写给 agent 的「用法说明」，里面点名的工具要是在代码里改了名 / 删了，agent 照着调只会得到
 * 「工具不存在」——而且没有任何东西会红。这里钉这几件事：
 *  1. 提示词里**当工具点名**的 Flowship 自有工具 / 内置浏览器工具，必须真的注册着（改名 / 删工具会红）；
 *  2. 提示词里任何「调用形态」的反引号标识符（`` `name(…)` ``）必须是已注册的工具，或在下面白名单里写明理由（新点名一个工具会逼你想一遍它有没有注册）；
 *  3. 已经删掉的工具 / 参数 / 指令段名字不许在提示词和起手指令拼装里复活；
 *  4. `browser_*` / `desktop_*` 整个家族自动对账：这两个前缀的反引号名字（带不带括号都算）必须是已注册的工具——不靠人工清单，
 *     浏览器 / 电脑操作工具改名、新增、写错都会红（第 38 轮评审 P3-8：此前清单只有 9 个，高级调试组等一概没覆盖）。
 *     只管 md、且只认反引号形态；TS 里的提示词写的是没有反引号的裸名字，归第 5 条。
 *  5. TS 里内嵌的提示词 / 给模型看的文案也对账（评审 r6178 P3 第 6 组）：`browser/prompt.ts` 的 `BROWSER_PROMPT_SECTION`、`desktop/prompt.ts` 的
 *     `DESKTOP_PROMPT_SECTION` 各点名了一批工具，写的都是没有反引号的裸名字（`browser_navigate 打开网址 → browser_snapshot 读页面`），
 *     第 4 条的反引号规则看不见——改名一个工具，提示词仍在教模型调旧名，测试全绿。所以另扫 `src/lib/server` 下 TS 的**字符串字面量**
 *     （用 TS 语法树取，注释里的不算）里的裸 `browser_*` / `desktop_*` 名字，同样必须已注册；不是工具名的（事件名之类）进 `NOT_TOOL_NAMES`
 *     白名单并写明理由，匹配规则不放宽。「改名就红」用纯函数在读到的文本上直接构造（不改源码、不动注册表）。
 *     第 40 轮评审 P3-8 补：**不带前缀的系统工具名**（`ask_user` / `submit_work` / `advance_next`…；`browser/prompt.ts` 与 `browser/tools-e2.ts` 的拒绝文案里都点名了 `ask_user`）
 *     此前不在 TS 对账内——改名一个系统工具，几十处教模型调旧名的文案照样全绿（实测：把 `ask_user` 改名，改动前只有 NAMED_AS_TOOL 那一条红）。
 *     现在另认「动词_宾语」形状（动词表固定写死、不从注册表派生，见 `SYSTEM_TOOL_VERBS`）；`wait` / `schedule` / `preview` 是普通英文词，仍不当裸名扫。
 *     形状上撞名的非工具名（事件 kind、action 枚举值、参数名、Cursor SDK 自己的工具名）同样进 `NOT_TOOL_NAMES` 写明理由。
 *     `ADVANCED_TOOLS_OFF_TEXT`（高级组被关时的拒绝文案，tools-e2.ts）也进了「扫描没空转」，并专项核对它点名了高级组的每一个工具。
 *
 * 对账的范围（第 38 轮评审 P3-8）：
 *  - 注册表 = `flowShipTools` + **全部**浏览器工具（常驻 + evaluate + 增强包 E2 的核心组与高级调试组：开着 `advancedTools`、挂假 bridge 真调 `getBrowserTools` 枚举）
 *    + `DESKTOP_TOOL_NAMES`；枚举本身有守卫（缩水会红，免得对账空转）；
 *  - 扫的文字 = `prompts/*.md` + `skills/**\/*.md`（skills 同样是写给 agent 的用法说明）；
 *  - 第 5 条另扫 `src/lib/server/**\/*.ts` 的字符串字面量（提示词段、工具 description、报错 / 提示文案）。不在内的：`electron-app/` 主进程里的报错文案
 *    （`.mjs`，会经 bridge 透传给模型，也点名了不少工具）、`src/lib` 里的展示层 / 设置页文案（给人看的）。
 *
 * 为什么 1 用人工清单而不是自动扫：提示词里同样是 snake_case 的还有参数名（`mr_url`）、枚举值（`skipped_duplicate`）、
 * 返回字段（`has_conflicts`），靠形状分不开工具和别的东西；`wait` / `schedule` / `preview` 这类单词名更没有形状可言。
 * 清单由第 2 条兜底（有人新写了 `` `foo_bar(…)` ``，没登记就红）；前缀明确的家族由第 4 条（md 里的反引号形态）与第 5 条（TS 字符串里的裸名字）自动覆盖；
 * 系统工具里名字带下划线的，TS 字符串里的裸名字也由第 5 条按「动词_宾语」形状覆盖（md 里仍靠清单）。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { BROWSER_PROMPT_SECTION } from "@/lib/server/browser/prompt";
import { __resetBrowserSettingsForTest } from "@/lib/server/browser/settings";
import { BROWSER_TOOL_NAMES, getBrowserTools } from "@/lib/server/browser/tools";
import { ADVANCED_TOOLS_OFF_TEXT } from "@/lib/server/browser/tools-e2";
import { DESKTOP_PROMPT_SECTION } from "@/lib/server/desktop/prompt";
import { DESKTOP_TOOL_NAMES } from "@/lib/server/desktop/tools";
import { flowShipTools } from "@/lib/server/flowship-tools";

import { installFakeBrowser } from "./helpers/browser-bridge-fake";

const ROOT = process.cwd();
const PROMPTS_DIR = path.join(ROOT, "prompts");
const promptFiles = readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"));
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");
const promptText = (f: string): string => readFileSync(path.join(PROMPTS_DIR, f), "utf8");
const walk = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    return statSync(path.join(ROOT, rel)).isDirectory() ? walk(rel) : [rel];
  });
const skillFiles = walk("skills").filter((f) => f.endsWith(".md"));
/** 写给 agent 的用法说明：提示词 + skills（skills 也会被 agent 读到，名字写错同样没人知道） */
const allPrompts = [
  ...promptFiles.map((f) => ({ f: `prompts/${f}`, text: promptText(f) })),
  ...skillFiles.map((f) => ({ f, text: read(f) })),
];

/** 全部浏览器工具名：常驻 + evaluate + E2 核心组 + 高级调试组（挂假 bridge、开 advancedTools，真调 getBrowserTools 枚举；只取名字，不调任何 handler） */
const browserToolNamesWith = (advancedTools: boolean): string[] => {
  __resetBrowserSettingsForTest({ evaluateEnabled: true, advancedTools });
  const fake = installFakeBrowser({ status: () => ({ exists: true, pendingCount: 0 }) });
  try {
    return getBrowserTools({ taskId: "t_prompt_names", readOnly: false }).map((t) => t.name);
  } finally {
    fake.cleanup();
    __resetBrowserSettingsForTest();
  }
};
const ALL_BROWSER_TOOL_NAMES = browserToolNamesWith(true);
/** 「高级调试」组的工具名：开 / 关 advancedTools 各枚举一次的差集（第 40 轮评审 P3-8：ADVANCED_TOOLS_OFF_TEXT 要点名的就是它们） */
const ADVANCED_GROUP_TOOL_NAMES = ALL_BROWSER_TOOL_NAMES.filter((n) => !browserToolNamesWith(false).includes(n));

const REGISTERED = new Set<string>([...flowShipTools.map((t) => t.name), ...ALL_BROWSER_TOOL_NAMES, ...BROWSER_TOOL_NAMES, ...DESKTOP_TOOL_NAMES]);

/** 提示词里「当工具」点名的 Flowship 自有工具 / 内置浏览器工具（见头注释：为什么是人工清单） */
const NAMED_AS_TOOL = [
  "submit_work",
  "ask_user",
  "submit_mr",
  "set_feishu_testers",
  "share_to_group",
  "notify_group_testers",
  "advance_next",
  "create_custom_action", // 只有 skills/action-creator 点名
  "wait",
  "schedule",
  "preview",
  "browser_navigate",
  "browser_screenshot",
] as const;

/** 不是 Flowship 注册的工具、但提示词里合法出现的名字（写明为什么，别随手往里加） */
const NOT_OURS: Record<string, string> = {
  get_workitem_brief: "飞书项目 MCP（`feishu-project-mcp`）的工具，action-plan.md 点名；有没有取决于用户装没装 MCP",
  write_file: "反例：_shared.md 明说工具名「不带 `_file` 后缀」，`write_file` 会调用失败",
  create_file: "反例：同上",
};

/** 已经从产品里删掉的工具 / 参数 / 指令段名字（B4 分批 build、B5 划除 action）：不许在提示词与起手指令里复活 */
const REMOVED_NAMES = [
  "set_plan_batches",
  "batch_ids",
  "BUILD_BATCHES",
  "REPLAN_MODE",
  "REVIEW_SCOPE",
  "action-exclude",
  "exclude_action",
] as const;

/** 前缀明确的工具家族：反引号里以它们开头的名字（带不带括号都算）自动对账 */
const FAMILY_NAME = /`((?:browser|desktop)_[a-z0-9_]+)/g;

/** TS 提示词里的**裸名字**（没有反引号）：具体的 `browser_snapshot` / `desktop_click`；`browser_*` 这类通称不匹配（下划线后面要有字符） */
const BARE_FAMILY_NAME = /\b(?:browser|desktop)_[a-z0-9_]+\b/g;

/**
 * 不带 `browser_` / `desktop_` 前缀的 Flowship 系统工具（`ask_user` / `submit_work` / `advance_next`…）没有统一前缀可认，这里认「动词_宾语」形状（第 40 轮评审 P3-8）。
 * 动词表固定写在这里、**不从注册表派生**：派生的话，工具改名后旧动词跟着消失，残留的旧名就扫不到了。
 * `wait` / `schedule` / `preview` 这类单词名是普通英文词，当裸名去匹配会误伤自然语言，不扫——仍只靠 NAMED_AS_TOOL 的人工清单与 md 里的反引号形态管。
 * 新增系统工具用了表里没有的动词 → 下面「形状没漏」那条会红，逼人把动词加进来。
 */
const SYSTEM_TOOL_VERBS = ["ask", "submit", "set", "create", "share", "notify", "expect", "advance"] as const;
const BARE_SYSTEM_NAME = new RegExp(String.raw`\b(?:${SYSTEM_TOOL_VERBS.join("|")})_[a-z0-9_]+\b`, "g");

/** 一段文字里没有反引号的裸工具名（两个家族：`browser_*` / `desktop_*` 前缀 + 系统工具的「动词_宾语」形状），每处一条 */
const bareNamesOf = (text: string): string[] => [BARE_FAMILY_NAME, BARE_SYSTEM_NAME].flatMap((re) => [...text.matchAll(re)].map((m) => m[0]));

/**
 * `src/lib/server` 的字符串里出现、形状上像工具名（上面两个家族）但**不是工具名**的东西（写明为什么，别随手往里加——匹配规则不放宽，靠这里逐个排除）。
 * 事件名 / 事件 kind、bridge 的 op 名、工具的 action 枚举值与参数名、第三方（Cursor SDK）自己的工具名。
 */
const NOT_TOOL_NAMES: Record<string, string> = {
  desktop_session: "主进程 → server 的事件名（`evt desktop_session`，desktop/session-events.ts 的 DESKTOP_SESSION_EVENT），不是工具",
  // 以下是系统工具「动词_宾语」形状的撞名（第 40 轮评审 P3-8）：
  ask_user_request: "任务事件的 kind（ask-supersede.ts / chat-pending.ts / task-runner.ts 按它筛事件、飞书桥按它找卡片），不是工具；工具是 ask_user",
  ask_user_reply: "任务事件的 kind（飞书卡片的回执写进事件流：feishu-bridge/ask-inject.ts / card-action.ts），不是工具",
  ask_user_to_act: "主进程 bridge 的 op 名（browser/tools.ts 的 `op: \"ask_user_to_act\"`、browser/types.ts 的 op 联合类型），不是工具；工具名是 browser_ask_user_to_act",
  set_breakpoint: "browser_debug 工具的 action 枚举值（browser/tools-debug.ts；flowship-tools.ts 的「接管轮恒拒」清单也按它点名），不是工具",
  set_headers: "browser_network_rules 工具的 action 枚举值（browser/tools-net-rules.ts 的 NET_RULE_TOOL_ACTIONS），不是工具",
  submit_ref: "browser_fill_form 工具的参数名（browser/tools.ts：「submit_ref 可选，全部成功才点」），不是工具",
  advance_failed: "事件 meta.subkind（advance-chain-runner.ts：自动推进失败时写进事件流的子类），不是工具",
  create_file: "Cursor SDK 内置的「写文件」类工具名（sdk-message-handler.ts 的 WRITE_TOOL_NAMES 白名单），不是 Flowship 注册的工具；_shared.md 还特意写明工具名「不带 `_file` 后缀」",
  set_config_option: "Antigravity CLI ACP 协议 JSON-RPC 方法名（`session/set_config_option`，antigravity-agent-backend.ts），不是 Flowship 工具",
  set_model: "Antigravity CLI ACP 协议 JSON-RPC 方法名（`session/set_model`，antigravity-agent-backend.ts），不是 Flowship 工具",
  browser_handback: "触发源枚举值（triggerSource: \"browser_handback\"，browser/handback.ts / chat-inject.ts / task-question-inject.ts），不是工具名",
  browser_advanced: "pi 动态工具分组名（DynamicToolGroup 枚举值，dynamic-tool-loading.ts），不是工具名",
};

/** 一个 TS 源文件里全部字符串 / 模板字面量的文本与起始行号（`${}` 表达式不算；注释和标识符都不是字面量——注释里点名工具不算在教模型） */
const stringLiteralsOf = (rel: string, src: string): { line: number; text: string }[] => {
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: { line: number; text: string }[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      out.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: n.text });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
};

type NamedAt = { f: string; line: number; name: string };
/** 一批 TS 源文件（相对路径 → 源码）里，字符串字面量点名的裸工具名（`browser_*` / `desktop_*` + 系统工具的「动词_宾语」形状；每处一条） */
const bareNamesIn = (sources: Readonly<Record<string, string>>): NamedAt[] =>
  Object.entries(sources).flatMap(([f, src]) => stringLiteralsOf(f, src).flatMap(({ line, text }) => bareNamesOf(text).map((name) => ({ f, line, name }))));
/** 点名了、却既不在 `registered` 里、也不在 NOT_TOOL_NAMES 里的（`文件:行 名字`） */
const unregisteredNames = (named: readonly NamedAt[], registered: ReadonlySet<string>): string[] =>
  named.filter(({ name }) => !registered.has(name) && !(name in NOT_TOOL_NAMES)).map(({ f, line, name }) => `${f}:${line} ${name}`);
/** 把一段文字包成只有一个字符串字面量的 TS 源码（让「纯文本」也走同一条「语法树取字面量 → 对账」的路径） */
const asTsSource = (text: string): Record<string, string> => ({ "demo.ts": `export const s = ${JSON.stringify(text)};\n` });

/** `src/lib/server` 下全部 TS 源文件（相对路径 → 源码）：task / chat 的提示词段、工具 description、报错 / 提示文案都在这里 */
const serverSources: Record<string, string> = Object.fromEntries(
  walk("src/lib/server")
    .filter((f) => f.endsWith(".ts"))
    .map((f) => [f, read(f)]),
);

describe("注册表枚举本身没缩水（对账不空转，第 38 轮评审 P3-8）", () => {
  it("包含系统工具、全部浏览器工具（含 E2 核心组与高级调试组）、电脑操作工具", () => {
    for (const name of ["submit_work", "wait", "schedule", "preview", "browser_snapshot", "browser_evaluate", "browser_storage", "browser_permissions", "browser_perf", "browser_debug", "browser_record", "browser_network_rules", "desktop_click"]) {
      expect(REGISTERED.has(name), `${name} 没在注册表枚举里——枚举的前提（假 bridge 可用、advancedTools 开）失效了？`).toBe(true);
    }
    expect(ALL_BROWSER_TOOL_NAMES.length).toBeGreaterThan(BROWSER_TOOL_NAMES.length); // E2 追加的那些
    expect(ALL_BROWSER_TOOL_NAMES.every((n) => n.startsWith("browser_"))).toBe(true);
    expect(new Set(ALL_BROWSER_TOOL_NAMES).size).toBe(ALL_BROWSER_TOOL_NAMES.length); // 没有重名
  });

  it("扫的文字真的包含 skills/（不止 prompts/）", () => {
    expect(allPrompts.some(({ f }) => f.startsWith("skills/"))).toBe(true);
    expect(allPrompts.some(({ f }) => f.startsWith("prompts/"))).toBe(true);
  });
});

describe("browser_* / desktop_* 家族自动对账（不靠人工清单）", () => {
  it("提示词与 skills 里以这两个前缀开头的反引号名字（带不带括号都算）必须是已注册的工具", () => {
    const unknown: string[] = [];
    for (const { f, text } of allPrompts) {
      for (const m of text.matchAll(FAMILY_NAME)) {
        if (!REGISTERED.has(m[1]!)) unknown.push(`${f}: ${m[1]}`);
      }
    }
    expect(unknown, "点名了一个没注册的 browser_* / desktop_* 工具：改对名字，或确认该工具已注册（改名 / 删工具要连提示词一起改）").toEqual([]);
  });

  it("探针：家族识别规则本身能抓到写错的名字（不会因为正则过窄而空转）", () => {
    const sample = "用 `browser_snapshot` 看页面，再 `browser_clik(ref)` 点击；电脑操作用 `desktop_screenshot`，别写 `desktop_snap`。";
    const bad = [...sample.matchAll(FAMILY_NAME)].map((m) => m[1]!).filter((n) => !REGISTERED.has(n));
    expect(bad).toEqual(["browser_clik", "desktop_snap"]);
  });
});

describe("TS 里内嵌的提示词 / 给模型看的文案：没有反引号的裸工具名对账（browser_* / desktop_* 前缀 + 系统工具的「动词_宾语」形状；评审 r6178 P3 第 6 组、第 40 轮评审 P3-8）", () => {
  const named = bareNamesIn(serverSources);

  it("src/lib/server 下 TS 字符串字面量里点名的裸工具名必须是已注册的工具（注释里的不算；非工具名见 NOT_TOOL_NAMES）", () => {
    expect(
      unregisteredNames(named, REGISTERED),
      "TS 提示词 / 文案点名了一个没注册的工具（browser_* / desktop_* 或 ask_user 这类系统工具）：改对名字，或确认该工具已注册（改名 / 删工具要连这些文案一起改）；它若根本不是工具名，进 NOT_TOOL_NAMES 并写明理由",
    ).toEqual([]);
  });

  it("形状没漏：已注册的系统工具里名字带下划线的（非 browser_ / desktop_ 前缀）都被「动词_宾语」形状整词匹配到——新增系统工具用了新动词会红，逼人把动词加进 SYSTEM_TOOL_VERBS", () => {
    const sys = [...REGISTERED].filter((n) => !/^(?:browser|desktop)_/.test(n) && n.includes("_"));
    for (const core of ["ask_user", "submit_work", "advance_next"]) expect(sys, `${core} 没在注册表枚举里？`).toContain(core);
    for (const n of sys) expect([...n.matchAll(BARE_SYSTEM_NAME)].map((m) => m[0]), `${n} 没被 SYSTEM_TOOL_VERBS 的形状覆盖：把它的动词加进去`).toEqual([n]);
  });

  it("扫描没空转：三段文案常量（直接 import）点名的每个工具名，都被扫描器从各自的源文件里读到了", () => {
    for (const [file, section] of [
      ["src/lib/server/browser/prompt.ts", BROWSER_PROMPT_SECTION],
      ["src/lib/server/desktop/prompt.ts", DESKTOP_PROMPT_SECTION],
      ["src/lib/server/browser/tools-e2.ts", ADVANCED_TOOLS_OFF_TEXT], // 第 40 轮评审 P3-8：高级组被关时的拒绝文案（两段字符串拼成，还点名了系统工具 ask_user）
    ] as const) {
      expect(file in serverSources, `${file} 不在扫描范围里`).toBe(true);
      const inSection = new Set(bareNamesOf(section));
      const scanned = new Set(named.filter((n) => n.f === file).map((n) => n.name));
      expect(inSection.size, `${file} 的文案常量一个工具都没点名？常量被清空 / 正则失效了`).toBeGreaterThanOrEqual(5);
      expect([...inSection].filter((n) => !scanned.has(n)), `${file}：常量里点名了、扫描却没读到——取字面量的逻辑漏了`).toEqual([]);
    }
  });

  it("扫描没空转（专项，第 40 轮评审 P3-8）：ADVANCED_TOOLS_OFF_TEXT 点名了高级组的每一个工具（真实枚举：开 / 关 advancedTools 的差集）和系统工具 ask_user——它们全被扫描器从 tools-e2.ts 读到", () => {
    const scanned = new Set(named.filter((n) => n.f === "src/lib/server/browser/tools-e2.ts").map((n) => n.name));
    expect(ADVANCED_GROUP_TOOL_NAMES.length, "高级组枚举缩水了？（开 / 关 advancedTools 的差集）").toBeGreaterThanOrEqual(5);
    // 拒绝文案是写给模型的「哪些工具暂时不能用」：新增一个高级组工具却忘了在文案里点名，模型就会去试它、再被拒一次
    for (const name of [...ADVANCED_GROUP_TOOL_NAMES, "ask_user"]) {
      expect(bareNamesOf(ADVANCED_TOOLS_OFF_TEXT), `ADVANCED_TOOLS_OFF_TEXT 没点名 ${name}`).toContain(name);
      expect(scanned.has(name), `扫描器没从 tools-e2.ts 读到 ${name}——取字面量的逻辑漏了（文案是两段字符串用 + 拼的）`).toBe(true);
    }
  });

  it("探针：裸名字规则能抓到写错的名字，也不会被通称（browser_*）或更长的标识符（my_browser_x）骗到", () => {
    const sample = "先 browser_navigate 再 browser_snapshot；写错的 browser_clik、desktop_snap；通称 browser_* / desktop_* 不算；my_browser_x 不算。";
    expect([...sample.matchAll(BARE_FAMILY_NAME)].map((m) => m[0])).toEqual(["browser_navigate", "browser_snapshot", "browser_clik", "desktop_snap"]);
  });

  it("探针：系统工具的「动词_宾语」形状抓得到写错的名字，也不会被通称（ask_*）、更长的标识符（my_ask_user）、单词名（wait / schedule / preview）、大写常量骗到", () => {
    const sample =
      "先 ask_user 再 submit_work；写错的 ask_usr、set_owner_notes；通称 ask_* / submit_* 不算；my_ask_user 不算；wait / schedule / preview 是普通英文词不算；ASK_USER_TOOL 不算；请用ask_user问用户。";
    expect([...sample.matchAll(BARE_SYSTEM_NAME)].map((m) => m[0])).toEqual(["ask_user", "submit_work", "ask_usr", "set_owner_notes", "ask_user"]);
    // 两个家族互不串味：browser_ask_user_to_act 里的 ask_user_to_act 不会被当成系统工具名单独抓出来
    expect(bareNamesOf("用 browser_ask_user_to_act 请用户接管")).toEqual(["browser_ask_user_to_act"]);
  });

  it.each([
    { label: "BROWSER_PROMPT_SECTION", text: BROWSER_PROMPT_SECTION, victim: "browser_snapshot" },
    { label: "DESKTOP_PROMPT_SECTION", text: DESKTOP_PROMPT_SECTION, victim: "desktop_screenshot" },
    { label: "BROWSER_PROMPT_SECTION", text: BROWSER_PROMPT_SECTION, victim: "ask_user" }, // 非前缀的系统工具名（prompt.ts 里「或用 ask_user 问用户」）
    { label: "ADVANCED_TOOLS_OFF_TEXT", text: ADVANCED_TOOLS_OFF_TEXT, victim: "browser_perf" },
    { label: "ADVANCED_TOOLS_OFF_TEXT", text: ADVANCED_TOOLS_OFF_TEXT, victim: "ask_user" }, // 非前缀的系统工具名（「请 ask_user 请用户重新打开该开关」）
  ])("区分力：$label 里的 $victim 被改成不存在的名字 → 抓得到（没改的原文是干净的）", ({ text, victim }) => {
    expect(unregisteredNames(bareNamesIn(asTsSource(text)), REGISTERED), "没改的原文就该是干净的").toEqual([]);
    expect(bareNamesOf(text), `前提：文案真的点名了 ${victim}，否则下面的替换是空操作`).toContain(victim);
    // 按整词改名：browser_ask_user_to_act 里的 ask_user 不是同一个名字，不能被一起换掉
    const renamed = text.replace(new RegExp(`(?<![\\w])${victim}(?![\\w])`, "g"), `${victim}_v2`);
    expect([...new Set(unregisteredNames(bareNamesIn(asTsSource(renamed)), REGISTERED))]).toEqual([`demo.ts:1 ${victim}_v2`]);
  });

  it("区分力：真实源文件（browser/prompt.ts）字符串里的工具名被改掉 → 抓到；只写在注释里的不算", () => {
    const file = "src/lib/server/browser/prompt.ts";
    const src = serverSources[file]!;
    const bad = (s: string): string[] => unregisteredNames(bareNamesIn({ [file]: s }), REGISTERED);
    expect(bad(src), "没改的真实源文件本身就该是干净的").toEqual([]);
    expect(src).toContain("browser_screenshot"); // 前提：它真的点名了，替换才不是空操作
    expect(bad(src.replaceAll("browser_screenshot", "browser_screenshot_v2")).length).toBeGreaterThan(0);
    expect(bad(`// 注释里写了 browser_gone_tool\n/* 还有 desktop_gone_tool */\n${src}`)).toEqual([]);
  });

  it("区分力：真实源文件（browser/tools-e2.ts）里的拒绝文案点名的 ask_user / browser_perf 被改掉 → 抓到；只写在注释里的不算（第 40 轮评审 P3-8）", () => {
    const file = "src/lib/server/browser/tools-e2.ts";
    const src = serverSources[file]!;
    const bad = (s: string): string[] => unregisteredNames(bareNamesIn({ [file]: s }), REGISTERED);
    expect(bad(src), "没改的真实源文件本身就该是干净的").toEqual([]);
    for (const victim of ["ask_user", "browser_perf"]) {
      expect(src, `前提：它真的点名了 ${victim}，替换才不是空操作`).toContain(victim);
      const renamed = src.replace(new RegExp(`(?<![\\w])${victim}(?![\\w])`, "g"), `${victim}_v2`);
      expect(bad(renamed).some((x) => x.startsWith(`${file}:`) && x.endsWith(` ${victim}_v2`)), `${victim} 改名后应当抓到`).toBe(true);
    }
    expect(bad(`// 注释里写了 ask_user_gone 与 submit_gone\n${src}`)).toEqual([]);
  });

  it("区分力：注册表里的工具改名（旧名消失）→ 仍在教模型调旧名的 TS 提示词 / 文案都红（覆盖面：提示词段、运行时提示、工具自己的报错文案）", () => {
    // [旧名, 必须因此红的文件]：两段提示词常量、preview 工具返回的提示、用户交还操作权的提示、工具自己的报错文案；
    // 系统工具（第 40 轮评审 P3-8）：ask_user 在内置浏览器的提示词段与工具报错文案里被点名最多（prompt.ts:25、tools-e2.ts:23 就是评审点名的两处）
    for (const [old, files] of [
      ["browser_snapshot", ["src/lib/server/browser/prompt.ts", "src/lib/server/browser/handback.ts", "src/lib/server/browser/tools.ts"]],
      ["browser_navigate", ["src/lib/server/browser/prompt.ts", "src/lib/server/preview-launch.ts"]],
      ["desktop_end_session", ["src/lib/server/desktop/prompt.ts"]],
      ["ask_user", ["src/lib/server/browser/prompt.ts", "src/lib/server/browser/tools-e2.ts", "src/lib/server/browser/tools-permissions.ts", "src/lib/server/browser/tools-storage.ts", "src/lib/server/browser/tools.ts"]],
      ["submit_work", ["src/lib/server/chat-pending.ts", "src/lib/server/chat-system-tools.ts"]],
      ["advance_next", ["src/lib/server/chat-pending.ts", "src/lib/server/flowship-tools.ts"]],
    ] as const) {
      const renamed = new Set(REGISTERED);
      renamed.delete(old);
      renamed.add(`${old}_v2`);
      const redFiles = new Set(
        unregisteredNames(named, renamed)
          .filter((x) => x.endsWith(` ${old}`))
          .map((x) => x.slice(0, x.indexOf(":"))),
      );
      for (const f of files) expect(redFiles.has(f), `${old} 改名后，${f} 里教模型调旧名的字符串应当红`).toBe(true);
    }
  });

  it("NOT_TOOL_NAMES 不放已注册的名字，且每一项在源码字符串里真的出现过（清单没过期）", () => {
    const seen = new Set(named.map((n) => n.name));
    for (const name of Object.keys(NOT_TOOL_NAMES)) {
      expect(REGISTERED.has(name), `${name} 已经注册成工具了：从 NOT_TOOL_NAMES 里删掉`).toBe(false);
      expect(seen.has(name), `${name} 已经没有任何字符串点名它：从 NOT_TOOL_NAMES 里删掉`).toBe(true);
    }
  });
});

describe("提示词里点名的工具都是真注册着的（r34 / r37）", () => {
  it.each(NAMED_AS_TOOL.map((n) => [n] as const))("%s 已注册", (name) => {
    expect(REGISTERED.has(name), `${name} 不在 flowShipTools / BROWSER_TOOL_NAMES 里——改名 / 删了工具要连提示词一起改`).toBe(true);
  });

  it.each(NAMED_AS_TOOL.map((n) => [n] as const))("%s 在提示词里真的被提到（清单没过期）", (name) => {
    const hit = allPrompts.some(({ text }) => text.includes(`\`${name}`));
    expect(hit, `${name} 已经没有任何提示词提到它了——从 NAMED_AS_TOOL 里删掉`).toBe(true);
  });

  it("调用形态的反引号标识符（`name(…)`）必须是已注册的工具，或在 NOT_OURS 里写明理由", () => {
    const callForm = /`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(/g;
    const unknown: string[] = [];
    for (const { f, text } of allPrompts) {
      for (const m of text.matchAll(callForm)) {
        const name = m[1]!;
        if (!REGISTERED.has(name) && !(name in NOT_OURS)) unknown.push(`${f}: ${name}(`);
      }
    }
    expect(unknown, "提示词里点名了一个没注册的工具：注册它、改对名字，或在 NOT_OURS 里写明它是谁家的").toEqual([]);
  });

  it("NOT_OURS 不放已经注册的名字（注册之后就该走清单，不再算外部）", () => {
    for (const name of Object.keys(NOT_OURS)) expect(REGISTERED.has(name), name).toBe(false);
  });
});

describe("已删除的工具 / 参数 / 指令段名字没有在提示词里复活", () => {
  const surfaces = [
    ...promptFiles.map((f) => ({ label: `prompts/${f}`, text: promptText(f) })),
    ...skillFiles.map((f) => ({ label: f, text: read(f) })), // skills 也是写给 agent 看的
    { label: "src/lib/server/task-prompts.ts", text: read("src/lib/server/task-prompts.ts") },
  ];
  it.each(REMOVED_NAMES.map((n) => [n] as const))("%s 零出现", (name) => {
    const hits = surfaces.filter((s) => s.text.includes(name)).map((s) => s.label);
    expect(hits, `${name} 是已删除功能的名字，不该再出现在给 agent 看的文字里`).toEqual([]);
  });
});
