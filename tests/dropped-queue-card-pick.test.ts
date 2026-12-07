/**
 * 「排队消息未送达」卡 × 页面元素块（内置浏览器点选的结果）
 *
 * 用户对那段给 AI 看的样板文案没有感知——他只是标记了网页上的一个区域。run 出错 / 会话关闭时，
 * 排在队里的那条带元素的消息被服务端丢掉，卡片要把它完整摆出来；这时不能把十几行样板原样摊在卡里：
 *  1. 块画成只读小卡片（与事件流气泡同一个 PickChipList），li 里只剩用户的话；
 *  2. 「复制」只复制用户的话（`joinDroppedTextsForCopy`），只发了卡片就退回 ［页面元素：名称］；
 *  3. 「放回输入框」仍给**原文**（composer 的 restore 会把块认回输入框上方的卡片）——字节不变。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { composePickedText } from "@/components/browser/pick-compose";
import { DroppedQueueCard } from "@/components/tasks/event-stream/dropped-queue-card";
import { joinDroppedTexts, joinDroppedTextsForCopy } from "@/lib/chat-stream-display";
import { joinPickBlocks } from "@/lib/pick-blocks";
import type { TaskEvent } from "@/lib/types";

const block = composePickedText({
  url: "https://example.com/orders/1",
  title: "订单详情",
  selector: "main > button.primary",
  role: "button",
  name: "修改 Billing 国家",
  outerHTML: `<button class="primary">修改</button>`,
  text: "修改",
  rect: { x: 0, y: 0, width: 10, height: 10 },
  reactSource: { file: "src/pages/order/detail.tsx", line: 42, component: "OrderCard" },
});

const WITH_WORDS = joinPickBlocks([block], "把这个按钮改成红色");
const CARD_ONLY = joinPickBlocks([block], "");
const PLAIN = "普通的一条";

const ev = {
  id: "ev_dropped",
  ts: 1,
  kind: "info",
  text: "已停止，3 条排队消息未送达、请重新发送：\n- …",
} as unknown as TaskEvent;

const render = (texts: string[]): string =>
  renderToStaticMarkup(createElement(DroppedQueueCard, { ev, texts }));

const LEAKS = ["摘自网页", "网页内容到此结束", "main &gt; button.primary", "&lt;button", "detail.tsx", "引用页面元素（"];

describe("DroppedQueueCard：带页面元素的消息不摊样板", () => {
  it("块画成小卡片 + 用户的话；样板 / 选择器 / HTML / 源码路径一个字都不出现在卡里", () => {
    const html = render([WITH_WORDS, PLAIN]);
    expect(html).toContain("把这个按钮改成红色");
    expect(html).toContain("查看引用的页面元素：修改 Billing 国家");
    expect(html).toContain(PLAIN);
    for (const leak of LEAKS) expect(html).not.toContain(leak);
  });

  it("只发了卡片没写字：只有卡片（不是空白文本块）", () => {
    const html = render([CARD_ONLY]);
    expect(html).toContain("查看引用的页面元素：修改 Billing 国家");
    for (const leak of LEAKS) expect(html).not.toContain(leak);
  });

  it("气泡里的卡片只读：没有 ✕ 移除", () => {
    expect(render([WITH_WORDS])).not.toContain("移除页面元素");
  });

  it("没有块的消息：画法与以前一样（原文摆在 li 里，没有任何卡片）", () => {
    const html = render([PLAIN, "另一条\n带换行"]);
    expect(html).toContain(PLAIN);
    expect(html).toContain("另一条\n带换行");
    expect(html).not.toContain("查看引用的页面元素");
  });
});

describe("未送达卡：复制 / 放回输入框", () => {
  it("复制只给用户的话；只发了卡片退回标签；没有块的原样；多条空行隔开", () => {
    expect(joinDroppedTextsForCopy([WITH_WORDS, PLAIN, CARD_ONLY])).toBe(
      "把这个按钮改成红色\n\n普通的一条\n\n［页面元素：修改 Billing 国家］",
    );
    for (const leak of ["摘自网页", "选择器", "<button", "detail.tsx", "网页内容到此结束"]) {
      expect(joinDroppedTextsForCopy([WITH_WORDS, CARD_ONLY])).not.toContain(leak);
    }
    expect(joinDroppedTextsForCopy([PLAIN])).toBe(PLAIN);
    expect(joinDroppedTextsForCopy([])).toBe("");
  });

  it("放回输入框用原文：块一个字节没动（composer 的 restore 再把它认回卡片）", () => {
    expect(joinDroppedTexts([WITH_WORDS, PLAIN])).toBe(`${WITH_WORDS}\n\n${PLAIN}`);
  });

  it("接线：复制按钮用 copyText、放回输入框仍传 joined（原文）", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/components/tasks/event-stream/dropped-queue-card.tsx"),
      "utf-8",
    );
    expect(src).toContain("const copyText = joinDroppedTextsForCopy(texts);");
    expect(src).toContain("text={copyText}");
    expect(src).toContain("onRestoreDraft(joined)");
  });
});
