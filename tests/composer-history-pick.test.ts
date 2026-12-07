/**
 * 输入框 ↑ 历史不带页面元素块（2026-12-04 用户反馈：「发出去我期望也是无感的，不要展示在气泡框里面一大堆」）。
 *
 * 事实：内置浏览器点选的结果是十几行「摘自网页」样板，发出去时跟用户那句话拼在同一条 user_reply 里。
 * ↑ 历史原先直接倒出整条 ev.text——按一下 ↑，样板整段进了输入框，用户那句话又被淹没。
 * 现在历史里只留用户自己的话（块和图片一样属于附件，↑ 不带）；只发了卡片没写字的那条没东西可召回，跳过。
 */
import { describe, expect, it } from "vitest";

import { composePickedText } from "@/components/browser/pick-compose";
import {
  buildActionInstructionHistory,
  buildInputHistory,
  buildTaskInputHistory,
} from "@/lib/composer-history";
import { joinPickBlocks } from "@/lib/pick-blocks";
import type { ActionRecord, TaskEvent } from "@/lib/types";

const block = (name: string): string =>
  composePickedText({
    url: "https://example.com/orders/1",
    title: "订单详情",
    selector: "main > button.primary",
    role: "button",
    name,
    outerHTML: "<button>改</button>",
    text: "改",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    reactSource: null,
  });

let seq = 0;
const reply = (text: string, ts: number): TaskEvent => {
  seq += 1;
  return { id: `p${seq}`, kind: "user_reply", text, ts };
};

describe("buildInputHistory：页面元素块不进 ↑ 历史", () => {
  it("带卡片的那条只召回用户的话（新→旧顺序不变）", () => {
    const events = [
      reply("先看一下首页", 100),
      reply(joinPickBlocks([block("修改 Billing 国家")], "这里为什么不对"), 200),
      reply("再改一下命名", 300),
    ];
    expect(buildInputHistory(events)).toEqual(["再改一下命名", "这里为什么不对", "先看一下首页"]);
  });

  it("历史里任何一条都没有样板（不会有「摘自网页」「网页内容到此结束」）", () => {
    const events = [
      reply(joinPickBlocks([block("A"), block("B")], "对比一下"), 100),
      reply(joinPickBlocks([block("C")], ""), 200),
    ];
    const hist = buildInputHistory(events);
    expect(hist).toEqual(["对比一下"]);
    for (const h of hist) {
      expect(h).not.toContain("摘自网页");
      expect(h).not.toContain("网页内容到此结束");
    }
  });

  it("只发了卡片、没写字：没东西可召回，跳过（不留空条目）", () => {
    const events = [reply("上一句", 100), reply(joinPickBlocks([block("A")], ""), 200)];
    expect(buildInputHistory(events)).toEqual(["上一句"]);
  });

  it("只发卡片的那条被跳过之后，两侧相同的话变成相邻重复、也只留一条（↑ 不用按两下）", () => {
    const events = [
      reply("同一句", 100),
      reply(joinPickBlocks([block("A")], ""), 200),
      reply("同一句", 300),
    ];
    expect(buildInputHistory(events)).toEqual(["同一句"]);
  });

  it("去重按「用户的话」比：同一句话配不同元素连发，算相邻重复", () => {
    const events = [
      reply(joinPickBlocks([block("A")], "这里为什么不对"), 100),
      reply(joinPickBlocks([block("B")], "这里为什么不对"), 200),
    ];
    expect(buildInputHistory(events)).toEqual(["这里为什么不对"]);
  });

  it("老消息里块在正文中间：剩下的话照常召回", () => {
    const events = [reply(`看下这个\n\n${block("A")}\n\n为什么不对`, 100)];
    expect(buildInputHistory(events)).toEqual(["看下这个\n\n为什么不对"]);
  });

  it("没有块的消息原样召回（只 trim 首尾，与改动前一致）", () => {
    const events = [reply("  多行\n\n文本  ", 100)];
    expect(buildInputHistory(events)).toEqual(["多行\n\n文本"]);
  });
});

describe("buildTaskInputHistory / buildActionInstructionHistory 同口径", () => {
  const action = (n: number, userInstruction: string, startedAt: number): ActionRecord =>
    ({
      id: `a${n}`,
      n,
      type: "plan",
      status: "completed",
      userInstruction,
      artifactPath: null,
      startedAt,
      endedAt: startedAt + 1,
    }) as ActionRecord;

  it("task 输入条：user_reply 里的块不进历史，action 指令照常并入", () => {
    const events = [reply(joinPickBlocks([block("A")], "看看这个按钮"), 300)];
    const actions = [action(1, "出方案", 100)];
    expect(buildTaskInputHistory(events, actions)).toEqual(["看看这个按钮", "出方案"]);
  });

  it("action 指令本身不会有块，但同一入口一视同仁（不会因为过滤把正常指令吞掉）", () => {
    expect(buildActionInstructionHistory([action(1, "按方案实现", 100)])).toEqual(["按方案实现"]);
  });
});
