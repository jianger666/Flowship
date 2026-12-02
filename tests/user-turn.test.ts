/**
 * lib/server/user-turn：「用户这一轮的话」喂给 agent 的文本拼装（chat / task 两条注入链共用）。
 *
 * 钉两件事：
 *  1. 与 chat 注入链原来内联的拼法逐字等价（抽出来不改变 chat 的行为）；
 *  2. 此前 task 与 chat 漂开的那一处：纯附件 + 有上下文时，两边都是「占位句 → 上下文」，
 *     而不是 task 原来的「\n\n上下文」（agent 只看到一个孤零零的引用块）。
 */
import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_ONLY_AGENT_TEXT,
  attachmentOnlyFallback,
  composeUserTurnText,
} from "@/lib/server/user-turn";

/** chat-inject 抽出前的内联拼法（逐字照抄，当等价性的参照物） */
const legacyChatCompose = (p: {
  hint: string;
  directive: string;
  text: string;
  agentContext?: string;
  browserNote?: string | null;
  hasAttachments: boolean;
}): string => {
  const fallbackText =
    p.text.length === 0 && p.hasAttachments ? "(用户附了图片 / 文件)" : "";
  const contextParts = [p.agentContext, p.browserNote].filter(
    (x): x is string => typeof x === "string" && x.length > 0,
  );
  const agentContextTail =
    contextParts.length > 0
      ? `${p.text.length > 0 ? "\n\n" : fallbackText ? `${fallbackText}\n\n` : ""}${contextParts.join("\n\n")}`
      : "";
  return p.hint + p.directive + p.text + agentContextTail;
};

describe("attachmentOnlyFallback", () => {
  it("没有正文且带附件 → 占位句；其余都是空串", () => {
    expect(attachmentOnlyFallback("", true)).toBe(ATTACHMENT_ONLY_AGENT_TEXT);
    expect(attachmentOnlyFallback("", false)).toBe("");
    expect(attachmentOnlyFallback("看图", true)).toBe("");
    expect(attachmentOnlyFallback("看图", false)).toBe("");
  });

  it("占位句措辞固定（chat 的 agent 文本、task 的 agent 文本同一句；事件气泡不放它）", () => {
    expect(ATTACHMENT_ONLY_AGENT_TEXT).toBe("(用户附了图片 / 文件)");
  });
});

describe("composeUserTurnText", () => {
  it("前缀 + skill 指引 + 原文，按这个顺序", () => {
    expect(
      composeUserTurnText({
        prefix: "[跳过提示]\n",
        skillDirective: "[用 skill A]\n",
        text: "改下标题",
        contexts: [],
        hasAttachments: false,
      }),
    ).toBe("[跳过提示]\n[用 skill A]\n改下标题");
  });

  it("有原文：上下文用空行隔开，多段上下文依次接上；空串 / null / undefined 被丢掉", () => {
    expect(
      composeUserTurnText({
        skillDirective: "",
        text: "总结一下",
        contexts: ["> 引用块", null, "", undefined, "[浏览器摘要]"],
        hasAttachments: false,
      }),
    ).toBe("总结一下\n\n> 引用块\n\n[浏览器摘要]");
  });

  it("纯附件（没有原文）+ 有上下文：先垫占位句再接上下文（task 与 chat 同一口径）", () => {
    expect(
      composeUserTurnText({
        skillDirective: "",
        text: "",
        contexts: ["> 引用块"],
        hasAttachments: true,
      }),
    ).toBe(`${ATTACHMENT_ONLY_AGENT_TEXT}\n\n> 引用块`);
  });

  it("没有原文也没有附件、只有上下文：直接是上下文（不垫占位、不留前导空行）", () => {
    expect(
      composeUserTurnText({
        skillDirective: "",
        text: "",
        contexts: ["[浏览器摘要]"],
        hasAttachments: false,
      }),
    ).toBe("[浏览器摘要]");
  });

  it("没有上下文：就是 前缀 + 指引 + 原文；全空时返回空串（占位句由调用方按需兜底，前缀 / 指引非空时它们本身就是内容）", () => {
    expect(
      composeUserTurnText({
        prefix: "",
        skillDirective: "",
        text: "",
        contexts: [],
        hasAttachments: true,
      }),
    ).toBe("");
    expect(
      composeUserTurnText({
        prefix: "[前缀]\n",
        skillDirective: "",
        text: "",
        contexts: [],
        hasAttachments: true,
      }),
    ).toBe("[前缀]\n");
  });

  it("与 chat 注入链原来的内联拼法逐字等价（遍历 原文 / 附件 / 前缀 / 指引 / 上下文 的全部组合）", () => {
    for (const text of ["", "改一下"]) {
      for (const hasAttachments of [false, true]) {
        for (const hint of ["", "[跳过提示]\n"]) {
          for (const directive of ["", "[skill]\n"]) {
            for (const agentContext of [undefined, "", "> 引用"]) {
              for (const browserNote of [null, "[浏览器摘要]"]) {
                const legacy = legacyChatCompose({
                  hint,
                  directive,
                  text,
                  agentContext,
                  browserNote,
                  hasAttachments,
                });
                const now = composeUserTurnText({
                  prefix: hint,
                  skillDirective: directive,
                  text,
                  contexts: [agentContext, browserNote],
                  hasAttachments,
                });
                expect(now, JSON.stringify({ text, hasAttachments, hint, directive, agentContext, browserNote })).toBe(
                  legacy,
                );
              }
            }
          }
        }
      }
    }
  });
});
