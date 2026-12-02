/**
 * 编辑已发送的消息（Codex / Cursor IDE 式：替换这条及之后的对话、从这里重跑）——客户端侧：
 *   - planEditRewind / editRewindConfirmCopy（纯函数）：会删多少、会不会还原文件、要不要先停、要不要弹确认；
 *   - 接线契约（源码，只剩渲染侧）：任意一条用户消息都有编辑入口、没接 onEditInPlace 就退回旧的「编辑后追加」语义。
 *     发送链路（确认 → 停 → 回退(mode:edit) → 发新消息 / 失败放回输入框）是行为测试，见 edit-rewind-flow / use-reply-actions。
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { editRewindConfirmCopy, planEditRewind } from "../src/lib/edit-rewind";
import type { TaskEvent } from "../src/lib/types";

let n = 0;
const ev = (
  kind: TaskEvent["kind"],
  text: string,
  meta?: Record<string, unknown>,
): TaskEvent =>
  ({ id: `e${++n}`, ts: n, kind, text, ...(meta ? { meta } : {}) }) as TaskEvent;

const read = (rel: string) =>
  fs.readFile(path.join(process.cwd(), rel), "utf-8");

describe("planEditRewind", () => {
  it("找不到事件 / 目标不是用户消息 → null（不该给这条出编辑入口）", () => {
    const events = [ev("user_reply", "a"), ev("assistant_message", "b")];
    expect(planEditRewind({ events, eventId: "nope", runActive: false })).toBeNull();
    expect(
      planEditRewind({ events, eventId: events[1]!.id, runActive: false }),
    ).toBeNull();
  });

  it("刚发的最后一句、没有检查点、没在跑：不弹确认、不停、删的是它和 AI 对它的回复", () => {
    const events = [
      ev("user_reply", "一"),
      ev("assistant_message", "答一"),
      ev("user_reply", "二"),
      ev("thinking", "想"),
      ev("assistant_message", "答二"),
    ];
    const plan = planEditRewind({ events, eventId: events[2]!.id, runActive: false })!;
    expect(plan).toEqual({
      eventId: events[2]!.id,
      restoresFiles: false,
      laterUserTurns: 0,
      removedEventCount: 3,
      needsStop: false,
      needsConfirm: false,
    });
  });

  it("改更早的一句（之后还有别的轮次）：弹确认，laterUserTurns 数的是之后的用户消息", () => {
    const events = [
      ev("user_reply", "一"),
      ev("assistant_message", "答一"),
      ev("user_reply", "二"),
      ev("assistant_message", "答二"),
      ev("user_reply", "三"),
      ev("assistant_message", "答三"),
    ];
    const plan = planEditRewind({ events, eventId: events[0]!.id, runActive: false })!;
    expect(plan.laterUserTurns).toBe(2);
    expect(plan.removedEventCount).toBe(6);
    expect(plan.needsConfirm).toBe(true);
    expect(plan.restoresFiles).toBe(false);
  });

  it("消息带文件检查点：会还原文件 → 即使是最后一句也要确认", () => {
    const events = [
      ev("user_reply", "改代码", { checkpointed: true }),
      ev("assistant_message", "改好了"),
    ];
    const plan = planEditRewind({ events, eventId: events[0]!.id, runActive: false })!;
    expect(plan.restoresFiles).toBe(true);
    expect(plan.laterUserTurns).toBe(0);
    expect(plan.needsConfirm).toBe(true);
  });

  it("checkpointed 不是严格 true（false / 字符串）不算有检查点", () => {
    for (const checkpointed of [false, "true", 1, undefined]) {
      const events = [
        ev("user_reply", "x", checkpointed === undefined ? undefined : { checkpointed }),
      ];
      expect(
        planEditRewind({ events, eventId: events[0]!.id, runActive: false })!
          .restoresFiles,
      ).toBe(false);
    }
  });

  it("正在跑：要先停；单是在跑不弹确认（改刚发的那句、没检查点）", () => {
    const events = [ev("user_reply", "x"), ev("thinking", "…")];
    const plan = planEditRewind({ events, eventId: events[0]!.id, runActive: true })!;
    expect(plan.needsStop).toBe(true);
    expect(plan.needsConfirm).toBe(false);
  });

  it("其它种类的事件不算「之后的用户消息」（ask 回答 / info 等）", () => {
    const events = [
      ev("user_reply", "x"),
      ev("ask_user_reply", "选 A"),
      ev("info", "i"),
    ];
    expect(
      planEditRewind({ events, eventId: events[0]!.id, runActive: false })!
        .laterUserTurns,
    ).toBe(0);
  });
});

describe("editRewindConfirmCopy", () => {
  const base = {
    eventId: "e",
    restoresFiles: false,
    laterUserTurns: 0,
    removedEventCount: 1,
    needsStop: false,
    needsConfirm: true,
  };

  it("会还原文件：说清覆盖未提交改动 / 暂存区无法恢复 / 之后有几轮", () => {
    const c = editRewindConfirmCopy(
      { ...base, restoresFiles: true, laterUserTurns: 2 },
      { repoBound: true },
    );
    expect(c.description).toContain("恢复文件");
    expect(c.description).toContain("未提交的改动会被覆盖");
    expect(c.description).toContain("暂存区");
    expect(c.description).toContain("其后还有 2 轮");
    expect(c.confirmLabel).toBe("编辑并重发");
  });

  it("只回退对话：写明删几轮；绑了仓才补一句「文件不会被还原」", () => {
    const withRepo = editRewindConfirmCopy(
      { ...base, laterUserTurns: 3 },
      { repoBound: true },
    );
    expect(withRepo.description).toContain("3 轮对话会被删除");
    expect(withRepo.description).toContain("文件不会被还原");
    const noRepo = editRewindConfirmCopy(
      { ...base, laterUserTurns: 3 },
      { repoBound: false },
    );
    expect(noRepo.description).toContain("3 轮对话会被删除");
    expect(noRepo.description).not.toContain("文件");
  });

  it("正在跑：提醒会先停掉当前回复", () => {
    const c = editRewindConfirmCopy(
      { ...base, laterUserTurns: 1, needsStop: true },
      { repoBound: false },
    );
    expect(c.description).toContain("先被停止");
  });
});

// 编辑流程的行为测试：
//  - 回退那一半（确认 → 停 → 回退 → 应用，409 短重试）：tests/edit-rewind-flow.test.ts
//  - 回退成功后「回读图 → 回退 → 让一拍 → 发新消息；失败放回输入框」+ 只有 chat 才有 editInPlace：tests/use-reply-actions.test.ts
describe("接线契约", () => {
  it("rows：传了 onEditInPlace → 编辑入口走它、文案说明会替换；没传 → 退回旧「编辑后重发（原消息保留）」", async () => {
    const src = await read("src/components/tasks/event-stream/rows.tsx");
    expect(src).toMatch(/const editHandler = onEditInPlace \?\? onResend;/);
    // 编辑态与「发送」都以 editHandler 为准（不是只认 onResend）
    expect(src).toMatch(/if \(editing && editHandler\) \{/);
    // 发送带的是编辑框（user-edit-form）里最终的正文 + 图：见 tests/user-edit-images.test.ts
    expect(src).toMatch(/const ok = await runEdit\(text, ev, images\);/);
    // （定时触发的消息不是用户说的话，另加 `!isScheduleMsg &&` 不给编辑 / 重发——见 schedule-wiring-contract；
    //  并入同会话的群成员的话同理加 `!isNonOwnerGroupMsg &&`）
    expect(src).toMatch(
      /editHandler &&\s*(?:!isScheduleMsg &&\s*)?(?:!isNonOwnerGroupMsg &&\s*)?\{\s*key: "edit"/,
    );
    expect(src).toContain("编辑（之后的对话会被替换）");
    expect(src).toContain("编辑后重发（原消息保留）");
    // 「原样重发」仍只认 onResend（只有最后一条）
    expect(src).toMatch(
      /onResend &&\s*(?:!isScheduleMsg &&\s*)?(?:!isNonOwnerGroupMsg &&\s*)?\{\s*key: "resend"/,
    );
  });

  it("task-store：rewindChatToEvent 带 mode 才把它写进请求体；缺省体不变", async () => {
    const src = await read("src/lib/task-store.ts");
    expect(src).toMatch(
      /opts\?\.mode \? \{ eventId, mode: opts\.mode \} : \{ eventId \}/,
    );
  });
});
