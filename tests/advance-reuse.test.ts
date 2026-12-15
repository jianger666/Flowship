/**
 * 推进「续用当前会话」的默认值口径（v1.10.7 用户拍板：默认续用，设置页可关，弹窗可单次覆盖）。
 *
 * 纯判定单独钉住，是因为它被三处共享：推进路由（决定 route 层面的 reuseAgent）、
 * 设置页开关（决定默认值）、推进弹窗（决定勾选框初始值）；任何一处自作主张就会变成
 * 「设置关了还在续用」/「弹窗取消了还续用」这类静默不一致。
 */
import { describe, expect, it } from "vitest";

import { resolveAdvanceReuseAgent } from "@/lib/server/advance-reuse";

describe("resolveAdvanceReuseAgent", () => {
  it("显式给值优先：弹窗里取消 / 勾上都听用户的", () => {
    expect(resolveAdvanceReuseAgent(false, true)).toBe(false);
    expect(resolveAdvanceReuseAgent(true, false)).toBe(true);
  });

  it("没给值 → 跟设置页走（开着续用、关掉新起）", () => {
    expect(resolveAdvanceReuseAgent(undefined, true)).toBe(true);
    expect(resolveAdvanceReuseAgent(undefined, false)).toBe(false);
  });

  it("设置快照还没读过（undefined）→ 按默认续用，不因为「没读盘」白重建一次会话", () => {
    expect(resolveAdvanceReuseAgent(undefined, undefined)).toBe(true);
  });
});
