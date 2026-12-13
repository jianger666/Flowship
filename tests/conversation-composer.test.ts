/**
 * 对话输入条（chat / task 共用 ConversationDock）的纯判定与文案。
 *
 * 这批用例钉的是「两种会话形态走同一套推导」——此前 chat 输入岛与 task「跟 AI 说」条各推一遍，
 * 漂出过：task 的停止键不覆盖提交窗口、chat 占位文案不提排队键位……
 * 现在差异只剩文案表与草稿 scope 表，下面逐条钉住。
 */
import { describe, expect, it } from "vitest";

import {
  AWAITING_ANSWER_PLACEHOLDER,
  COMPOSER_COPY,
  COMPOSER_DRAFT_SCOPE,
  KEEP_ALIVE_PLACEHOLDER,
  composerPlaceholder,
  deriveComposerView,
  isConversationHalted,
} from "@/lib/conversation-composer";
import { getRunningQueuePlaceholder } from "@/lib/submit-shortcut";
import type { Task } from "@/lib/types";

const idle = {
  isRunning: false,
  submitting: false,
  awaitingAsk: false,
  backgroundSubagentCount: 0,
};

describe("COMPOSER_DRAFT_SCOPE：草稿存储 scope（不得合并，升级后已存的草稿按这两个 key 读）", () => {
  it("chat = reply、task = talk", () => {
    expect(COMPOSER_DRAFT_SCOPE.chat).toBe("reply");
    expect(COMPOSER_DRAFT_SCOPE.task).toBe("talk");
  });
});

describe("deriveComposerView：输入条这一刻的运行态外观", () => {
  it("空闲：不画运行态、可排队标志开着（只是此刻用不上）", () => {
    expect(deriveComposerView(idle)).toEqual({
      running: false,
      stopOnly: false,
      stopLabel: undefined,
      allowQueueWhileRunning: true,
      busy: false,
      submitting: false,
    });
  });

  it("run 在跑：画运行态（停止键 + 排队发送），busy", () => {
    const v = deriveComposerView({ ...idle, isRunning: true });
    expect(v.running).toBe(true);
    expect(v.busy).toBe(true);
    expect(v.allowQueueWhileRunning).toBe(true);
  });

  it("提交飞行中（run 还没起来的 1.3–6.7s 窗口）：同样画运行态——停止键必须覆盖这段，chat / task 一致", () => {
    const v = deriveComposerView({ ...idle, submitting: true });
    expect(v.running).toBe(true);
    expect(v.busy).toBe(true);
  });

  it("有待答提问：回车 = 隐式跳过那张卡，输入条保持常态——即使 run 挂着也不画运行态、不算忙、不排队", () => {
    const v = deriveComposerView({ ...idle, isRunning: true, awaitingAsk: true });
    expect(v.running).toBe(false);
    expect(v.busy).toBe(false);
    expect(v.allowQueueWhileRunning).toBe(false);
  });

  it("有待答提问时提交仍在飞：busy（换提供方 / 模型此刻不该动），但不画运行态", () => {
    const v = deriveComposerView({ ...idle, submitting: true, awaitingAsk: true });
    expect(v.busy).toBe(true);
    expect(v.running).toBe(false);
  });

  it("后台子代理还在跑、主 AI 空闲：只多一个停止键，tooltip 点名个数", () => {
    const v = deriveComposerView({ ...idle, backgroundSubagentCount: 2 });
    expect(v.stopOnly).toBe(true);
    expect(v.running).toBe(false);
    expect(v.stopLabel).toBe("停止（含 2 个后台子代理）");
  });

  it("已经是完整运行态时不再叠 stopOnly，但停止键 tooltip 仍点名后台子代理", () => {
    const v = deriveComposerView({ ...idle, isRunning: true, backgroundSubagentCount: 1 });
    expect(v.running).toBe(true);
    expect(v.stopOnly).toBe(false);
    expect(v.stopLabel).toBe("停止（含 1 个后台子代理）");
  });
});

describe("composerPlaceholder：优先级 待答提问 > 运行中 > 空闲（按会话形态）", () => {
  const base = {
    awaitingAnswer: false,
    runActive: false,
    submitShortcut: "mod-enter" as const,
    focusKeyLabel: "⌘J",
  };

  it("待答提问：两种形态同一句，指路答题卡", () => {
    for (const kind of ["chat", "task"] as const) {
      expect(composerPlaceholder({ ...base, kind, awaitingAnswer: true, runActive: true })).toBe(
        AWAITING_ANSWER_PLACEHOLDER,
      );
    }
  });

  it("运行中：两种形态同一句——排队键位跟个人提交快捷键走（以前只有 task 提）", () => {
    for (const kind of ["chat", "task"] as const) {
      for (const shortcut of ["mod-enter", "enter"] as const) {
        expect(
          composerPlaceholder({ ...base, kind, runActive: true, submitShortcut: shortcut }),
        ).toBe(getRunningQueuePlaceholder(shortcut));
      }
    }
  });

  it("空闲：chat 提发送键位、task 提聚焦快捷键与 @ 引用", () => {
    const chat = composerPlaceholder({ ...base, kind: "chat" });
    expect(chat).toBe("随便聊、贴图、拖文件、/ 唤起 skill（Cmd/Ctrl+Enter 发送）");
    const chatEnter = composerPlaceholder({ ...base, kind: "chat", submitShortcut: "enter" });
    expect(chatEnter).toContain("Enter 发送，Shift+Enter 换行");

    const task = composerPlaceholder({ ...base, kind: "task" });
    expect(task).toBe("想改、想问、贴图、/ 唤起 skill、@ 引用文件（⌘J）");
    expect(composerPlaceholder({ ...base, kind: "task", focusKeyLabel: "Ctrl+J" })).toContain(
      "Ctrl+J",
    );
  });

  it("aria-label：两种形态同屏互不重名（N2-06）", () => {
    expect(COMPOSER_COPY.chat.ariaLabel).toBe("发消息");
    expect(COMPOSER_COPY.task.ariaLabel).toBe("跟 AI 说");
  });
});

