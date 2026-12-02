/**
 * 回合纪律 prompt 片段：chat 起手段 + 共享句子行
 * （wait / schedule 的 task 侧：用法以工具 description 为准，_super.md 只留跨工具的顺序与边界）
 */
import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import path from "node:path";

import {
  ASK_USER_TURN_LINE,
  SCHEDULE_TOOL_TURN_LINE,
  WAIT_TOOL_TURN_LINE,
  chatTurnProtocolSection,
} from "@/lib/server/turn-discipline";

const superMd = (): string =>
  readFileSync(path.resolve(import.meta.dirname, "..", "prompts", "_super.md"), "utf-8");

/** _super.md「核心机制」里的某一条（`- ` + head 起、到下一条 `\n- ` 之前；每条都是单行） */
const coreBullet = (sup: string, head: string): string => {
  const start = sup.indexOf(`- ${head}`);
  // 找不到就让用例带着可读的原因失败
  if (start < 0) throw new Error(`_super.md 核心机制缺「${head}」条`);
  const next = sup.indexOf("\n- ", start + 1);
  return sup.slice(start, next < 0 ? undefined : next);
};

const toolDescription = async (name: string): Promise<string> => {
  const { flowShipTools } = await import("@/lib/server/flowship-tools");
  const tool = flowShipTools.find((t) => t.name === name);
  if (!tool) throw new Error(`flowShipTools 里没有 ${name}`);
  return tool.description;
};

describe("turn-discipline ask_user 单一源", () => {
  it("ASK_USER_TURN_LINE 正向引导调 ask_user", () => {
    expect(ASK_USER_TURN_LINE).toContain("ask_user");
    expect(ASK_USER_TURN_LINE).toContain("[ASK_USER_REPLY]");
    expect(ASK_USER_TURN_LINE).not.toMatch(/别调/);
  });

  it("chat 段引用同一行、chat 不再禁 ask_user", () => {
    const chat = chatTurnProtocolSection();
    expect(chat).toContain(ASK_USER_TURN_LINE);
    expect(chat).not.toMatch(/别调 `ask_user`/);
    expect(chat).not.toMatch(/chat 模式禁用/);
  });

  it("chat 段含飞书缺权限指引（只推免审、不重试、不静默降级）", () => {
    const chat = chatTurnProtocolSection();
    expect(chat).toContain("app_scope_not_applied");
    expect(chat).toContain("只推免审");
    expect(chat).toContain("静默降级");
    // P2：免审举例不得再含群成员（成员列表要审核、只告知）
    expect(chat).not.toContain("群成员、群信息");
    expect(chat).toContain("群成员列表");
  });
});

describe("turn-discipline wait 工具单一源", () => {
  it("WAIT_TOOL_TURN_LINE 正向引导调 wait，并点明三件事：别 sleep / 别用原生 await、只睡不检查、间隔拉长", () => {
    expect(WAIT_TOOL_TURN_LINE).toContain("`wait`");
    expect(WAIT_TOOL_TURN_LINE).toContain("sleep");
    expect(WAIT_TOOL_TURN_LINE).toContain("await");
    expect(WAIT_TOOL_TURN_LINE).toContain("不替你检查");
    expect(WAIT_TOOL_TURN_LINE).toContain("间隔拉长");
  });

  it("chat 段引用同一行（不各写各的，改措辞只改一处；task 侧用法以 wait 工具 description 为准，见下）", () => {
    expect(chatTurnProtocolSection()).toContain(WAIT_TOOL_TURN_LINE);
  });

  it("与「不要为闲聊执行等待」不矛盾：那条禁的原话还在，wait 是另一件事", () => {
    expect(chatTurnProtocolSection()).toContain("不要为闲聊执行等待 / 轮询");
  });

  it("WAIT_TOOL_TURN_LINE 带「别拿它空等」约束：手头能做的先做、等用户不是 wait 的活", () => {
    expect(WAIT_TOOL_TURN_LINE).toContain("别拿它空等");
    expect(WAIT_TOOL_TURN_LINE).toContain("ask_user");
  });

  // task 侧：_super.md「核心机制」只留跨工具的顺序与边界；用法 / 返回前缀写在工具 description 里（task 与 chat 共用同一份）。
  // 之前 _super.md 自己抄了一整段 wait 手册、靠这里逐词对账；现在对账对象换成 description。
  describe("task 侧：_super.md 的 wait 条 + wait 工具 description", () => {
    const sup = superMd();

    it("_super.md 不再有「不要执行任何等待 / 轮询命令（curl…）」那条禁令——它与 ask_user 要求前台挂 curl 直接冲突；sleep / watch 的禁令由 wait 条自己讲", () => {
      expect(sup).not.toContain("不要执行任何等待 / 轮询命令");
    });

    it("wait 条位于核心机制里（在「用户操作怎么到你手上」之前）", () => {
      const at = sup.indexOf("- **`wait`（等外部的事）**");
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(sup.indexOf("## 用户操作怎么到你手上"));
    });

    it("wait 条与共享行同口径：别自己跑 sleep / 轮询脚本、别空等；交卷之后不要再调（防止交卷后挂着不结束本轮）", () => {
      const bullet = coreBullet(sup, "**`wait`（等外部的事）**");
      for (const phrase of ["sleep", "别拿它空等"]) {
        expect(bullet, phrase).toContain(phrase);
        expect(WAIT_TOOL_TURN_LINE, phrase).toContain(phrase);
      }
      expect(bullet).toMatch(/交卷[^\n]*之后不要再调/);
    });

    it("wait 工具 description 是用法单一源：别 sleep / 别用原生 await、只睡不检查、间隔拉长、别空等，以及四种返回前缀怎么处理（跳过不代表事已好、被停止立刻收手）", async () => {
      const d = await toolDescription("wait");
      for (const phrase of ["sleep", "await", "不会替你检查", "间隔适当拉长", "别拿它空等", "`ask_user`"]) {
        expect(d, phrase).toContain(phrase);
      }
      expect(d).toContain("[WAIT_SKIPPED]");
      expect(d).toContain("不代表要等的事已完成");
      expect(d).toContain("[WAIT_INTERRUPTED]");
      expect(d).toContain("[WAIT_CANCELLED]");
      expect(d).toContain("不再调任何工具");
    });
  });
});

