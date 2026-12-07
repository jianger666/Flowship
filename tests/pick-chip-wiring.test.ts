/**
 * 「页面元素」卡片的接线契约（2026-12-04 用户反馈：点选后一大段样板被晒进了输入框）。
 *
 * 钉死的是「怎么接」，纯逻辑另有测试：
 *   - 拆 / 合 / 摘要：tests/pick-blocks.test.ts；状态与持久化：tests/use-pick-attach.test.ts；
 *   - 失败恢复 / restore：tests/composer-api.test.ts、tests/composer-submit-state.test.ts；
 *   - 展示：tests/chat-stream-display.test.ts、tests/stream-outline.test.ts。
 *
 * 这里管：
 *   1. 点选投递（browser-panel）不再把样板写进输入框正文——只走卡片通道，重复 / 已满 / 没有输入框各有各的出口；
 *   2. 输入框把卡片画在正文之外（RichInput），卡片带 ✕；消息气泡里的卡片只读；
 *   3. 重发 / 编辑 / 排队编辑仍用**原文**（线上字节不变），只有展示换成卡片 / 摘要；
 *   4. 发出去之后「无感」（2026-12-04 用户：「发出去我期望也是无感的，不要展示在气泡框里面一大堆」）：
 *      原地编辑框 / 排队消息编辑框都把块拆成卡片、textarea 只放用户的话；等待中的占位气泡与真气泡同一套卡片；↑ 历史不带块；
 *   5. 用户对样板没有感知（2026-12-04）：服务端写给人看的文字（排队条预览 / 失败提示 / 飞书回显）、全局搜索摘要、卡片弹层
 *      都不露出那段写给 AI 的信封（未送达卡另见 tests/dropped-queue-card-pick.test.ts）；
 *   6. 删任务时一并清掉卡片的存储位；
 *   7. PickChip / PickChipList 本身：标签、两种形态（可移除 / 只读）。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PickChip, PickChipList } from "@/components/pick-chip";
import { composePickedText } from "@/components/browser/pick-compose";

const src = (rel: string): string => readFileSync(path.join(__dirname, "..", rel), "utf8");

/** 取 `from` 到 `to` 之间的源码片段（找不到直接报错，不静默返回空串） */
const between = (s: string, from: string, to: string): string => {
  const a = s.indexOf(from);
  const b = s.indexOf(to, a + from.length);
  expect(a, `找不到 ${from}`).toBeGreaterThan(-1);
  expect(b, `找不到 ${to}`).toBeGreaterThan(a);
  return s.slice(a, b);
};

/** 取 `<PickChipList … />` 这一整个标签：从 `anchor`（如 `blocks={pickBlocks}`）往前找开头、往后找 `/>` */
const chipListTag = (s: string, anchor: string): string => {
  const at = s.indexOf(anchor);
  expect(at, `找不到 ${anchor}`).toBeGreaterThan(-1);
  return s.slice(s.lastIndexOf("<PickChipList", at), s.indexOf("/>", at) + 2);
};

