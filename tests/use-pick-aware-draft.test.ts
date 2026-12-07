/**
 * 编辑已发出的消息：页面元素块拆成卡片、textarea 只放用户的话（hooks/use-pick-aware-draft）。
 *
 * 背景（2026-12-04 用户反馈：「发出去我期望也是无感的，不要展示在气泡框里面一大堆」）：
 * 点「编辑」时原先把整段原文（十几行「摘自网页」样板 + 用户那句话）塞进 textarea。
 * 现在父组件仍持有**原文**，hook 把它拆成 blocks / words：卡片可移除，保存时 `joinPickBlocks` 拼回——线上字节不变。
 *
 * hook 用槽位桩真跑（tests/helpers/react-hook-stub，node 环境没有 DOM）。
 */
import { describe, expect, it, vi } from "vitest";

import { composePickedText } from "@/components/browser/pick-compose";
import { usePickAwareDraft } from "@/hooks/use-pick-aware-draft";
import type { PickedElement } from "@/lib/browser-bridge-types";
import { joinPickBlocks } from "@/lib/pick-blocks";

import { createHookHarness } from "./helpers/react-hook-stub";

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
  } satisfies PickedElement);

const B1 = block("修改 Billing 国家");
const B2 = block("取消");
const B3 = block("提交");

/** 模拟父组件：持有一份 wire（原文），hook 往里写；外部改 wire 用 setExternal */
const mount = (initial: string) => {
  const h = createHookHarness();
  let wire = initial;
  const setWire = vi.fn((next: string) => {
    wire = next;
  });
  return {
    setWire,
    getWire: () => wire,
    setExternal: (next: string) => {
      wire = next;
    },
    view: () => h.render(() => usePickAwareDraft(wire, setWire)),
  };
};

describe("没有页面元素（绝大多数消息）：纯透传", () => {
  it("文字 === 原文；打字写出去的就是输入本身，首尾空白原样保留（不 trim，光标不跳）", () => {
    const m = mount("帮我看下这个 MR");
    const v1 = m.view();
    expect(v1.words).toBe("帮我看下这个 MR");
    expect(v1.blocks).toEqual([]);
    expect(v1.finalText).toBe("帮我看下这个 MR");

    v1.onWordsChange("帮我看下这个 MR  \n");
    expect(m.setWire).toHaveBeenLastCalledWith("帮我看下这个 MR  \n");

    const v2 = m.view();
    // 刚敲的空白 / 换行还在输入框里（不是被拆分时 trim 掉）
    expect(v2.words).toBe("帮我看下这个 MR  \n");
    // 发出去的才 trim
    expect(v2.finalText).toBe("帮我看下这个 MR");
  });

  it("清空文字：没有可发的内容", () => {
    const m = mount("hello");
    m.view().onWordsChange("   ");
    const v = m.view();
    expect(v.hasContent).toBe(false);
    expect(v.finalText).toBe("");
  });
});

