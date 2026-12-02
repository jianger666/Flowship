/**
 * ComposerApi：草稿住在输入条（ConversationDock）内部，事件流行内动作 / 发送通道要往里塞东西时走的命令式入口。
 *
 * 纯工厂 + 受控的假 host（getter 每次调用才读，不读到发送那一刻的陈旧值）。
 * 这些动作 chat / task 原本各写一遍（chat 的 handleQuote / handleRestoreDraft 在 EventStream 里、
 * task 干脆没有），现在是同一份——这里钉它们对草稿的行为。
 */
import { describe, expect, it, vi } from "vitest";

import { createComposerApi, type ComposerApiHost } from "@/lib/composer-api";
import type { PendingUploadImage } from "@/lib/optimistic-submit";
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
  focusCount: number;
  resetCount: number;
}

const makeHost = (init: { value?: string; images?: PendingUploadImage[]; maxImages?: number } = {}): FakeHost => {
  const host: FakeHost = {
    value: init.value ?? "",
    images: init.images ?? [],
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
    },
    getValue: () => host.value,
    getImages: () => host.images,
    replaceImages: (imgs) => {
      host.images = imgs;
    },
  };
  return host;
};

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

  it("restoreEdit：文本前置；图与已有的合并（恢复项在前、按内容去重、守上限）", () => {
    const host = makeHost({ value: "补一句", images: [pending("AAA")], maxImages: 3 });
    // AAA 与已有重复 → 去重；DDD 超上限 → 从后面截断（恢复项优先保住）
    const restored = [payloadOf("AAA"), payloadOf("BBB"), payloadOf("CCC"), payloadOf("DDD")];
    createComposerApi(() => host).restoreEdit("编辑过的原文", restored);
    expect(host.value.startsWith("编辑过的原文")).toBe(true);
    expect(host.value).toContain("补一句");
    expect(host.images.map((i) => i.data)).toEqual(["AAA", "BBB", "CCC"]);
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