describe("isConversationHalted：提问没人接了（placeholder 不再指路答题卡）", () => {
  const taskOf = (over: Partial<Task>): Pick<Task, "runStatus" | "actions" | "currentActionId"> => ({
    runStatus: "running",
    actions: [],
    currentActionId: null,
    ...over,
  });

  it("run 出错 = 停摆（chat 没有 action，只看这一条）", () => {
    expect(isConversationHalted(taskOf({ runStatus: "error" }))).toBe(true);
    expect(isConversationHalted(taskOf({ runStatus: "running" }))).toBe(false);
  });

  it("当前 action error / cancelled = 停摆；别的 action 的状态不算", () => {
    const actions = [
      { id: "a1", status: "error" },
      { id: "a2", status: "running" },
    ] as unknown as Task["actions"];
    expect(isConversationHalted(taskOf({ actions, currentActionId: "a1" }))).toBe(true);
    expect(isConversationHalted(taskOf({ actions, currentActionId: "a2" }))).toBe(false);
    const cancelled = [{ id: "a3", status: "cancelled" }] as unknown as Task["actions"];
    expect(isConversationHalted(taskOf({ actions: cancelled, currentActionId: "a3" }))).toBe(true);
  });

  it("actions 缺失（老数据 / chat）不炸", () => {
    expect(
      isConversationHalted({
        runStatus: "idle",
        currentActionId: undefined,
      } as unknown as Task),
    ).toBe(false);
  });
});

describe("ComposerView.submitting：给「运行态下按条件放开配置」的调用方用（保活换模型）", () => {
  it("透传 submitting，与 busy 独立（有待答提问时 busy=false 但 submitting 仍可能为真）", () => {
    expect(deriveComposerView({ ...idle, submitting: true }).submitting).toBe(true);
    expect(deriveComposerView({ ...idle, isRunning: true }).submitting).toBe(false);
    const waiting = deriveComposerView({ ...idle, submitting: true, awaitingAsk: true });
    expect(waiting.busy).toBe(true);
    expect(waiting.submitting).toBe(true);
  });
});

describe("答完保持连接（keepAliveIdle）：输入条说「直接发就接着聊」，不是「排队发送」", () => {
  it("保活挂着 → 不画运行态、发送键仍是「发送」、停止键留着（用户可能就想结束这一轮）", () => {
    const v = deriveComposerView({ ...idle, isRunning: true, keepAliveIdle: true });
    expect(v.running).toBe(false);
    expect(v.stopOnly).toBe(true);
    expect(v.allowQueueWhileRunning).toBe(false);
    expect(v.busy).toBe(false);
  });

  it("保活 + 提交飞行中：仍然算忙（HTTP 没回来前别让人再点）", () => {
    const v = deriveComposerView({ ...idle, isRunning: true, keepAliveIdle: true, submitting: true });
    expect(v.busy).toBe(true);
  });

  it("有待答提问时保活标志让位：答题卡的优先级更高", () => {
    const v = deriveComposerView({ ...idle, isRunning: true, keepAliveIdle: true, awaitingAsk: true });
    expect(v.running).toBe(false);
    expect(v.allowQueueWhileRunning).toBe(false);
  });

  it("placeholder：保活说「直接发消息就接着聊」，不再是运行中的排队提示", () => {
    const base = {
      kind: "chat" as const,
      awaitingAnswer: false,
      runActive: true,
      submitShortcut: "enter" as const,
      focusKeyLabel: "⌘J",
    };
    expect(composerPlaceholder({ ...base, keepAliveIdle: true })).toBe(KEEP_ALIVE_PLACEHOLDER);
    // 没保活 → 仍是运行中的排队提示
    expect(composerPlaceholder(base)).toBe(getRunningQueuePlaceholder("enter"));
    // 待答提问优先于保活
    expect(
      composerPlaceholder({ ...base, awaitingAnswer: true, keepAliveIdle: true }),
    ).toBe(AWAITING_ANSWER_PLACEHOLDER);
  });
});
