/**
 * 任务会话的 skill 索引标 action：让 AI 知道哪个 skill 同时是推进面板里的自定义 action、`custom_action_id` 是什么。
 *
 * 背景（2026-11 实例）：用户点名「上线审查一下」，AI 只知道这个名字，不知道它是个 action、更不知道 id，
 * `advance_next` 就不敢调——明明 skill 在索引里、`.flowship-action.json` 也读到了，仍说「没有清单、调了是猜」。
 *
 * 守这几件事：
 *  1. attachActionsToSkills：按 skill 名挂 action、不改入参、对不上的条目原样；
 *  2. 渲染：有 action 的 skill 多一行 `action: 「label」→ custom_action_id=<id>` + 段首一行说明；
 *     没有任何 action 时（聊天等路径）索引一字不变；压缩版（prompt 预算紧张时用）不丢这一行；
 *  3. annotateSkillsWithActions：用面板同源的清单标注；空索引不读盘；读盘失败 fail-open（标注失败不能拖垮会话启动）；
 *  4. renderCustomActionRosterLine（one-shot 提示词里的清单行）：非空列清单，空 / 读不出来 → 空串（整行不加）。
 *
 * 不在这里验证：task-runner 里是否真的把标注接在 skillsPromise 上（要起会话）、模型看到这行后是否真的会调（要真模型）。
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { listVisibleCustomActions } = vi.hoisted(() => ({
  listVisibleCustomActions: vi.fn(),
}));
vi.mock("@/lib/server/advance-options", () => ({ listVisibleCustomActions }));

import {
  SKILL_ACTION_LEGEND,
  attachActionsToSkills,
  renderSkillActionLine,
  renderSkillsForPrompt,
  type SkillEntry,
} from "@/lib/server/skills-loader";
import {
  annotateSkillsWithActions,
  renderCustomActionRosterLine,
  renderSkillsCompressed,
} from "@/lib/server/task-prompts";

const ORIG = process.env.FLOWSHIP_DATA_DIR;
beforeEach(() => {
  // 只用来拼「自管 skill 目录」那行提示，不会真去读 / 建这个目录
  process.env.FLOWSHIP_DATA_DIR = path.join(path.sep, "tmp", "flowship-skill-action-data");
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  if (ORIG === undefined) delete process.env.FLOWSHIP_DATA_DIR;
  else process.env.FLOWSHIP_DATA_DIR = ORIG;
});

const skill = (name: string, over: Partial<SkillEntry> = {}): SkillEntry => ({
  name,
  description: `${name} 的简介`,
  absPath: `/x/${name}/SKILL.md`,
  ...over,
});

const releaseReview = {
  id: "app:release-review",
  label: "上线审查",
  skill: "release-review",
};
const fixBug = { id: "app:fix-bug", label: "改bug", skill: "fix-bug" };

describe("attachActionsToSkills", () => {
  it("按 skill 名挂 action；对不上的条目原样（同一个对象）；不改入参", () => {
    const a = skill("release-review");
    const b = skill("other");
    const out = attachActionsToSkills([a, b], [releaseReview]);
    expect(out[0]).toEqual({
      ...a,
      action: { id: "app:release-review", label: "上线审查" },
    });
    expect(out[1]).toBe(b);
    expect(a.action).toBeUndefined();
  });

  it("没有任何 action → 返回新数组、条目原样不带 action", () => {
    const a = skill("a");
    const input = [a];
    const out = attachActionsToSkills(input, []);
    expect(out).not.toBe(input);
    expect(out).toEqual([a]);
    expect(out[0]!.action).toBeUndefined();
  });

  it("def.skill 为空 / 只有空白不参与匹配；skill 名两端的空白被忽略", () => {
    const out = attachActionsToSkills(
      [skill("release-review"), skill("fix-bug")],
      [
        { id: "ca_old", label: "老流程", skill: "" },
        { id: "ca_blank", label: "空白", skill: "   " },
        { ...releaseReview, skill: " release-review " },
      ],
    );
    expect(out[0]!.action?.id).toBe("app:release-review");
    expect(out[1]!.action).toBeUndefined();
  });

  it("同一个 skill 对上多条 action：取排在前面的", () => {
    const out = attachActionsToSkills(
      [skill("release-review")],
      [releaseReview, { id: "team:release-review", label: "团队版", skill: "release-review" }],
    );
    expect(out[0]!.action).toEqual({ id: "app:release-review", label: "上线审查" });
  });
});

describe("skill 索引渲染", () => {
  it("有 action 的 skill 多一行 `action: 「label」→ custom_action_id=<id>`，紧跟它自己的 path 行；段首补一行说明", () => {
    const text = renderSkillsForPrompt(
      attachActionsToSkills([skill("release-review"), skill("other")], [releaseReview]),
    );
    expect(text).toContain(SKILL_ACTION_LEGEND);

    const lines = text.split("\n");
    const i = lines.indexOf("- **release-review**");
    expect(lines[i + 2]).toBe("  path: /x/release-review/SKILL.md");
    expect(lines[i + 3]).toBe("  action: 「上线审查」→ custom_action_id=app:release-review");

    // 没挂 action 的 skill 不带这一行
    const j = lines.indexOf("- **other**");
    expect(lines.slice(j, j + 3).join("\n")).not.toContain("action:");
  });

  it("没有任何 skill 带 action（聊天等路径）→ 索引里没有 action 行、也没有段首说明", () => {
    const text = renderSkillsForPrompt([skill("a"), skill("b")]);
    expect(text).not.toContain("action:");
    expect(text).not.toContain(SKILL_ACTION_LEGEND);
  });

  it("label 里的换行被压平：用户起的名字不能撑成多行、冒充索引里的下一个条目", () => {
    const line = renderSkillActionLine({ id: "app:x", label: "第一行\n- **evil**" });
    expect(line).not.toContain("\n");
    expect(line).toContain("custom_action_id=app:x");
  });

  it("压缩版（prompt 预算紧张时用）也保留 action 行和段首说明，desc 照常截断", () => {
    const longDesc = "很长的简介".repeat(60);
    const text = renderSkillsCompressed(
      attachActionsToSkills([skill("release-review", { description: longDesc })], [releaseReview]),
    );
    expect(text).toContain(SKILL_ACTION_LEGEND);
    expect(text).toContain("  action: 「上线审查」→ custom_action_id=app:release-review");
    expect(text).not.toContain(longDesc);
    expect(text).toContain("已因 prompt 预算压缩");
  });

  it("压缩版没有任何 action 时同样不出现 action 行 / 说明", () => {
    const text = renderSkillsCompressed([skill("a")]);
    expect(text).not.toContain("action:");
    expect(text).not.toContain(SKILL_ACTION_LEGEND);
  });
});

describe("annotateSkillsWithActions（任务会话起会话前标注；fail-open）", () => {
  it("用推进面板同源的清单标注：对上的挂 action，没对上的不动", async () => {
    listVisibleCustomActions.mockResolvedValue([releaseReview, fixBug]);
    const out = await annotateSkillsWithActions([skill("fix-bug"), skill("plain")]);
    expect(out[0]!.action).toEqual({ id: "app:fix-bug", label: "改bug" });
    expect(out[1]!.action).toBeUndefined();
  });

  it("空索引直接返回、不去读盘", async () => {
    const empty: SkillEntry[] = [];
    expect(await annotateSkillsWithActions(empty)).toBe(empty);
    expect(listVisibleCustomActions).not.toHaveBeenCalled();
  });

  it("清单读不出来 → 原样返回同一个数组、不抛（标注失败不能拖垮会话启动）", async () => {
    listVisibleCustomActions.mockRejectedValue(new Error("EIO"));
    const skills = [skill("fix-bug")];
    expect(await annotateSkillsWithActions(skills)).toBe(skills);
  });
});

describe("renderCustomActionRosterLine（one-shot 提示词里的清单行）", () => {
  it("非空：单行，列「label」(id)，并说明 custom_action_id 直接抄括号里的 id", async () => {
    listVisibleCustomActions.mockResolvedValue([fixBug, releaseReview]);
    const line = await renderCustomActionRosterLine();
    expect(line.startsWith("- 当前可推进的自定义 action")).toBe(true);
    expect(line).toContain("「改bug」(app:fix-bug)、「上线审查」(app:release-review)");
    expect(line).toContain("custom_action_id");
    expect(line).not.toContain("\n");
  });

  it("空清单 / 读不出来 → 空串（调用方整行不加，不对模型说「没有」）", async () => {
    listVisibleCustomActions.mockResolvedValue([]);
    expect(await renderCustomActionRosterLine()).toBe("");
    listVisibleCustomActions.mockRejectedValue(new Error("EIO"));
    expect(await renderCustomActionRosterLine()).toBe("");
  });
});
