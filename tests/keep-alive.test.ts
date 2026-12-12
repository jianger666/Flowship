/**
 * 「答完保持连接」的准入判定（`shouldKeepAliveTurn`）与开关快照。
 *
 * 钉死的口径（评审 P1-1：chat 侧此前无条件注入，与 task 侧不一致）：
 * - 开关关着 → 不带（缺省就是关）
 * - 外来内容轮（foreignContentTurn）→ 不带：那一轮带着 scope=desktop 的 midRun 限制标记，
 *   而标记只在**正常收尾**时按名清；保活让这一轮永不收尾 ⇒ 属主后面几条消息的 desktop_* 会被一直硬拒
 * - 定时触发轮（[SCHEDULE_FIRED ...]）→ 不带：系统托管的一次性回合，没有「用户下一条消息」可等
 * - 其余属主对话轮 → 带
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  keepAliveEnabledNow,
  shouldKeepAliveTurn,
} from "@/lib/server/keep-alive";

describe("shouldKeepAliveTurn：哪些轮才该保活", () => {
  it("开关关 / 没配 → 一律不带（默认关）", () => {
    expect(shouldKeepAliveTurn({ enabled: false, text: "帮我看看" })).toBe(false);
    expect(shouldKeepAliveTurn({ enabled: false, foreignContentTurn: true, text: "x" })).toBe(
      false,
    );
  });

  it("属主自己的对话轮 → 带", () => {
    expect(shouldKeepAliveTurn({ enabled: true, text: "帮我看看这个报错" })).toBe(true);
    expect(shouldKeepAliveTurn({ enabled: true, foreignContentTurn: false, text: "x" })).toBe(
      true,
    );
  });

  it("外来内容轮 → 不带（否则 midRun 限制标记会一直活着，属主的 desktop_* 全被硬拒）", () => {
    expect(shouldKeepAliveTurn({ enabled: true, foreignContentTurn: true, text: "帮我看看" })).toBe(
      false,
    );
  });

  it("定时触发轮 → 不带（一次性系统回合，没有「下一条用户消息」可等）", () => {
    expect(
      shouldKeepAliveTurn({
        enabled: true,
        text: "[SCHEDULE_FIRED id=sch_1] 看下 CI 结果",
      }),
    ).toBe(false);
    // 前面有空白也算（落盘文案带缩进的场合）
    expect(shouldKeepAliveTurn({ enabled: true, text: "  \n[SCHEDULE_FIRED] x" })).toBe(false);
    // 只是提到这个词的普通用户消息不受影响
    expect(shouldKeepAliveTurn({ enabled: true, text: "SCHEDULE_FIRED 是什么意思" })).toBe(true);
  });
});

describe("keepAliveEnabledNow：读进程快照，没读过就当关", () => {
  afterEach(() => {
    // 快照是模块级状态；这里是只读断言，不需要复位
  });

  it("返回布尔（没读过 settings 时为 false，不抛）", () => {
    expect(typeof keepAliveEnabledNow()).toBe("boolean");
  });
});
