/**
 * 事件流 action 归属标带序号（第二轮 review V18-01）：
 * `actionTagLabel` 与左栏时间线 chip 同形（`#n 短标签`），自定义 action 用自己的名字；
 * rows.tsx 不再裸查 ACTION_LABEL_SHORT。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { actionDisplayLabel, actionTagLabel } from "@/lib/task-display";

const source = (rel: string) =>
  readFileSync(path.resolve(import.meta.dirname, "..", rel), "utf-8");

describe("事件流 action 归属标带序号（V18-01）", () => {
  it("actionTagLabel：与时间线 chip 同形 `#n 短标签`，自定义 action 用自己的名字", () => {
    expect(actionTagLabel({ n: 2, type: "build" })).toBe(
      `#2 ${actionDisplayLabel({ type: "build" }, "short")}`,
    );
    expect(actionTagLabel({ n: 1, type: "build" })).not.toBe(
      actionTagLabel({ n: 3, type: "build" }),
    );
    expect(
      actionTagLabel({ n: 4, type: "custom", customLabel: "写周报" }),
    ).toBe("#4 写周报");
  });

  it("rows.tsx 不再裸查 ACTION_LABEL_SHORT，全部走 actionTagLabel", () => {
    const rows = source("src/components/tasks/event-stream/rows.tsx");
    expect(rows).not.toContain("ACTION_LABEL_SHORT");
    expect(rows).toContain("actionTagLabel(action)");
  });
});
