/**
 * 提示词硬约束的字面量钉子
 *
 * 背景：prompts/ 做过一轮「压缩 / 蒸馏」。审代码（r30）逐句对照发现：被误删、误改的硬约束
 * 删了测试仍然全绿——因为多数提示词测试只钉「有没有某一段」，不钉「那一段里最关键的那句话」。
 * 这些句子一旦丢了，agent 的行为会悄悄变坏（该先问的不问、该停的不停、在错分支改代码……），
 * 却没有任何东西会红。
 *
 * 这个文件只钉「删了会改变 agent 行为」的句子，措辞润色、换说法都不用动它——
 * 要改就连这里一起改，并在 WHY 里写清楚新说法为什么等价。
 *
 * 不重复别处已经钉住的：ask_user 的 curl 细则在 protocol-signals.test.ts，
 * 条件块结构在 playbook-conditionals.test.ts，输出预算在 group-prompt-budget.test.ts。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { planBranchesForBuild } from "@/lib/server/action-gates";
import { buildNotifyTestersResult, flowShipTools } from "@/lib/server/flowship-tools";
import {
  ACTION_TURN_NO_KEEPALIVE_LINE,
  buildNextActionDirective,
  buildResumeActionInstruction,
} from "@/lib/server/task-prompts";
import type { ActionRecord, Task } from "@/lib/types";

const read = (rel: string): string => readFileSync(path.join(process.cwd(), rel), "utf8");

type Pin = { file: string; needle: string; why: string };

const PIN = (file: string, needle: string, why: string): Pin => ({ file, needle, why });

const PROMPT_PINS: Pin[] = [
  // ---- _super.md：每个 action 都会读到 ----
  PIN("prompts/_super.md", "漏调 = action 没完成、任务 failed", "不调 submit_work 的后果：agent 才知道交卷不是可选项"),
  PIN("prompts/_super.md", "调它之前不要输出给用户看的结论", "先交卷、后说话"),
  PIN("prompts/_super.md", "不自动 merge MR（只提 MR、合并留给用户）", "MR 合并权在用户"),
  PIN("prompts/_super.md", "强推、删分支 / 删数据这类撤不回的，先 `ask_user` 确认一次具体做法", "撤不回的操作永远先问（哪怕用户已经说了）"),
  PIN("prompts/_super.md", "（严禁 `edit` / `write` / `delete`，用户问问题不等于让你改）", "问类消息只读：问问题 ≠ 让你改"),
  PIN("prompts/_super.md", "**判不准就当改类**", "二分类的兜底方向"),
  PIN("prompts/_super.md", "没复述就闷头改 = 越权", "改类必须先复述确认（明确的小改动除外）"),
  PIN("prompts/_super.md", "**本轮只做当前 action、不要自己跑下一个**", "advance_next 只登记不执行"),
  PIN("prompts/_super.md", "**登记 ≠ 现在去做下一步**", "同上：登记之后不许顺手把下一步做了"),
  PIN("prompts/_super.md", "custom 另带 `custom_action_id`，dev 另带 `dev_push_mode`（用户没说哪种就先 `ask_user`）", "推进 custom / dev 的必填参数、dev 不替用户选推送方式"),

  // ---- _shared.md ----
  PIN("prompts/_shared.md", "**思考和回复永远用中文**", "语言约定（用户拍板）"),
  PIN("prompts/_shared.md", "相对路径首段必须是子仓目录名", "多仓路径首段规则：UI 靠它认链接，缺前缀的路径会降级成纯文本"),

  // ---- action-build.md ----
  PIN("prompts/action-build.md", "你不需要（也不许）自己 checkout", "隔离工作区里 agent 自己 checkout 会弄坏 worktree"),
  PIN("prompts/action-build.md", "**绝不在错分支上改一行代码**", "写代码前的分支自检：不一致就停"),
  PIN("prompts/action-build.md", "目标分支 = 「## 仓库分支配置」段里这仓的 branch name", "分支自检的比对源必须写明（否则测试任务 / 直跑模式无处可比）"),
  PIN("prompts/action-build.md", "上面这几处**都没给**目标分支才算「无目标可比」", "日常任务豁免只能按『没给目标』判断，不许 agent 凭感觉跳过"),
  PIN("prompts/action-build.md", "**不动 .git**——不 commit、不 push、不 rebase、不 reset、不 stash", "build 只改工作区，提交归 ship / dev"),

  // ---- action-review.md ----
  PIN("prompts/action-review.md", "**不动 .git / 不动业务代码**——不 git commit / 不 push", "review 只读"),
  PIN("prompts/action-review.md", "b 接受偏差，在 plan 被改章节末尾补录说明", "选项文案要与 §6.2 的落地规则一致（补录加在被改章节末尾、不是 plan 末尾）"),

  // ---- action-plan.md ----
  PIN("prompts/action-plan.md", "**只有 D 才用 default**", "只有用户点「稍后再补充」才允许替他选 default"),
  PIN("prompts/action-plan.md", "已 ask_user、用户答「按你推测的来」", "§6 示例里的 default 必须有 ask_user 的出处，别教 agent 无依据地拍板"),
  PIN("prompts/action-plan.md", "「待用户确认 / 待后端拍板 / 待 ask_user」这类字眼只许出现在 §6 待澄清段", "只禁三个具体短语；泛化成「待…」会误伤「待支付 / 待审核」这类业务状态名"),

  // ---- action-dev.md ----
  PIN("prompts/action-dev.md", "不许 force push feature / dev（**只有**提 PR 模式冲突处理里的一次性 `<feature>__conflict` 分支可以 force）", "force push 的唯一例外要写明，否则 __conflict 配方与铁律自相矛盾"),
  PIN("prompts/action-dev.md", "**绝不在任务工作区里创建 / 重置 / 移动本地 `<dev>` 分支**", "worktree 与主仓共享分支 refs，重置本地 dev 会改掉用户主仓"),
  PIN("prompts/action-dev.md", "`has_conflicts: true` → 先别动手", "提 PR 流程里冲突不抢着解：所有仓跑完再统一问"),
  // __conflict 配方（r37：此前删掉整句测试仍全绿；行为级核对在 action-dev-prompt-git.test.ts，它从这一行取命令序列并在真 git 里跑）
  PIN("prompts/action-dev.md", "**仅当还在 merge 态**（`git rev-parse -q --verify MERGE_HEAD` 有输出）才 `git add -A` → `git commit --no-edit`", "无重叠的 merge 会自动合完，此时 commit --no-edit 报 nothing to commit；与 action-ship.md 的 MERGE_HEAD 守卫对齐"),
  PIN("prompts/action-dev.md", "`git push -f origin \"${FEATURE}__conflict\"`（写全 `origin` 和分支名、别用裸 `git push -f`；只有这条一次性分支允许 force）", "force 只许对一次性 __conflict 分支、写全远端与分支名"),
  PIN("prompts/action-dev.md", "`last_commit_hash` = 这个 HEAD_SHA、`source_branch` 改成 `__conflict`、`target_branch` 仍是 dev 分支", "重调 submit_mr 的三个参数口径：sha 取自 __conflict 的 HEAD、source 换成 __conflict、target 不变"),

  // ---- action-ship.md / action-ship-update.md ----
  PIN("prompts/action-ship.md", "只认用户明说要发", "share_to_group：默认不发，但用户明说要发时可以发（别写成一刀切禁止）"),
  PIN("prompts/action-ship.md", "重调回 `skipped_duplicate` 只说明占位还在、可能已发出，别再试；artifact 写「未能确认送达」、结论提醒用户去群里看一眼", "failed 后的善后：不重发、如实记录、让人去群里确认"),
  PIN("prompts/action-ship-update.md", "重调回 `skipped_duplicate` 只说明占位还在、可能已发出，别再试；artifact 写「未能确认送达」、结论提醒用户去群里看一眼", "同上（ship-update 是 ship 的精简版）"),
  PIN("prompts/action-ship-update.md", "不顺手调 `share_to_group`（只认用户明说要发；提测 @ 走 `notify_group_testers`）", "与 action-ship.md 一致：默认不发，但用户明说要发时可以发（r37：此前这里写死「不调」、与完整版互相矛盾）"),
  PIN("prompts/action-ship-update.md", "**不要自己解**（不 merge / rebase 测试分支）", "冲突不自己解：转完整版统一处理"),
  PIN("prompts/action-ship-update.md", "**本 action 之前**、n 最大的 ship", "「上一轮 ship」不能取到当前这一轮自己（它的 n 最大）"),
];

describe("提示词硬约束：关键句必须在（删 / 改一句就红）", () => {
  it.each(PROMPT_PINS.map((p) => [`${p.file} ▸ ${p.needle.slice(0, 40)}`, p] as const))("%s", (_name, pin) => {
    expect(read(pin.file), pin.why).toContain(pin.needle);
  });

  it("钉子表本身没有重复项（复制粘贴多了会让『钉了很多』变成假象）", () => {
    const keys = PROMPT_PINS.map((p) => `${p.file}\u0000${p.needle}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

const submitMrDescription = (): string => {
  const t = flowShipTools.find((x) => x.name === "submit_mr");
  expect(t, "submit_mr 工具必须存在").toBeDefined();
  return t!.description;
};

describe("工具描述 / 动态指令里的硬约束", () => {
  it("submit_mr：冲突时绝不把目标分支 merge / rebase 进源分支；按 playbook 处理、没有就先 ask_user", () => {
    const d = submitMrDescription();
    expect(d).toContain("has_conflicts=true 时绝不把目标分支 merge / rebase 进源分支");
    expect(d).toContain("有当前 playbook 就按它处理");
    expect(d).toContain("没有就先 ask_user");
  });

  it("notify_group_testers 的 skipped_duplicate 回执：不再发新卡、可能已发出也可能没确认送达、failed 重调别再试", () => {
    const hint = buildNotifyTestersResult("skipped_duplicate", "act_9").hint as string;
    expect(hint).toContain("什么都没发");
    expect(hint).toContain("可能已经发出");
    expect(hint).toContain("没能确认送达");
    expect(hint).toContain("别再试");
    expect(hint).toContain("未能确认送达");
    expect(hint).toContain("去群里看一眼");
    // 与工具描述同口径：描述里的「只说明占位还在」不能被 hint 里的「已经发过一张」顶掉
    expect(hint).not.toContain("已经发过一张提测通知卡");
  });

  const devAction = (devPushMode?: "direct" | "mr"): ActionRecord =>
    ({ id: "act_7", n: 7, type: "dev", status: "running", userInstruction: "", artifactPath: "actions/7-dev.md", devPushMode }) as ActionRecord;

  it("dev 的 [DEV_PUSH_MODE] 指令：两种模式有冲突都先 ask_user『AI 智能解还是用户自己解』、不替用户选", () => {
    for (const mode of ["direct", "mr"] as const) {
      const text = buildNextActionDirective({ action: devAction(mode), userInstruction: "" });
      expect(text, mode).toContain("先 `ask_user`：AI 智能解还是用户自己解");
    }
    const mr = buildNextActionDirective({ action: devAction("mr"), userInstruction: "" });
    expect(mr).toContain("不要走直推（不在本地 merge dev、不 push dev 分支）");
    const direct = buildNextActionDirective({ action: devAction("direct"), userInstruction: "" });
    expect(direct).toContain("不要走提 PR（不调 submit_mr）");
    expect(direct).toContain("不创建 / 不重置任何本地 dev 分支");
  });

  it("「答完保持连接」段在 chat / task 两条注入链都接上了（单一源 keepAliveSection，且都带保活通道 curl）", () => {
    for (const file of [
      "src/lib/server/chat-runner.ts",
      "src/lib/server/task-question-inject.ts",
    ]) {
      const src = read(file);
      expect(src, file).toContain("keepAliveSection(");
      // 壳内保活靠 shell 前台 curl（customTool 会被 Cursor 掉断，见 lib/server/loop-wait.ts）
      expect(src, file).toContain("ensureLoopWaitCurl(");
    }
    // 拿不到 curl 时仍退回 customTool 的 wait 模式（老会话 / 通道没开起来）
    expect(read("src/lib/server/turn-discipline.ts")).toContain("wait(until_message=true)");
  });

  it("action 轮明确不许挂 wait(until_message=true)：保持连接只用于对话轮，否则这一轮永不收尾、推进卡死", () => {
    for (const mode of ["direct", "mr"] as const) {
      const text = buildNextActionDirective({ action: devAction(mode), userInstruction: "改个按钮" });
      expect(text, mode).toContain(ACTION_TURN_NO_KEEPALIVE_LINE);
      expect(text).toContain("不要**调 `wait(until_message=true)`");
    }
    // 续接中断的 action 也是 action 轮，同样不许挂
    const resume = buildResumeActionInstruction(
      { id: "t_1", title: "t", repoPaths: [] } as unknown as Task,
      { id: "act_1", type: "build", status: "error", n: 1, userInstruction: "", artifactPath: null, startedAt: 1, endedAt: null } as unknown as ActionRecord,
      [],
      "接着做",
    );
    expect(resume).toContain(ACTION_TURN_NO_KEEPALIVE_LINE);
  });

  it("build 的 checkout 引导：失败 / 工作区脏时不许自己 force / reset（脚本 echo 里没这句，就近补在 hint 里）", () => {
    const task = {
      id: "t_1",
      title: "测 hint",
      repoStatus: "developing",
      runStatus: "idle",
      repoPaths: ["/tmp/fake-repo-for-hint"],
      feishuStoryUrl: "https://project.feishu.cn/x/story/detail/123456",
      actions: [],
      mrs: [],
    } as unknown as Task;
    const plan = planBranchesForBuild(task);
    expect(plan).not.toBeNull();
    expect(plan!.promptHint).toContain("不要自己 force / reset");
    expect(plan!.promptHint).toContain("ask_user");
  });
});

describe("保活段的**位置**：必须压在 recency 钉之后（评审 P2）", () => {
  const task = {
    id: "t_keepalive_order",
    title: "保活顺序",
    mode: "chat",
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths: [],
    createdAt: 1,
    updatedAt: 1,
    events: [],
  } as unknown as Task;

  const build = async (keepAlive: boolean): Promise<string> => {
    const { __buildChatInitialPromptForTest } = await import(
      "@/lib/server/chat-runner"
    );
    return __buildChatInitialPromptForTest(
      task,
      [],
      "（用户规则占位）",
      { text: "帮我把首页改蓝" },
      "",
      "",
      "",
      "",
      true,
      { turns: [], truncated: false },
      keepAlive,
    );
  };

  it("keepAlive=true：保活段在 recency 钉之后，且是整份 prompt 的最后一段", async () => {
    const { keepAliveSection } = await import("@/lib/server/turn-discipline");
    const p = await build(true);
    const pinAt = p.indexOf("把给用户的**完整答案直接写出来**");
    const kaAt = p.indexOf(keepAliveSection());
    expect(pinAt).toBeGreaterThan(0);
    expect(kaAt).toBeGreaterThan(pinAt);
    // 最后一段 = 保活段（末尾只有空白）
    expect(p.slice(kaAt + keepAliveSection().length).trim()).toBe("");
  });

  it("keepAlive=true：钉子本身也改口（不再要求「说完自然结束回复」）", async () => {
    const p = await build(true);
    const pinLine = p
      .split("\n")
      .find((l) => l.includes("把给用户的**完整答案直接写出来**"))!;
    expect(pinLine).toContain("wait(until_message=true)");
    expect(pinLine).not.toContain("说完自然结束回复");
  });

  it("keepAlive=false：钉子保持原样、且整份 prompt 不含保活段", async () => {
    const { keepAliveSection } = await import("@/lib/server/turn-discipline");
    const p = await build(false);
    const pinLine = p
      .split("\n")
      .find((l) => l.includes("把给用户的**完整答案直接写出来**"))!;
    expect(pinLine).toContain("说完自然结束回复");
    expect(p).not.toContain(keepAliveSection());
  });

  it("composeChatPrompt（后续每轮）同样以保活段结尾", async () => {
    const { composeChatPrompt } = await import("@/lib/server/chat-runner");
    const { keepAliveSection } = await import("@/lib/server/turn-discipline");
    const p = composeChatPrompt("再来一句", undefined, undefined, true);
    expect(p.trimEnd().endsWith(keepAliveSection())).toBe(true);
    // 关着就不带
    expect(composeChatPrompt("再来一句")).not.toContain(keepAliveSection());
  });
});

describe("起手 prompt 的附件段也走共享拼装（不再各写一套文案）", () => {
  it("带图 / 带附件的首条消息：文案与 composeChatPrompt 一致、且路径齐全", async () => {
    const { __buildChatInitialPromptForTest } = await import(
      "@/lib/server/chat-runner"
    );
    const { formatAttachmentsBlock } = await import(
      "@/lib/server/attachment-block"
    );
    const t = {
      id: "t_attach_open",
      title: "附件",
      mode: "chat",
      repoStatus: "developing",
      runStatus: "idle",
      currentActionId: null,
      actions: [],
      mrs: [],
      repoPaths: [],
      createdAt: 1,
      updatedAt: 1,
      events: [],
    } as unknown as Task;
    const p = __buildChatInitialPromptForTest(
      t,
      [],
      "（用户规则占位）",
      { text: "这报错咋回事", imagePaths: ["/a.png"], attachmentPaths: ["/b.txt"] },
      "",
      "",
      "",
      "",
      true,
      { turns: [], truncated: false },
    );
    // 与共享拼装逐字一致（旧的「用户附了下面这些图」那套已退役）
    const block = formatAttachmentsBlock({
      imagePaths: ["/a.png"],
      attachmentPaths: ["/b.txt"],
    });
    expect(p).toContain(block);
    expect(p).not.toContain("用户附了下面这些图");
    // 两份路径都在（图在前、文件在后）
    expect(p.indexOf("/a.png")).toBeLessThan(p.indexOf("/b.txt"));
  });
});