describe("带页面元素：块在 blocks、textarea 里只有用户的话", () => {
  it("拆开：words 是用户那句话、blocks 是原文（逐字节）；什么都没改时 finalText === 原文", () => {
    const wire = joinPickBlocks([B1, B2], "这里为什么不对");
    const v = mount(wire).view();
    expect(v.words).toBe("这里为什么不对");
    expect(v.blocks).toEqual([B1, B2]);
    expect(v.finalText).toBe(wire);
    expect(v.hasContent).toBe(true);
    // textarea 的值里没有任何样板
    expect(v.words).not.toContain("摘自网页");
  });

  it("打字：写回去的是 join(blocks, 文字)，保持「块在前、文字在后」；输入框里的空白不被吃", () => {
    const m = mount(joinPickBlocks([B1], "这里为什么不对"));
    m.view().onWordsChange("这里为什么不对 ");
    expect(m.setWire).toHaveBeenLastCalledWith(joinPickBlocks([B1], "这里为什么不对 "));
    const v = m.view();
    expect(v.words).toBe("这里为什么不对 ");
    expect(v.blocks).toEqual([B1]);
    // 最终发出去：文字 trim，块原样
    expect(v.finalText).toBe(joinPickBlocks([B1], "这里为什么不对"));
  });

  it("移除一张卡片：只少那一张，文字不动；原文里不再有它", () => {
    const m = mount(joinPickBlocks([B1, B2], "对比一下"));
    m.view().removeBlock(B1);
    const v = m.view();
    expect(v.blocks).toEqual([B2]);
    expect(v.words).toBe("对比一下");
    expect(m.getWire()).toBe(joinPickBlocks([B2], "对比一下"));
    expect(v.finalText).not.toContain("修改 Billing 国家");
    // 移除一张不存在的：什么都不写
    const calls = m.setWire.mock.calls.length;
    v.removeBlock(B1);
    expect(m.setWire.mock.calls.length).toBe(calls);
  });

  it("旧数据里同一份原文出现两次（画了两张卡）：✕ 一次只少一张，不是两张一起没", () => {
    const m = mount(`${B1}\n\n${B1}\n\n话`);
    expect(m.view().blocks).toEqual([B1, B1]);
    m.view().removeBlock(B1);
    expect(m.view().blocks).toEqual([B1]);
    expect(m.getWire()).toBe(joinPickBlocks([B1], "话"));
    m.view().removeBlock(B1);
    expect(m.view().blocks).toEqual([]);
  });

  it("删卡片后把焦点还给 textarea（点 ✕ 的按钮随卡片一起卸载，焦点会掉到 body；评审 r53 P3-4）", () => {
    const m = mount(joinPickBlocks([B1, B2], "话"));
    const v = m.view();
    const focus = vi.fn();
    v.textareaRef.current = { focus } as unknown as HTMLTextAreaElement;
    v.removeBlock(B1);
    expect(focus).toHaveBeenCalledTimes(1);
    // 移除一张不存在的：什么都不做，也不抢焦点
    m.view().removeBlock(B1);
    expect(focus).toHaveBeenCalledTimes(1);
    // 没挂 ref 也不抛
    const bare = mount(joinPickBlocks([B1], "话"));
    expect(() => bare.view().removeBlock(B1)).not.toThrow();
  });

  it("只发卡片、没写字也合法；卡片全删又没字才算没内容", () => {
    const m = mount(B1);
    const v1 = m.view();
    expect(v1.words).toBe("");
    expect(v1.blocks).toEqual([B1]);
    expect(v1.hasContent).toBe(true);
    expect(v1.finalText).toBe(B1);

    v1.removeBlock(B1);
    const v2 = m.view();
    expect(v2.blocks).toEqual([]);
    expect(v2.hasContent).toBe(false);
    expect(v2.finalText).toBe("");
  });

  it("文字清空但还挂着卡片：有内容，发出去只有块（不多出尾部空行）", () => {
    const m = mount(joinPickBlocks([B1], "这里为什么不对"));
    m.view().onWordsChange("");
    const v = m.view();
    expect(v.hasContent).toBe(true);
    expect(v.finalText).toBe(B1);
    expect(m.getWire()).toBe(B1);
  });

  it("重挂（虚拟列表卸载再挂回）：从持久化的原文重新拆，回到同样的卡片 + 文字", () => {
    const m = mount(joinPickBlocks([B1, B2], "接着说"));
    m.view().removeBlock(B2);
    m.view().onWordsChange("接着说两句");
    // 新实例 = 重挂：初值就是上面写回去的那份原文
    const remounted = mount(m.getWire()).view();
    expect(remounted.blocks).toEqual([B1]);
    expect(remounted.words).toBe("接着说两句");
  });

  it("老消息里块在正文中间（旧版把块摊在输入框里发的）：块仍认成卡片，文字是剩下的话；没动过就原样返回原文，动过才把块排到文字前面", () => {
    const wire = `看下这个\n\n${B1}\n\n为什么不对`;
    const m = mount(wire);
    const v = m.view();
    expect(v.blocks).toEqual([B1]);
    expect(v.words).toBe("看下这个\n\n为什么不对");
    // 没动过：逐字节等于原文——调用方「没改就退出」（next === text）才成立，点开编辑再点保存不会被当成改了（评审 r53 P3-1）
    expect(v.finalText).toBe(wire);
    // 动了字 → 规整成「块在前」
    v.onWordsChange("看下这个\n\n为什么不对啊");
    expect(m.view().finalText).toBe(`${B1}\n\n看下这个\n\n为什么不对啊`);
  });

  it("旧格式（块后只隔一个换行 / 多余空行 / 块在末尾）没动过：原文逐字节返回；删掉卡片也算动过", () => {
    for (const wire of [`${B1}\n话`, `${B1}\n\n\n话`, `话\n\n${B1}`, `${B1}\n\n话  `]) {
      const m = mount(wire);
      expect(m.view().finalText, JSON.stringify(wire.slice(-8))).toBe(wire);
    }
    const m = mount(`话\n\n${B1}`);
    m.view().removeBlock(B1);
    expect(m.view().finalText).toBe("话");
  });

  it("新格式（块在前、空一行）：动没动 finalText 都与原文逐字节相同", () => {
    const wire = joinPickBlocks([B1, B2], "对比一下");
    const m = mount(wire);
    expect(m.view().finalText).toBe(wire);
    m.view().onWordsChange("对比一下");
    expect(m.view().finalText).toBe(wire);
  });

  it("外部重新给原文（取消回滚）后重新算「没动过」", () => {
    const wire = `话\n\n${B1}`;
    const m = mount(wire);
    m.view().onWordsChange("话改了");
    expect(m.view().finalText).not.toBe(wire);
    m.setExternal(`话\n${B1}`); // 回滚成（另一份）原文
    expect(m.view().finalText).toBe(`话\n${B1}`);
  });
});

