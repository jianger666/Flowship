/**
 * ComposerApi：草稿住在输入条（ConversationDock）内部，事件流行内动作 / 发送通道要往里塞东西时走的命令式入口。
 *
 * 纯工厂 + 受控的假 host（getter 每次调用才读，不读到发送那一刻的陈旧值）。
 * 这些动作 chat / task 原本各写一遍（chat 的 handleQuote / handleRestoreDraft 在 EventStream 里、
 * task 干脆没有），现在是同一份——这里钉它们对草稿的行为。
 */
import { describe, expect, it, vi } from "vitest";

import { composePickedText } from "@/components/browser/pick-compose";
import type { PickedElement } from "@/lib/browser-bridge-types";
import { createComposerApi, type ComposerApiHost } from "@/lib/composer-api";
import type { PendingUploadImage } from "@/lib/optimistic-submit";
import { MAX_PICKS, addPickBlock, joinPickBlocks } from "@/lib/pick-blocks";
import type { ImagePayload } from "@/lib/task-store";

const pending = (data: string): PendingUploadImage => ({
  id: `p_${data}`,
  file: new File([], `${data}.png`, { type: "image/png" }),
  dataUrl: `data:image/png;base64,${data}`,
  data,
  mimeType: "image/png",
});
const payloadOf = (data: string): ImagePayload => ({
  data,
  mimeType: "image/png",
  filename: `${data}.png`,
});

interface FakeHost extends ComposerApiHost {
  value: string;
  images: PendingUploadImage[];
  picks: string[];
  focusCount: number;
  resetCount: number;
}

const makeHost = (
  init: { value?: string; images?: PendingUploadImage[]; maxImages?: number; picks?: string[] } = {},
): FakeHost => {
  const host: FakeHost = {
    value: init.value ?? "",
    images: init.images ?? [],
    picks: init.picks ?? [],
    focusCount: 0,
    resetCount: 0,
    maxImages: init.maxImages ?? 6,
    setValue: (updater) => {
      host.value = updater(host.value);
    },
    focus: () => {
      host.focusCount++;
    },
    reset: () => {
      host.resetCount++;
      host.value = "";
      host.images = [];
      host.picks = [];
    },
    getValue: () => host.value,
    getImages: () => host.images,
    replaceImages: (imgs) => {
      host.images = imgs;
    },
    getPicks: () => host.picks,
    replacePicks: (blocks) => {
      host.picks = blocks;
    },
    // 与 usePickAttach.addPick 同一套规则（去重 / 封顶）
    addPick: (block) => {
      const { list, result } = addPickBlock(host.picks, block);
      host.picks = list;
      return result;
    },
  };
  return host;
};

const pickedEl = (over: Partial<PickedElement> = {}): PickedElement => ({
  url: "https://example.com/orders/1",
  title: "订单详情",
  selector: "main > button.primary",
  role: "button",
  name: "修改 Billing 国家",
  outerHTML: "<button>修改</button>",
  text: "修改",
  rect: { x: 0, y: 0, width: 10, height: 10 },
  reactSource: null,
  ...over,
});
const blockOf = (name: string): string => composePickedText(pickedEl({ name }));