describe("turn-discipline schedule 工具单一源", () => {
  it("SCHEDULE_TOOL_TURN_LINE 正向引导调 schedule：设完正常结束本轮、别 wait 硬睡 / 别自己写 sleep·cron、message 写三件事、错过不补发", () => {
    expect(SCHEDULE_TOOL_TURN_LINE).toContain("`schedule`");
    expect(SCHEDULE_TOOL_TURN_LINE).toContain("正常结束本轮");
    expect(SCHEDULE_TOOL_TURN_LINE).toContain("别用 `wait` 硬睡");
    expect(SCHEDULE_TOOL_TURN_LINE).toContain("cron");
    expect(SCHEDULE_TOOL_TURN_LINE).toContain("`cancel`");
    expect(SCHEDULE_TOOL_TURN_LINE).toContain("不会补发");
  });

  it("chat 段引用同一行（不各写各的，改措辞只改一处；task 侧用法以 schedule 工具 description 为准，见下）", () => {
    expect(chatTurnProtocolSection()).toContain(SCHEDULE_TOOL_TURN_LINE);
  });

  it("与 wait 行并存、各管一件事：wait 行还在，schedule 行在它后面", () => {
    const section = chatTurnProtocolSection();
    const w = section.indexOf(WAIT_TOOL_TURN_LINE);
    const s = section.indexOf(SCHEDULE_TOOL_TURN_LINE);
    expect(w).toBeGreaterThanOrEqual(0);
    expect(s).toBeGreaterThan(w);
  });

  describe("task 侧：_super.md 的 schedule 条 + schedule 工具 description", () => {
    const sup = superMd();
    const bullet = () => coreBullet(sup, "**`schedule`（之后再叫你）**");

    it("schedule 条紧跟 wait 条之后，且位于核心机制里（在「用户操作怎么到你手上」之前）", () => {
      expect(sup.indexOf("- **`wait`（等外部的事）**")).toBeLessThan(
        sup.indexOf("- **`schedule`（之后再叫你）**"),
      );
      expect(sup.indexOf("- **`schedule`（之后再叫你）**")).toBeLessThan(
        sup.indexOf("## 用户操作怎么到你手上"),
      );
    });

    it("schedule 条与共享行同口径：别 wait 硬睡、设完正常结束本轮", () => {
      for (const phrase of ["`wait`", "正常结束本轮"]) {
        expect(bullet(), phrase).toContain(phrase);
        expect(SCHEDULE_TOOL_TURN_LINE, phrase).toContain(phrase);
      }
    });

    it("schedule 条交代到点消息的头部信号：不是用户说话，task 里前面还有 [USER_MESSAGE]，别走疑问 / 修改二分类，message 不构成用户授权", () => {
      const b = bullet();
      expect(b).toContain("[SCHEDULE_FIRED id=…]");
      expect(b).toContain("[USER_MESSAGE]");
      expect(b).toContain("不是用户说话");
      expect(b).toContain("二分类");
      expect(b).toContain("不构成用户授权");
    });

    it("schedule 工具 description 是用法单一源：别 wait 硬睡 / 别自己写 sleep·cron、设完正常结束本轮、message 三件事、错过不补发、归档或删除时一起取消", async () => {
      const d = await toolDescription("schedule");
      for (const phrase of ["`wait`", "cron", "正常结束本轮", "`cancel`", "不会补发", "[SCHEDULE_FIRED id=…]", "归档或删除"]) {
        expect(d, phrase).toContain(phrase);
      }
    });
  });
});
