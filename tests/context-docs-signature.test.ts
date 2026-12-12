/**
 * 上下文文档的「会话绑定签名」（contextDocsSignature）。
 *
 * 用途：chat-inject 的懒重启判定要认「文档改过没有」——文档只在**起会话**时渲染进 prompt，
 * 不比对的话热会话 / 保活挂着的轮次里新加或改的文档 AI 根本看不到（评审 P3-3）。
 */
import { describe, expect, it } from "vitest";

import { contextDocsSignature } from "@/lib/context-docs-signature";
import type { TaskContextDoc } from "@/lib/types";

const doc = (over: Partial<TaskContextDoc> = {}): TaskContextDoc => ({
  id: "d1",
  title: "背景",
  content: "正文",
  type: "text",
  createdAt: 1,
  ...over,
});

describe("contextDocsSignature", () => {
  it("没文档 / undefined → 同一个空签名（缺省与空数组等价）", () => {
    expect(contextDocsSignature(undefined)).toBe(contextDocsSignature([]));
    expect(contextDocsSignature(null)).toBe("[]");
  });

  it("内容 / 标题 / 类型 任一变了 → 签名变（懒重启据此触发）", () => {
    const base = contextDocsSignature([doc()]);
    expect(contextDocsSignature([doc({ content: "正文 v2" })])).not.toBe(base);
    expect(contextDocsSignature([doc({ title: "背景 v2" })])).not.toBe(base);
    expect(contextDocsSignature([doc({ type: "path" })])).not.toBe(base);
    // 加 / 删一条也算
    expect(contextDocsSignature([doc(), doc({ id: "d2" })])).not.toBe(base);
  });

  it("createdAt 变化不算（重新保存同一份内容不该触发重建会话）", () => {
    expect(contextDocsSignature([doc({ createdAt: 999 })])).toBe(
      contextDocsSignature([doc()]),
    );
  });

  it("顺序敏感（文档在 prompt 里的先后也是内容的一部分）", () => {
    const a = doc();
    const b = doc({ id: "d2", title: "另一条" });
    expect(contextDocsSignature([a, b])).not.toBe(contextDocsSignature([b, a]));
  });
});

describe("排除「所有者备注」：AI 自己写备注不该拆会话，也不能吞并发改的文档", () => {
  const note = (content = "群里别人 @ 你造数不用问我") =>
    doc({ id: "n1", title: "所有者备注", content, type: "text" });

  it("只有备注变化 → 签名不变（AI 每次说「记下了」都写它，不该触发重建会话）", () => {
    expect(contextDocsSignature([doc(), note("旧授权")])).toBe(
      contextDocsSignature([doc(), note("新授权")]),
    );
    // 加 / 删备注也不影响
    expect(contextDocsSignature([doc(), note()])).toBe(contextDocsSignature([doc()]));
  });

  it("同标题的「备注」按文本认：非文本类型的同名文档仍算内容", () => {
    const asPath = doc({ id: "p1", title: "所有者备注", type: "path", content: "/a/b" });
    expect(contextDocsSignature([asPath])).not.toBe(contextDocsSignature([]));
  });

  it("反例（评审 P3）：写备注时并发的第三方文档改动不能被吞掉——签名必须变", () => {
    const atSessionStart = [doc()];
    const concurrentlyAdded = [...atSessionStart, doc({ id: "d2", content: "刚加的" })];
    // 会话起于 atSessionStart，期间别人加了一份文档、AI 又写了一次备注
    const now = [...concurrentlyAdded, note("新授权")];
    expect(contextDocsSignature(now)).not.toBe(contextDocsSignature(atSessionStart));
  });

  it("signedContextDocs 只剔备注，其它照旧", async () => {
    const { signedContextDocs } = await import("@/lib/context-docs-signature");
    expect(signedContextDocs([doc(), note()]).map((d) => d.id)).toEqual(["d1"]);
    expect(signedContextDocs(undefined)).toEqual([]);
  });
});