describe("createComposerApi", () => {
  it("quote：把选中片段写成 blockquote 前置进草稿、聚焦（不覆盖用户正在写的）", () => {
    const host = makeHost({ value: "我的想法" });
    const api = createComposerApi(() => host);
    api.quote("第一行\n第二行");
    expect(host.value).toBe("> 第一行\n> 第二行\n\n我的想法");
    expect(host.focusCount).toBe(1);
  });

  it("restore：放回输入框前置到现有草稿前，空草稿不留多余空行", () => {
    const host = makeHost({ value: "" });
    const api = createComposerApi(() => host);
    api.restore("没送达的话");
    expect(host.value.startsWith("没送达的话")).toBe(true);
    expect(host.value).not.toMatch(/^\s/);

    const host2 = makeHost({ value: "已经在写" });
    createComposerApi(() => host2).restore("没送达的话");
    expect(host2.value).toContain("没送达的话");
    expect(host2.value).toContain("已经在写");
    expect(host2.value.indexOf("没送达的话")).toBeLessThan(host2.value.indexOf("已经在写"));
    expect(host2.focusCount).toBe(1);
  });

  it("append：接在草稿后面（代码改动面板「引用到对话」）、聚焦", () => {
    const host = makeHost({ value: "先说一句" });
    createComposerApi(() => host).append("```diff\n+x\n```");
    expect(host.value.startsWith("先说一句")).toBe(true);
    expect(host.value).toContain("```diff");
    expect(host.focusCount).toBe(1);
  });

  it("restoreEdit：文本前置；图与已有的合并（恢复项在前、按内容去重、不静默截断超限项）", () => {
    const host = makeHost({ value: "补一句", images: [pending("AAA")], maxImages: 3 });
    // AAA 与已有重复 → 去重；即使超过 maxImages 也全部保留，交由下次发送前校验提示用户删减
    const restored = [payloadOf("AAA"), payloadOf("BBB"), payloadOf("CCC"), payloadOf("DDD")];
    createComposerApi(() => host).restoreEdit("编辑过的原文", restored);
    expect(host.value.startsWith("编辑过的原文")).toBe(true);
    expect(host.value).toContain("补一句");
    expect(host.images.map((i) => i.data)).toEqual(["AAA", "BBB", "CCC", "DDD"]);
    expect(host.focusCount).toBe(1);
  });

  it("restoreEdit 没有图时不碰附件", () => {
    const existing = pending("AAA");
    const host = makeHost({ images: [existing] });
    const spy = vi.spyOn(host, "replaceImages");
    createComposerApi(() => host).restoreEdit("文字", []);
    expect(spy).not.toHaveBeenCalled();
    expect(host.images).toEqual([existing]);
  });

  it("clearIfDraftEquals：草稿还是这段原文才清；用户已经敲了新东西就保留", () => {
    const same = makeHost({ value: "发出去的那句" });
    createComposerApi(() => same).clearIfDraftEquals("发出去的那句");
    expect(same.resetCount).toBe(1);
    expect(same.value).toBe("");

    const changed = makeHost({ value: "发出去的那句，又补了几个字" });
    createComposerApi(() => changed).clearIfDraftEquals("发出去的那句");
    expect(changed.resetCount).toBe(0);
    expect(changed.value).toBe("发出去的那句，又补了几个字");
  });

  describe("页面元素卡片（内置浏览器点选的结果）", () => {
    it("addPick：加成功 → 进卡片、不碰草稿正文、聚焦；重复 / 已满 → 不改卡片、不聚焦", () => {
      const host = makeHost({ value: "正在写的话" });
      const api = createComposerApi(() => host);
      const a = blockOf("A");
      expect(api.addPick(a)).toBe("added");
      expect(host.picks).toEqual([a]);
      expect(host.value).toBe("正在写的话");
      expect(host.focusCount).toBe(1);

      expect(api.addPick(a)).toBe("duplicate");
      expect(host.picks).toEqual([a]);
      expect(host.focusCount).toBe(1);

      const full = makeHost({ picks: Array.from({ length: MAX_PICKS }, (_, i) => blockOf(`n${i}`)) });
      const before = [...full.picks];
      expect(createComposerApi(() => full).addPick(blockOf("溢出"))).toBe("full");
      expect(full.picks).toEqual(before);
      expect(full.focusCount).toBe(0);
    });

    it("restore：文本里的页面元素块认回成卡片（不摊进草稿），剩下的正文前置到草稿前", () => {
      const host = makeHost({ value: "已经在写" });
      const a = blockOf("A");
      createComposerApi(() => host).restore(joinPickBlocks([a], "没送达的话"));
      expect(host.picks).toEqual([a]);
      expect(host.value).toBe("没送达的话\n\n已经在写");
      expect(host.value).not.toContain("引用页面元素");
      expect(host.focusCount).toBe(1);
    });

    it("restore：整条只有卡片没有正文 → 草稿一个字不动（不在草稿前白插空行）", () => {
      const a = blockOf("A");
      const withDraft = makeHost({ value: "已经在写" });
      createComposerApi(() => withDraft).restore(joinPickBlocks([a], ""));
      expect(withDraft.picks).toEqual([a]);
      expect(withDraft.value).toBe("已经在写");

      const empty = makeHost({ value: "" });
      createComposerApi(() => empty).restore(joinPickBlocks([a], ""));
      expect(empty.picks).toEqual([a]);
      expect(empty.value).toBe("");
    });

    it("restore：与已有卡片合并——恢复项在前、按原文去重且不静默截断原有卡片", () => {
      const a = blockOf("A");
      const b = blockOf("B");
      const exist = Array.from({ length: MAX_PICKS - 1 }, (_, i) => blockOf(`e${i}`));
      const host = makeHost({ picks: [a, ...exist] });
      createComposerApi(() => host).restore(joinPickBlocks([b, a], "话"));
      // [b, a] 在前；a 去重；即使合并后超过 MAX_PICKS 也不静默丢弃已有卡片
      expect(host.picks).toEqual([b, a, ...exist]);
      expect(host.picks).toHaveLength(MAX_PICKS + 1);
    });

    it("restore：没有块 / 块被截断（没有收尾行）→ 与旧行为一致：原文进草稿、不产生卡片", () => {
      const host = makeHost({ value: "" });
      const truncated = blockOf("A").split("\n").slice(0, 3).join("\n");
      createComposerApi(() => host).restore(truncated);
      expect(host.picks).toEqual([]);
      expect(host.value).toBe(truncated);
    });

    it("restoreEdit：块认回成卡片，正文前置，图照旧合并", () => {
      const host = makeHost({ value: "补一句", images: [pending("AAA")], maxImages: 3 });
      const a = blockOf("A");
      createComposerApi(() => host).restoreEdit(joinPickBlocks([a], "编辑过的原文"), [payloadOf("BBB")]);
      expect(host.picks).toEqual([a]);
      expect(host.value).toBe("编辑过的原文\n\n补一句");
      expect(host.images.map((i) => i.data)).toEqual(["BBB", "AAA"]);
      expect(host.focusCount).toBe(1);
    });

    it("restoreEdit：只有卡片也不动草稿，图仍然放回", () => {
      const host = makeHost({ value: "补一句" });
      const a = blockOf("A");
      createComposerApi(() => host).restoreEdit(joinPickBlocks([a], ""), [payloadOf("BBB")]);
      expect(host.picks).toEqual([a]);
      expect(host.value).toBe("补一句");
      expect(host.images.map((i) => i.data)).toEqual(["BBB"]);
    });
  });

  it("host 是 getter：每次调用读「此刻」的输入态，不读创建时的快照", () => {
    let current = makeHost({ value: "A" });
    const api = createComposerApi(() => current);
    api.quote("x");
    const first = current;
    current = makeHost({ value: "B" });
    api.quote("y");
    expect(first.value).toBe("> x\n\nA");
    expect(current.value).toBe("> y\n\nB");
  });
});