describe("点选投递：不再把样板写进输入框正文", () => {
  const panel = src("src/components/browser/browser-panel.tsx");
  const deliver = panel.slice(
    panel.indexOf("const deliverPickedElement"),
    panel.indexOf("const IconButton"),
  );

  it("走卡片通道 addPickToComposer；不再用 insertIntoComposer 往正文里塞", () => {
    expect(deliver).toContain("addPickToComposer(taskId, text)");
    expect(deliver).not.toContain("insertIntoComposer");
    expect(panel).not.toMatch(/insertIntoComposer\(/);
  });

  it("没有输入框 → 退回剪贴板（别丢）；已满 → 提示上限；重复 → 提示已引用且不再附第二张截图", () => {
    expect(deliver).toMatch(/added === null[\s\S]*navigator\.clipboard/);
    expect(deliver).toContain('added === "full"');
    expect(deliver).toContain("MAX_PICKS");
    const dupAt = deliver.indexOf('added === "duplicate"');
    const shotAt = deliver.indexOf("picked.screenshot");
    expect(dupAt).toBeGreaterThan(-1);
    expect(shotAt).toBeGreaterThan(dupAt); // 重复的分支先 return，到不了截图
    expect(deliver.slice(dupAt, shotAt)).toContain("return;");
  });

  it("成功提示只说「接着描述」，不再说「已插入到输入框」", () => {
    expect(deliver).toContain("已引用页面元素，接着描述你的想法即可");
    expect(deliver).not.toContain("已插入");
  });
});

describe("输入框 / 气泡 / 排队：卡片与摘要只换展示，不动发出去的字节", () => {
  it("RichInput：卡片画在上下文行（输入框正文之外），带 ✕ 移除；有卡片时上下文行就要画", () => {
    const s = src("src/components/rich-input.tsx");
    expect(s).toContain("<PickChip");
    expect(s).toContain("onRemove={onRemovePick ? () => onRemovePick(block) : undefined}");
    expect(s).toContain(
      "const hasContextRow = images.length > 0 || pathList.length > 0 || pickList.length > 0;",
    );
  });

  it("ConversationComposer：把卡片与移除函数接给 RichInput，并算进「有内容」（只发卡片也能点发送）", () => {
    const s = src("src/components/conversation-composer.tsx");
    expect(s).toContain("picks={picks}");
    expect(s).toContain("onRemovePick={onRemovePick}");
    const at = s.indexOf("const hasContent =");
    expect(at).toBeGreaterThan(-1);
    expect(s.slice(at, at + 260)).toContain("pickList.length > 0");
  });

  it("用户消息气泡：卡片只读（不给 onRemove）、排在正文上方；只发了卡片时不留空文字块", () => {
    const rows = src("src/components/tasks/event-stream/rows.tsx");
    const tag = chipListTag(rows, "blocks={pickBlocks}");
    expect(tag).toContain("<PickChipList");
    expect(tag).not.toContain("onRemove");
    expect(rows).toContain("(displayText || pickBlocks.length === 0)");
  });

  it("重发 / 编辑仍用原文 ev.text（线上字节不变）；气泡展示文本不回灌到这两处", () => {
    const rows = src("src/components/tasks/event-stream/rows.tsx");
    expect(rows).toContain("void runResend(ev.text, ev)");
    // 编辑草稿（useRowViewState 里持久化的那份）装的是原文；表单里怎么拆见下面「发出去之后无感」
    expect(rows).toContain("setEditDraft(ev.text)");
    expect(rows).not.toMatch(/runResend\(displayText/);
    expect(rows).not.toMatch(/setEditDraft\(displayText/);
  });

  it("排队横幅：列表行展示用摘要标签；点编辑装的仍是原文", () => {
    const q = src("src/components/tasks/queue-banner.tsx");
    expect(q).toContain("summarizePickBlocks(row.text)");
    expect(q).toContain("setEditDraft(row.text)");
  });
});

describe("发出去之后「无感」：编辑框 / 占位气泡 / ↑ 历史都不再晒样板", () => {
  it("气泡原地编辑框（UserEditForm）：块是可移除的卡片、textarea 只放用户的话；发送 = 块原文 + 文字", () => {
    const f = src("src/components/tasks/event-stream/user-edit-form.tsx");
    expect(f).toContain("usePickAwareDraft(draft, onDraftChange)");
    expect(f).toContain("blocks={pick.blocks}");
    expect(f).toContain("onRemove={submitting ? undefined : pick.removeBlock}");
    expect(f).toContain("value={pick.words}");
    expect(f).toContain("ref={pick.textareaRef}"); // 删卡片后焦点还给 textarea（评审 r53 P3-4）
    expect(f).toContain("onChange={(e) => pick.onWordsChange(e.target.value)}");
    expect(f).toContain("onSubmit(pick.finalText, attach.toUploadPayload() ?? [])");
    // 不能再把整段原文直接装进 textarea（那就是被反馈的「一大堆」）
    expect(f).not.toContain("value={draft}");
    expect(f).not.toContain("onDraftChange(e.target.value)");
    expect(f).not.toContain("draft.trim()");
  });

  it("排队消息的编辑（事件流里的占位气泡）：同一套拆卡片 + 保存拼回原文；没内容才禁用保存", () => {
    const rows = src("src/components/tasks/event-stream/rows.tsx");
    const pending = between(
      rows,
      "export const PendingLocalReplyRow",
      "PendingLocalReplyRow.displayName",
    );
    expect(pending).toContain("usePickAwareDraft(draft, setDraft)");
    expect(pending).toContain("const next = pick.finalText;");
    expect(pending).toContain("value={pick.words}");
    expect(pending).toContain("ref={pick.textareaRef}");
    expect(pending).toContain("onChange={(e) => pick.onWordsChange(e.target.value)}");
    expect(pending).toContain("disabled={saving || !pick.hasContent}");
    expect(pending).not.toContain("value={draft}");
    expect(pending).not.toContain("draft.trim()");
    // 编辑态的卡片可移除；保存中不给移除
    expect(chipListTag(pending, "blocks={pick.blocks}")).toContain(
      "onRemove={saving ? undefined : pick.removeBlock}",
    );
  });

  it("等待中的占位气泡（刚发出 / 排队中）：与落盘后的真气泡同一个 PickChipList（只读）+ 只剩用户的话，不再是 ［页面元素：…］ 文字标签", () => {
    const rows = src("src/components/tasks/event-stream/rows.tsx");
    const pending = between(
      rows,
      "export const PendingLocalReplyRow",
      "PendingLocalReplyRow.displayName",
    );
    expect(pending).toContain("const shown = useMemo(() => splitPickBlocks(text), [text]);");
    expect(pending).not.toContain("summarizePickBlocks");
    // inflight（正式气泡外观）与排队中（虚线框）的只读卡片都不给 onRemove
    const readonly = pending.split("blocks={shown.blocks}").slice(1);
    expect(readonly.length).toBe(2);
    for (const rest of readonly) {
      expect(rest.slice(0, rest.indexOf("/>"))).not.toContain("onRemove");
    }
    // 文字只画用户自己的话
    expect(pending).toContain("text={shown.text}");
  });

  it("排队横幅的行内编辑：同一套拆卡片；保存用 finalText（空文字 + 有卡片也能存）", () => {
    const q = src("src/components/tasks/queue-banner.tsx");
    expect(q).toContain("usePickAwareDraft(editDraft, setEditDraft)");
    expect(q).toContain("queueEditDraftToSave(pick.finalText, row.allowEmptyEdit === true)");
    expect(q).toContain("value={pick.words}");
    expect(q).toContain("ref={pick.textareaRef}");
    expect(q).toContain("onChange={(e) => pick.onWordsChange(e.target.value)}");
    expect(q).toContain("onRemove={savingEdit ? undefined : pick.removeBlock}");
    expect(q).not.toContain("value={editDraft}");
    expect(q).not.toContain("queueEditDraftToSave(editDraft");
  });

  it("↑ 历史：入列前先把块拆掉（只留用户的话）", () => {
    const h = src("src/lib/composer-history.ts");
    expect(h).toContain("splitPickBlocks(text).text.trim()");
  });

  it("两处编辑表单不在 hook 之外自己拆 / 拼：拆合只走 usePickAwareDraft（同一个口径）", () => {
    for (const rel of [
      "src/components/tasks/event-stream/user-edit-form.tsx",
      "src/components/tasks/queue-banner.tsx",
    ]) {
      const s = src(rel);
      expect(s, rel).not.toContain("joinPickBlocks(");
      expect(s, rel).not.toMatch(/splitPickBlocks\(/);
    }
  });
});

describe("用户对样板没有感知：服务端写给人看的文字、搜索摘要、卡片弹层都不露出它", () => {
  // 用户（2026-12-04）：「用户本身对你那个文案就没有感知，用户只是想标记一个网页的区域而已」——
  // 样板是写给 AI 的信封；凡是给人看的字（排队条的预览、搜索摘要、失败提示、飞书回显、卡片弹层）都先收成标签 / 去掉信封。
  it("task 排队条的预览：先收块成标签、再压成一行截 120 字（顺序反了块会被劈半、前端认不出）", () => {
    const s = src("src/lib/server/task-talk-queue.ts");
    // 先收块、再压空白、最后才截（截 120 按码点，评审 r55 小项）；行为用例见 tests/task-talk-queue.test.ts「预览」两条
    expect(s).toContain("const flat = summarizePickBlocks(text).replace(/\\s+/g, \" \").trim();");
    expect(s).toContain("clipByCodePoints(flat, 120)");
  });

  it("全局任务搜索：用户消息按收块后的文本匹配与取摘要；assistant 不动", () => {
    const s = src("src/lib/server/task-search.ts");
    expect(s).toContain('const shown = ev.kind === "user_reply" ? summarizePickBlocks(ev.text) : ev.text;');
    expect(s).toContain("includesIgnoreCase(shown, query)");
    expect(s).toContain("buildSnippet(shown, query)");
  });

  it("飞书回显先收成标签；重试按钮用的 lastUserMessage 仍是原文（chat 落盘失败的告警是行为测试：tests/ownership-r31-strict-e2e.test.ts）", () => {
    const out = src("src/lib/server/feishu-bridge/outbound.ts");
    expect(out).toContain("lines.push(summarizePickBlocks(text).trim())");
    expect(out).toContain("turn.lastUserMessage = text;");
  });

  it("卡片弹层只摆「选中了什么」（describePickBlockDetail），不再把整块原文（含首末行标注）当内容摆出来", () => {
    const chip = src("src/components/pick-chip.tsx");
    expect(chip).toContain("describePickBlockDetail(block)");
    expect(chip).toContain("{detail}");
    // 弹层里不再有 `{block}` 直接进 <pre>
    expect(chip).not.toMatch(/<pre[^>]*>\s*\{block\}/);
    // 也不再解释「内容来自网页、仅作数据」这类写给模型的话
    expect(chip).not.toContain("仅作数据");
  });
});

describe("清理", () => {
  it("删任务：卡片的存储位（reply / talk 两个 scope）一并清掉，不留僵尸 key", () => {
    const s = src("src/lib/task-terminal.ts");
    expect(s).toContain('saveDraftPicks("reply", taskId, [])');
    expect(s).toContain('saveDraftPicks("talk", taskId, [])');
  });
});

describe("PickChip", () => {
  const block = composePickedText({
    url: "https://example.com/orders/1",
    title: "订单详情",
    selector: "main > button.primary",
    role: "button",
    name: "修改 Billing 国家",
    outerHTML: "<button>修改</button>",
    text: "修改",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    reactSource: null,
  });

  it("卡片上只有短标签，不把选择器 / HTML 样板画出来（弹层没打开时 DOM 里也没有）", () => {
    const html = renderToStaticMarkup(createElement(PickChip, { block }));
    expect(html).toContain("修改 Billing 国家");
    for (const leak of ["摘自网页", "main &gt; button.primary", "&lt;button&gt;", "网页内容到此结束"]) {
      expect(html).not.toContain(leak);
    }
  });

  it("可移除形态带 ✕（有可访问名称），只读形态没有", () => {
    const removable = renderToStaticMarkup(createElement(PickChip, { block, onRemove: () => {} }));
    expect(removable).toContain("移除页面元素：修改 Billing 国家");
    const readonly = renderToStaticMarkup(createElement(PickChip, { block }));
    expect(readonly).not.toContain("移除页面元素");
    // 两种形态都能点开看原文
    expect(removable).toContain("查看引用的页面元素：修改 Billing 国家");
    expect(readonly).toContain("查看引用的页面元素：修改 Billing 国家");
  });

  it("读不出任何信息的块也不空白：回落「页面元素」", () => {
    const html = renderToStaticMarkup(createElement(PickChip, { block: "随便一段不是块的字" }));
    expect(html).toContain("页面元素");
  });
});

describe("PickChipList：气泡 / 占位气泡 / 编辑框共用的一排卡片", () => {
  const mk = (name: string): string =>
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
  const A = mk("修改 Billing 国家");
  const B = mk("取消");

  it("没有卡片：什么都不渲染（不留空 div / 空白）", () => {
    expect(renderToStaticMarkup(createElement(PickChipList, { blocks: [] }))).toBe("");
  });

  it("只读：每块一张卡片、没有 ✕（弹层关着，DOM 里没有块的内容；弹层内容见 tests/pick-blocks.test.ts 的 describePickBlockDetail）", () => {
    const html = renderToStaticMarkup(createElement(PickChipList, { blocks: [A, B] }));
    expect(html).toContain("修改 Billing 国家");
    expect(html).toContain("取消");
    expect(html).not.toContain("移除页面元素");
  });

  it("可移除：每张卡片都带 ✕；同一原文出现两次也各画一张", () => {
    const html = renderToStaticMarkup(
      createElement(PickChipList, { blocks: [A, A, B], onRemove: () => {} }),
    );
    expect(html.split("移除页面元素：修改 Billing 国家").length - 1).toBe(2);
    expect(html.split("移除页面元素：取消").length - 1).toBe(1);
  });

  it("key 带序号（同一原文出现两次时不撞）：服务端渲染不做重复 key 校验，只能钉源码——key 退回只用原文，这条会红", () => {
    expect(src("src/components/pick-chip.tsx")).toMatch(/key=\{`\$\{i\}:/);
  });

  it("外层类名与卡片类名分别生效（外层管间距、卡片垫实色底）", () => {
    const html = renderToStaticMarkup(
      createElement(PickChipList, { blocks: [A], className: "mb-2", chipClassName: "bg-background" }),
    );
    expect(html).toContain("mb-2");
    expect(html).toContain("bg-background");
  });
});