describe("外部改了原文（取消回滚 / 换编辑目标 / 异步取到完整正文）：同一次渲染就跟上，不闪旧值", () => {
  it("换成另一条消息：blocks / words 同一帧都换，不残留上一条的", () => {
    const m = mount(joinPickBlocks([B1], "第一条"));
    m.view().onWordsChange("第一条改了");
    m.setExternal(joinPickBlocks([B3], "第二条"));
    const v = m.view();
    expect(v.blocks).toEqual([B3]);
    expect(v.words).toBe("第二条");
  });

  it("回滚成原文（取消编辑）：改了一半的文字与删掉的卡片都回来", () => {
    const original = joinPickBlocks([B1, B2], "原话");
    const m = mount(original);
    m.view().removeBlock(B1);
    m.view().onWordsChange("改了一半");
    expect(m.view().blocks).toEqual([B2]);
    m.setExternal(original);
    const v = m.view();
    expect(v.blocks).toEqual([B1, B2]);
    expect(v.words).toBe("原话");
  });

  it("自己写出去的 wire 不算外部改动：连续打字不会被重拆吃掉空白", () => {
    const m = mount(joinPickBlocks([B1], "a"));
    for (const s of ["a ", "a b", "a b\n", "a b\n\n"]) {
      m.view().onWordsChange(s);
      expect(m.view().words).toBe(s);
    }
  });
});

describe("用户自己把块原文粘进文字里", () => {
  it("当文字对待：不会被当成卡片再认一遍（否则发出去两份）", () => {
    const m = mount(joinPickBlocks([B1], "先说"));
    // 从别处（另一条聊天记录 / 文档里存着的块原文）复制过来粘进输入框；卡片弹层现在不带首末行，复制不出完整的块
    m.view().onWordsChange(`先说\n${B2}\n后说`);
    const v = m.view();
    expect(v.blocks).toEqual([B1]);
    expect(v.words).toBe(`先说\n${B2}\n后说`);
    // 发出去的就是卡片 + 输入框里的全部（粘进去的那份只在文字里出现一次）
    expect(v.finalText).toBe(joinPickBlocks([B1], `先说\n${B2}\n后说`));
    expect(v.finalText.split(B2).length - 1).toBe(1);
  });
});
