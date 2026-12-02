/**
 * 运行中输入框 placeholder 的键位提示必须跟个人提交快捷键一致（第二轮 review U3b-04）。
 *
 * 之前 task 说话条写死「AI 正在跑，回车排队…」，而默认设置是 `mod-enter`：
 * 用户照着提示按 Enter 只会换行、排不进队。
 * （输入条现在是 chat / task 共用的 ConversationDock，「占位文案真的按个人快捷键走」见
 *  tests/conversation-composer.test.ts 与 tests/use-conversation-composer.test.ts。）
 */
import { describe, expect, it } from "vitest";

import { getRunningQueuePlaceholder } from "@/lib/submit-shortcut";

describe("getRunningQueuePlaceholder", () => {
  it("mod-enter（默认）：提示 Cmd/Ctrl+Enter，不再说「回车」", () => {
    const text = getRunningQueuePlaceholder("mod-enter");
    expect(text).toContain("Cmd/Ctrl+Enter");
    expect(text).toContain("排队");
    expect(text).not.toContain("回车");
  });

  it("enter：提示 Enter", () => {
    const text = getRunningQueuePlaceholder("enter");
    expect(text).toContain("Enter");
    expect(text).not.toContain("Cmd/Ctrl");
  });
});
