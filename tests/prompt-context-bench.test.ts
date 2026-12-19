/**
 * Prompt & Context 可复现基准测量工具（默认跳过，设置 PROMPT_BENCH_OUT=<path> 或 PROMPT_BENCH=1 时运行）。
 *
 * 目的：在重构前后用完全一致的合成样例、真实构造函数与 tiktoken `o200k_base` 参考 token，
 * 量化 Chat / Task / One-shot / 各 Action / 复用推进 / 断点唤醒 / 工具定义 / 技能压力场景的字节数与参考 token。
 * 只使用假路径、假任务与合成文案，不含任何真实凭据或用户数据。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const RUN_BENCH = Boolean(process.env.PROMPT_BENCH_OUT || process.env.PROMPT_BENCH === "1");

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-prompt-bench-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const { __buildChatInitialPromptForTest } = await import("@/lib/server/chat-runner");
const {
  buildNextActionDirective,
  buildResumeActionInstruction,
  buildSuperPromptWithBudget,
  loadActionPrompt,
} = await import("@/lib/server/task-prompts");
const { buildAgentMessage } = await import("@/lib/server/chat-pending");
const { buildLarkCliAuthMissingRule } = await import("@/lib/server/task-prompts");
const { loadSkillsForTask } = await import("@/lib/server/skills-loader");
const { buildSdkCustomTools } = await import("@/lib/server/flowship-tools");
const { CHAT_SYSTEM_TOOL_NAMES } = await import("@/lib/server/chat-system-tools");
const { oneShotSystemToolNames } = await import("@/lib/server/one-shot-tools");
const { createCursorSubagentLinkForSession } = await import("@/lib/server/cursor-subagent");
const { __resetBrowserSettingsForTest } = await import("@/lib/server/browser/settings");
const { installFakeBrowser } = await import("./helpers/browser-bridge-fake");
const { selectChatHistoryTurns } = await import("@/lib/chat-history-inject");

type FakeBrowser = Awaited<ReturnType<typeof installFakeBrowser>>;

const SHORT_MSG = "帮我看下这个接口怎么调";

interface MeasureItem {
  bytes: number;
  tokens: number;
}

interface ToolGroupStats {
  count: number;
  descTokens: number;
  schemaTokens: number;
  totalTokens: number;
}

const countTokensBatch = (
  texts: Record<string, string>,
): { method: string; items: Record<string, MeasureItem> } => {
  const keys = Object.keys(texts);
  const py = [
    "import json, sys, tiktoken",
    "enc = tiktoken.get_encoding('o200k_base')",
    "data = json.load(sys.stdin)",
    "out = {}",
    "for k, v in data.items():",
    "    out[k] = {'bytes': len(v.encode('utf-8')), 'tokens': len(enc.encode_ordinary(v))}",
    "print(json.dumps(out))",
  ].join("\n");
  try {
    const raw = execFileSync("python3", ["-c", py], {
      input: JSON.stringify(texts),
      encoding: "utf-8",
      maxBuffer: 32 * 1024 * 1024,
    });
    return { method: "tiktoken:o200k_base", items: JSON.parse(raw) as Record<string, MeasureItem> };
  } catch (err) {
    if (process.env.PROMPT_BENCH_REQUIRE_TIKTOKEN === "1") throw err;
    // Fallback if python3/tiktoken unavailable in CI
    const out: Record<string, MeasureItem> = {};
    for (const k of keys) {
      const v = texts[k];
      out[k] = {
        bytes: Buffer.byteLength(v, "utf-8"),
        tokens: Math.ceil(Buffer.byteLength(v, "utf-8") / 3.5),
      };
    }
    return { method: "estimate:utf8/3.5", items: out };
  }
};

const makeTask = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "t_prompt_fixture",
    title: "示例项目",
    mode: "task",
    repoStatus: "developing",
    runStatus: "running",
    currentActionId: "act_1",
    actions: [
      {
        id: "act_1",
        n: 1,
        type: "plan",
        status: "running",
        artifactPath: "actions/1-plan.md",
        userInstruction: SHORT_MSG,
        startedAt: 1000,
      },
    ],
    mrs: [],
    repoPaths: ["/work/demo"],
    repoTestBranches: { "/work/demo": "test" },
    repoDevBranches: { "/work/demo": "dev" },
    feishuStoryUrl: "https://project.feishu.cn/demo/story/detail/10001",
    contextDocs: [
      {
        id: "doc_1",
        title: "需求链接",
        type: "url",
        content: "https://project.feishu.cn/demo/story/detail/10001",
        createdAt: 1,
      },
    ],
    createdAt: 1,
    updatedAt: 1,
    events: [],
    ...overrides,
  }) as unknown as import("@/lib/types").Task;

const makeAction = (type: import("@/lib/types").ActionType, overrides: Record<string, unknown> = {}) =>
  ({
    id: "act_1",
    n: 1,
    type,
    status: "running",
    artifactPath: `actions/1-${type}.md`,
    userInstruction: SHORT_MSG,
    startedAt: 1000,
    ...overrides,
  }) as unknown as import("@/lib/types").ActionRecord;

let activeFake: FakeBrowser | null = null;
afterEach(() => {
  activeFake?.cleanup();
  activeFake = null;
  vi.restoreAllMocks();
});
afterAll(() => rmSync(TMP_ROOT, { recursive: true, force: true }));

const clearFake = (): void => {
  activeFake?.cleanup();
  activeFake = null;
};
const installDualBridge = (advancedTools: boolean) => {
  __resetBrowserSettingsForTest({ advancedTools });
  activeFake = installFakeBrowser(
    {
      status: () => ({ exists: true, pendingCount: 0 }),
    },
    { capabilities: ["browser.v1", "desktop.v1"] },
  );
};

describe.skipIf(!RUN_BENCH)("prompt-context benchmark", () => {
  it("captures full prompt and tool definition baseline/after metrics", async () => {
    const texts: Record<string, string> = {};
    const skills = await loadSkillsForTask(["/work/demo"]);
    const larkRule = buildLarkCliAuthMissingRule();
    const keepAliveCurl = "curl -sS 'http://127.0.0.1:8676/api/tasks/t_prompt_fixture/loop-wait?token=fake'";

    // 1. Chat scenarios (no bridge)
    const chatTask = makeTask({ mode: "chat", actions: [], currentActionId: null, contextDocs: [] });
    const chatNoRepo = makeTask({ mode: "chat", repoPaths: [], actions: [], currentActionId: null, contextDocs: [] });
    const chatSelfRepo = makeTask({
      mode: "chat",
      repoPaths: [process.cwd()],
      actions: [],
      currentActionId: null,
      contextDocs: [],
    });
    const selfSkills = await loadSkillsForTask([process.cwd()]);

    texts["chat_web_single_repo"] = __buildChatInitialPromptForTest(
      chatTask,
      skills,
      "（未配置规则）",
      { text: SHORT_MSG },
      "",
      "",
      larkRule,
      "",
      true,
      { turns: [], truncated: false },
    );
    texts["chat_web_no_repo"] = __buildChatInitialPromptForTest(
      chatNoRepo,
      skills,
      "（未配置规则）",
      { text: SHORT_MSG },
      "",
      "",
      larkRule,
      "",
      true,
      { turns: [], truncated: false },
    );
    texts["chat_web_flowship_repo"] = __buildChatInitialPromptForTest(
      chatSelfRepo,
      selfSkills,
      "（未配置规则）",
      { text: SHORT_MSG },
      "",
      "",
      larkRule,
      "",
      true,
      { turns: [], truncated: false },
    );
    texts["chat_web_keepalive"] = __buildChatInitialPromptForTest(
      chatTask,
      skills,
      "（未配置规则）",
      { text: SHORT_MSG },
      "",
      "",
      larkRule,
      "",
      true,
      { turns: [], truncated: false },
      true,
      keepAliveCurl,
    );
    const synthHistoryEvents = Array.from({ length: 12 }, (_, i) => ({
      id: `e_${i}`,
      kind: i % 2 === 0 ? "user_reply" : "assistant_message",
      text: "工作记录".repeat(250),
    }));
    const synthHistory = selectChatHistoryTurns(synthHistoryEvents);
    texts["chat_web_history_12"] = __buildChatInitialPromptForTest(
      chatTask,
      skills,
      "（未配置规则）",
      { text: SHORT_MSG },
      "",
      "",
      larkRule,
      "",
      true,
      synthHistory,
    );

    // 2. Task formal action scenarios (no bridge)
    const actions: Array<{ key: string; type: import("@/lib/types").ActionType; taskExtra?: Record<string, unknown>; actionExtra?: Record<string, unknown> }> = [
      { key: "task_plan", type: "plan" },
      { key: "task_build", type: "build" },
      { key: "task_review", type: "review" },
      { key: "task_ship_full", type: "ship" },
      {
        key: "task_ship_update",
        type: "ship",
        taskExtra: {
          mrs: [
            {
              repoPath: "/work/demo",
              projectPath: "demo/repo",
              sourceBranch: "feat/a",
              targetBranch: "test",
              iid: 1,
              url: "https://gitlab.example.invalid/demo/repo/-/merge_requests/1",
              version: 1,
              status: "open",
              createdAt: 500,
              updatedAt: 500,
            },
          ],
        },
        actionExtra: { startedAt: 1000 },
      },
      { key: "task_dev_direct", type: "dev", actionExtra: { devPushMode: "direct" } },
      { key: "task_dev_mr", type: "dev", actionExtra: { devPushMode: "mr" } },
    ];

    for (const a of actions) {
      const action = makeAction(a.type, a.actionExtra);
      const t = makeTask({ actions: [action], ...(a.taskExtra ?? {}) });
      const built = await buildSuperPromptWithBudget(
        t,
        skills,
        { action, userInstruction: SHORT_MSG },
        "",
        "",
        larkRule,
        "",
        undefined,
        true,
      );
      texts[a.key] = built.prompt;
      const pb = await loadActionPrompt(action, t);
      texts[`${a.key}__playbook`] = pb;
    }

    // Reuse Build (no attachments & with 1 img + 1 file)
    const buildAction = makeAction("build", { id: "act_2", n: 2, artifactPath: "actions/2-build.md" });
    const buildTask = makeTask({ currentActionId: "act_2", actions: [makeAction("plan"), buildAction] });
    const buildPlaybook = await loadActionPrompt(buildAction, buildTask);
    const reuseNoAttInner = buildNextActionDirective({
      action: buildAction,
      userInstruction: SHORT_MSG,
      actionPlaybook: buildPlaybook,
    });
    texts["task_reuse_build_no_att"] = buildAgentMessage({
      kind: "next_action",
      text: reuseNoAttInner,
      nextActionId: buildAction.id,
      nextActionType: buildAction.type,
      nextN: buildAction.n,
      nextArtifactPath: buildAction.artifactPath ?? undefined,
    });
    const reuseAttInner = buildNextActionDirective({
      action: buildAction,
      userInstruction: SHORT_MSG,
      actionPlaybook: buildPlaybook,
      attachedImagePaths: ["/tmp/demo-img.png"],
      attachedFilePaths: ["/tmp/demo-doc.pdf"],
    });
    texts["task_reuse_build_with_att"] = buildAgentMessage({
      kind: "next_action",
      text: reuseAttInner,
      nextActionId: buildAction.id,
      nextActionType: buildAction.type,
      nextN: buildAction.n,
      nextArtifactPath: buildAction.artifactPath ?? undefined,
      imagePaths: ["/tmp/demo-img.png"],
      attachmentPaths: ["/tmp/demo-doc.pdf"],
    });

    // Resume Build
    const resumeInst = buildResumeActionInstruction(buildTask, buildAction, [], SHORT_MSG);
    texts["task_resume_build"] = (
      await buildSuperPromptWithBudget(
        buildTask,
        skills,
        { action: buildAction, userInstruction: resumeInst },
        "",
        "",
        larkRule,
        "",
        undefined,
        true,
      )
    ).prompt;

    // Task live interrupt & review messages
    texts["task_user_msg_normal"] = buildAgentMessage({ kind: "user_message", text: SHORT_MSG });
    texts["task_user_msg_midrun"] = buildAgentMessage({ kind: "user_message", text: SHORT_MSG, midRun: true });
    texts["task_user_msg_review_build"] = buildAgentMessage({
      kind: "user_message",
      text: SHORT_MSG,
      ackContext: { actionId: "act_1", actionType: "build", artifactPath: "actions/1-build.md" },
    });
    texts["task_user_msg_review_ship"] = buildAgentMessage({
      kind: "user_message",
      text: SHORT_MSG,
      ackContext: { actionId: "act_1", actionType: "ship", artifactPath: "actions/1-ship.md" },
    });

    // Dual-bridge Chat & Review
    installDualBridge(true);
    texts["chat_dual_bridge_adv"] = __buildChatInitialPromptForTest(
      chatTask,
      skills,
      "（未配置规则）",
      { text: SHORT_MSG },
      "",
      "",
      larkRule,
      "",
      true,
      { turns: [], truncated: false },
    );
    const revAction = makeAction("review");
    texts["task_review_dual_bridge_adv"] = (
      await buildSuperPromptWithBudget(
        makeTask({ actions: [revAction] }),
        skills,
        { action: revAction, userInstruction: SHORT_MSG },
        "",
        "",
        larkRule,
        "",
        undefined,
        true,
      )
    ).prompt;
    clearFake();

    // Skill scaling stress tests
    for (const extraCount of [50, 150, 300]) {
      const extraSkills = [
        ...skills,
        ...Array.from({ length: extraCount }, (_, i) => ({
          name: `sample-${i}`,
          description: "用于测试工具，仅为模拟条目。".repeat(10),
          absPath: `/demo/skills/sample-${i}/SKILL.md`,
        })),
      ];
      texts[`stress_chat_skills_${extraCount}`] = __buildChatInitialPromptForTest(
        chatTask,
        extraSkills,
        "（未配置规则）",
        { text: SHORT_MSG },
        "",
        "",
        larkRule,
        "",
        true,
        { turns: [], truncated: false },
      );
      const planAction = makeAction("plan");
      texts[`stress_plan_skills_${extraCount}`] = (
        await buildSuperPromptWithBudget(
          makeTask({ actions: [planAction] }),
          extraSkills,
          { action: planAction, userInstruction: SHORT_MSG },
          "",
          "",
          larkRule,
          "",
          undefined,
          true,
        )
      ).prompt;
    }

    // Tool definitions across modes & bridge states
    const toolModes: Array<{ key: string; sysNames?: readonly string[]; bg?: boolean }> = [
      { key: "chat", sysNames: CHAT_SYSTEM_TOOL_NAMES, bg: true },
      { key: "task_formal", sysNames: undefined, bg: false },
      { key: "oneshot_owner", sysNames: oneShotSystemToolNames(false), bg: false },
      { key: "oneshot_scheduled", sysNames: oneShotSystemToolNames(true), bg: false },
    ];
    const toolMeta: Record<string, { totalCount: number; groups: Record<string, string[]> }> = {};
    for (const bridgeMode of ["none", "dual_basic", "dual_adv"] as const) {
      if (bridgeMode === "dual_basic") installDualBridge(false);
      else if (bridgeMode === "dual_adv") installDualBridge(true);
      else {
        clearFake();
      }
      for (const m of toolModes) {
        const sdkTools = buildSdkCustomTools("tok_bench", {
          taskId: "t_prompt_fixture",
          systemToolNames: m.sysNames,
        });
        const sub = createCursorSubagentLinkForSession({
          apiKey: "fake",
          ...(m.bg ? { backgroundTaskId: "t_prompt_fixture" } : {}),
        });
        const allDefs: Record<string, { description?: string; inputSchema?: unknown }> = {
          ...sdkTools,
          subagent: sub.tool,
        };
        const entries = Object.entries(allDefs).map(([name, def]) => ({
          name,
          description: def.description ?? "",
          inputSchema: def.inputSchema ?? {},
        }));
        const key = `tools_${m.key}_${bridgeMode}`;
        texts[key] = JSON.stringify(entries);
        texts[`${key}__descs`] = JSON.stringify(entries.map((e) => ({ name: e.name, description: e.description })));
        texts[`${key}__schemas`] = JSON.stringify(entries.map((e) => ({ name: e.name, inputSchema: e.inputSchema })));
        const groups: Record<string, string[]> = { system: [], browser: [], desktop: [], subagent: [] };
        for (const e of entries) {
          if (e.name.startsWith("browser_")) groups.browser.push(e.name);
          else if (e.name.startsWith("desktop_")) groups.desktop.push(e.name);
          else if (e.name === "subagent") groups.subagent.push(e.name);
          else groups.system.push(e.name);
        }
        toolMeta[key] = { totalCount: entries.length, groups };
        for (const [gk, names] of Object.entries(groups)) {
          if (names.length > 0) {
            const subEntries = entries.filter((e) => names.includes(e.name));
            texts[`${key}__group_${gk}`] = JSON.stringify(subEntries);
          }
        }
      }
      clearFake();
    }

    // Per-tool breakdown (dual_adv task_formal)
    installDualBridge(true);
    const fullTaskTools = buildSdkCustomTools("tok_bench", { taskId: "t_prompt_fixture" });
    for (const [name, def] of Object.entries(fullTaskTools)) {
      texts[`tool_single__${name}`] = JSON.stringify({
        name,
        description: def.description ?? "",
        inputSchema: def.inputSchema ?? {},
      });
      texts[`tool_desc__${name}`] = def.description ?? "";
    }
    clearFake();

    const { method: tokenMethod, items: measured } = countTokensBatch(texts);
    const toolSummary: Record<string, { count: number; totalTokens: number; descTokens: number; schemaTokens: number; groups: Record<string, ToolGroupStats> }> = {};
    for (const [k, meta] of Object.entries(toolMeta)) {
      const groupStats: Record<string, ToolGroupStats> = {};
      for (const [gk, names] of Object.entries(meta.groups)) {
        groupStats[gk] = {
          count: names.length,
          descTokens: 0,
          schemaTokens: 0,
          totalTokens: measured[`${k}__group_${gk}`]?.tokens ?? 0,
        };
      }
      toolSummary[k] = {
        count: meta.totalCount,
        totalTokens: measured[k].tokens,
        descTokens: measured[`${k}__descs`].tokens,
        schemaTokens: measured[`${k}__schemas`].tokens,
        groups: groupStats,
      };
    }

    const report = {
      generatedAt: new Date().toISOString(),
      tokenMethod,
      skillCount: skills.length,
      prompts: Object.fromEntries(
        Object.entries(measured).filter(([k]) => !k.startsWith("tools_") && !k.startsWith("tool_")),
      ),
      tools: toolSummary,
      singleTools: Object.fromEntries(
        Object.entries(measured)
          .filter(([k]) => k.startsWith("tool_single__"))
          .map(([k, v]) => [k.replace("tool_single__", ""), { ...v, descTokens: measured[`tool_desc__${k.replace("tool_single__", "")}`]?.tokens ?? 0 }])
          .sort((a, b) => (b[1] as MeasureItem).tokens - (a[1] as MeasureItem).tokens),
      ),
    };

    if (process.env.PROMPT_BENCH_OUT) {
      writeFileSync(process.env.PROMPT_BENCH_OUT, JSON.stringify(report, null, 2), "utf-8");
    }
    console.log(
      JSON.stringify(
        {
          skillCount: report.skillCount,
          chatWeb: report.prompts.chat_web_single_repo,
          chatDualAdv: report.prompts.chat_dual_bridge_adv,
          taskPlan: report.prompts.task_plan,
          taskBuild: report.prompts.task_build,
          taskReview: report.prompts.task_review,
          taskShipFull: report.prompts.task_ship_full,
          taskShipUpdate: report.prompts.task_ship_update,
          taskDevDirect: report.prompts.task_dev_direct,
          taskDevMr: report.prompts.task_dev_mr,
          taskReuseBuild: report.prompts.task_reuse_build_no_att,
          toolsChatNone: report.tools.tools_chat_none,
          toolsChatDualAdv: report.tools.tools_chat_dual_adv,
          toolsTaskFormalNone: report.tools.tools_task_formal_none,
          toolsTaskFormalDualAdv: report.tools.tools_task_formal_dual_adv,
          toolsOneshotOwnerDualAdv: report.tools.tools_oneshot_owner_dual_adv,
          toolsOneshotSchedDualAdv: report.tools.tools_oneshot_scheduled_dual_adv,
        },
        null,
        2,
      ),
    );
    expect(report.prompts.chat_web_single_repo.tokens).toBeGreaterThan(0);
  });
});
