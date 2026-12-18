/**
 * Round 30 / Batch 31 审核修复回归测试
 *
 * 覆盖：
 * - P2-1: card-stream.ts 超限截断与 shrinkTo 在单次计算内补闭未闭合代码围栏并保护 UTF-16 高代理项
 * - P2-2: card-stream.ts 流式 finalize 在 patchCardSettings 或 putFinal 失败时仍落盘 flushCardSeqToDisk
 * - P2-3: outbound.ts formatToolRuntimePreview 对命令/URL/JSON 中的敏感字段脱敏
 * - P2-4: outbound.ts replaceLocalImagesInMarkdown 受总预算 deadline 与单轮最大张数上限约束
 * - P3-1: card-action.ts 空串 operator_id 回退、group_ask 异常归还登记、retryClaims 入 globalThis 与空 messageId 不互锁
 * - P3-2: outbound.ts sendFallbackChunk 限流重试前校验剩余预算，不足时直接放弃不空等
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetCardActionRegistrationForTest,
  handleCardActionEvent,
  normalizeCardActionEvent,
} from "@/lib/server/feishu-bridge/card-action";
import { __resetCardSeqForTest } from "@/lib/server/feishu-bridge/card-seq";
import {
  __setFinalBudgetForTest,
  __setFinalRetryDelaysForTest,
  createCardStream,
  truncateForCard,
} from "@/lib/server/feishu-bridge/card-stream";
import {
  __resetGroupReplyStateForTest,
  peekGroupReply,
} from "@/lib/server/feishu-bridge/group-shared";
import {
  __resetBotAppInfoCacheForTest,
  __resetLarkBinCacheForTest,
  __setLarkExecForTest,
} from "@/lib/server/feishu-bridge/lark-api";
import {
  __resetFeishuOutboundForTest,
  __setBridgeEnabledForTest,
  __setCreateCardStreamForTest,
  __setFallbackRetryDelayForTest,
  __setFinalizeBudgetForTest,
  __setGetBotAppInfoForTest,
  __setSendTextMessageForTest,
  formatToolRuntimePreview,
  handleFeishuOutboundEvent,
  MAX_LOCAL_IMAGES_PER_TURN,
  replaceLocalImagesInMarkdown,
} from "@/lib/server/feishu-bridge/outbound";
import * as askInject from "@/lib/server/feishu-bridge/ask-inject";
import {
  clearPendingAsk,
  registerPendingAsk,
} from "@/lib/server/chat-pending";
import { LarkApiError } from "@/lib/server/feishu-bridge/types";

const RETRY_CLAIMS_KEY = "__flowshipFeishuCardActionRetryClaimsV1__";
const TRUNCATE_HINT = "\n\n内容过长，完整回复在 app 内查看";

let tmpDataDir = "";
let prevDataDir: string | undefined;

const countFences = (text: string): number =>
  (text.match(/^```/gm) ?? []).length;

const countOccurrences = (text: string, needle: string): number =>
  text.split(needle).length - 1;

beforeEach(async () => {
  prevDataDir = process.env.FLOWSHIP_DATA_DIR;
  tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r30-b31-"));
  process.env.FLOWSHIP_DATA_DIR = tmpDataDir;
  __setLarkExecForTest(null);
  __resetLarkBinCacheForTest();
  __resetBotAppInfoCacheForTest();
  __resetCardSeqForTest();
  __setFinalRetryDelaysForTest(null);
  __setFinalBudgetForTest(null);
  __resetFeishuOutboundForTest();
  __setBridgeEnabledForTest(null);
  __setCreateCardStreamForTest(null);
  __setSendTextMessageForTest(null);
  __setGetBotAppInfoForTest(null);
  __setFinalizeBudgetForTest(null);
  __setFallbackRetryDelayForTest(null);
  __resetCardActionRegistrationForTest();
  __resetGroupReplyStateForTest();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __setLarkExecForTest(null);
  __resetLarkBinCacheForTest();
  __resetBotAppInfoCacheForTest();
  __resetCardSeqForTest();
  __setFinalRetryDelaysForTest(null);
  __setFinalBudgetForTest(null);
  __resetFeishuOutboundForTest();
  __setBridgeEnabledForTest(null);
  __setCreateCardStreamForTest(null);
  __setSendTextMessageForTest(null);
  __setGetBotAppInfoForTest(null);
  __setFinalizeBudgetForTest(null);
  __setFallbackRetryDelayForTest(null);
  __resetCardActionRegistrationForTest();
  __resetGroupReplyStateForTest();
  if (prevDataDir === undefined) {
    delete process.env.FLOWSHIP_DATA_DIR;
  } else {
    process.env.FLOWSHIP_DATA_DIR = prevDataDir;
  }
  if (tmpDataDir) {
    await fs.rm(tmpDataDir, { recursive: true, force: true });
    tmpDataDir = "";
  }
});

describe("P2-1: card-stream.ts 超限截断补闭围栏与高代理项保护", () => {
  it("CONTENT_SOFT_LIMIT 超限且未闭合围栏：长度 <= 95,000、围栏成对闭合、仅一次 TRUNCATE_HINT 且不劈开 emoji", () => {
    // 构造一个切点正好落在 emoji（2 UTF-16 code units）中间的未闭合代码块
    const prefix = "```ts\n";
    const fill = "a".repeat(94_900) + "🚀".repeat(100);
    const input = prefix + fill;
    expect(input.length).toBeGreaterThan(95_000);

    const out = truncateForCard(input, true);
    expect(out.length).toBeLessThanOrEqual(95_000);
    expect(countFences(out) % 2).toBe(0);
    expect(countOccurrences(out, TRUNCATE_HINT)).toBe(1);
    expect(out.endsWith(TRUNCATE_HINT)).toBe(true);

    // 确认无孤立 UTF-16 高代理项
    const beforeHint = out.slice(0, out.length - TRUNCATE_HINT.length);
    for (let i = 0; i < beforeHint.length; i += 1) {
      const code = beforeHint.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = beforeHint.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
    }
  });

  it("流式 finalize 遇 too_long 触发 SHRINK_ANSWER_BUDGETS 收紧时，发出的终稿围栏闭合、长度不超 10,000 且仅一次提示", async () => {
    __setFinalRetryDelaysForTest([0, 0, 0]);
    const putCards: Array<Record<string, unknown>> = [];
    let putAttempts = 0;

    __setLarkExecForTest(async (_bin, args) => {
      const joined = args.join(" ");
      if (joined.includes("POST /open-apis/cardkit/v1/cards")) {
        return {
          stdout: JSON.stringify({ ok: true, data: { card_id: "card_shrink_1" } }),
          stderr: "",
        };
      }
      if (joined.includes("im +messages-send")) {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { chat_id: "oc_p2p", message_id: "om_card_1" },
          }),
          stderr: "",
        };
      }
      if (joined.includes("PUT /open-apis/cardkit/v1/cards/card_shrink_1")) {
        putAttempts += 1;
        const dataIdx = args.indexOf("--data");
        const payload = JSON.parse(args[dataIdx + 1]!) as {
          card?: { data?: string };
        };
        const cardJson = JSON.parse(payload.card?.data ?? "{}") as Record<
          string,
          unknown
        >;
        putCards.push(cardJson);
        if (putAttempts === 1) {
          return {
            stdout: JSON.stringify({
              ok: false,
              error: { code: 200860, message: "Card content exceeds limit" },
            }),
            stderr: "",
          };
        }
        return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    const stream = createCardStream("task-shrink-fence", {
      title: "收紧测试",
      openId: "ou_owner",
      streaming: true,
    });
    await stream.start();
    stream.pushAnswer("```ts\n" + "x".repeat(25_000));
    await stream.finalize({ ok: true });

    expect(putAttempts).toBeGreaterThanOrEqual(2);
    const finalCard = putCards[putCards.length - 1] as {
      body?: { elements?: Array<{ element_id?: string; content?: string }> };
    };
    const answerEl = finalCard.body?.elements?.find(
      (e) => e.element_id === "md_answer",
    );
    const content = answerEl?.content ?? "";
    expect(content.length).toBeLessThanOrEqual(10_000);
    expect(countFences(content) % 2).toBe(0);
    expect(countOccurrences(content, TRUNCATE_HINT)).toBe(1);
    expect(stream.getHealth().finalizeOk).toBe(true);
  });
});

describe("P2-2: card-stream.ts 流式 finalize 异常路径仍刷盘 seq", () => {
  it("patchCardSettings 抛错时 finalizeOk 仍为 true 且 card-seq.json 已落盘", async () => {
    __setLarkExecForTest(async (_bin, args) => {
      const joined = args.join(" ");
      if (joined.includes("POST /open-apis/cardkit/v1/cards")) {
        return {
          stdout: JSON.stringify({ ok: true, data: { card_id: "card_seq_patch_fail" } }),
          stderr: "",
        };
      }
      if (joined.includes("im +messages-send")) {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { chat_id: "oc_p2p", message_id: "om_seq_1" },
          }),
          stderr: "",
        };
      }
      if (joined.includes("/settings")) {
        throw new Error("settings network error");
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    const stream = createCardStream("task-seq-1", {
      title: "关流失败刷盘",
      openId: "ou_owner",
      streaming: true,
    });
    await stream.start();
    stream.pushAnswer("完整回复");
    await stream.finalize({ ok: true });

    expect(stream.getHealth().finalizeOk).toBe(true);
    const seqFile = path.join(tmpDataDir, "feishu-bridge", "card-seq.json");
    const raw = JSON.parse(await fs.readFile(seqFile, "utf-8")) as Record<
      string,
      number
    >;
    expect(raw.card_seq_patch_fail).toBeGreaterThanOrEqual(2);
  });

  it("putFinal 抛错并触发 closeStreamingBestEffort 后，card-seq.json 仍落盘最新高水位", async () => {
    __setFinalRetryDelaysForTest([0, 0, 0]);
    __setLarkExecForTest(async (_bin, args) => {
      const joined = args.join(" ");
      if (joined.includes("POST /open-apis/cardkit/v1/cards")) {
        return {
          stdout: JSON.stringify({ ok: true, data: { card_id: "card_seq_put_fail" } }),
          stderr: "",
        };
      }
      if (joined.includes("im +messages-send")) {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { chat_id: "oc_p2p", message_id: "om_seq_2" },
          }),
          stderr: "",
        };
      }
      if (joined.includes("PUT /open-apis/cardkit/v1/cards/card_seq_put_fail")) {
        return {
          stdout: JSON.stringify({
            ok: false,
            error: { code: 230001, message: "card not found" },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    const stream = createCardStream("task-seq-2", {
      title: "PUT 失败刷盘",
      openId: "ou_owner",
      streaming: true,
    });
    await stream.start();
    stream.pushAnswer("正文");
    await stream.finalize({ ok: true });

    expect(stream.getHealth().finalizeOk).toBe(false);
    const seqFile = path.join(tmpDataDir, "feishu-bridge", "card-seq.json");
    await vi.waitFor(async () => {
      const raw = JSON.parse(await fs.readFile(seqFile, "utf-8")) as Record<
        string,
        number
      >;
      expect(raw.card_seq_put_fail).toBeGreaterThanOrEqual(1);
    });
  });
});

describe("P2-3: outbound.ts formatToolRuntimePreview 脱敏", () => {
  it("对命令参数、Bearer 头与 JSON 敏感字段脱敏", () => {
    const p1 = formatToolRuntimePreview(
      "bash",
      "curl api.internal/v1?token=secret123456",
    );
    expect(p1).not.toContain("secret123456");

    const p2 = formatToolRuntimePreview(
      "bash",
      "curl -H 'Authorization: Bearer sk-live-secret-999999' api.internal",
    );
    expect(p2).not.toContain("sk-live-secret-999999");

    const p3 = formatToolRuntimePreview(
      "bash",
      JSON.stringify({
        command: "curl --password=topsecretpass api.internal",
      }),
    );
    expect(p3).not.toContain("topsecretpass");

    const p4 = formatToolRuntimePreview(
      "bash",
      JSON.stringify({
        token: "json-secret-value-8888",
        command: "echo ok",
      }),
    );
    expect(p4).not.toContain("json-secret-value-8888");
  });
});

describe("P2-4: outbound.ts replaceLocalImagesInMarkdown 预算与张数上限", () => {
  it("超过 MAX_LOCAL_IMAGES_PER_TURN（10 张）时停止继续上传并将多余图片降级", async () => {
    const imgDir = path.join(tmpDataDir, "imgs");
    await fs.mkdir(imgDir, { recursive: true });
    const parts: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const p = path.join(imgDir, `img_${i}.png`);
      await fs.writeFile(p, "png-bytes", "utf-8");
      parts.push(`![pic${i}](${p})`);
    }
    const uploadSpy = vi.fn(async (filePath: string) => `img_key_${path.basename(filePath)}`);

    const out = await replaceLocalImagesInMarkdown(parts.join("\n"), uploadSpy);
    expect(uploadSpy).toHaveBeenCalledTimes(MAX_LOCAL_IMAGES_PER_TURN);
    expect(countOccurrences(out, "[图片：仅 app 内可见]")).toBe(2);
    expect(out).toContain("![pic1](img_key_img_1.png)");
    expect(out).toContain("![pic10](img_key_img_10.png)");
  });

  it("budgetDeadline 已耗尽时不再调用 uploadImage 并全部降级", async () => {
    const imgPath = path.join(tmpDataDir, "expired.png");
    await fs.writeFile(imgPath, "png-bytes", "utf-8");
    const uploadSpy = vi.fn(async () => "img_key_never");

    const out = await replaceLocalImagesInMarkdown(
      `![p1](${imgPath})`,
      uploadSpy,
      undefined,
      { deadline: performance.now() - 10 },
    );
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(out).toBe("[图片：仅 app 内可见]");
  });
});

describe("P3-1: card-action.ts 三处边界健壮性修复", () => {
  it("normalizeCardActionEvent：空串 operator_id 回退到嵌套 operator.open_id", () => {
    const ev = normalizeCardActionEvent({
      operator_id: "",
      operator: { open_id: "ou_nested_operator" },
      message_id: "om_msg_1",
      action_value: JSON.stringify({ kind: "end_all" }),
    });
    expect(ev).not.toBeNull();
    expect(ev?.operatorOpenId).toBe("ou_nested_operator");
  });

  it("handleGroupAskAction：injectPendingAskText 抛错时归还 rememberGroupReply 登记", async () => {
    const taskId = "task-group-ask-throw";
    const askId = "ask_throw_1";
    registerPendingAsk(taskId, {
      askId,
      questions: [
        {
          id: "q1",
          question: "选哪个？",
          options: [{ id: "opt1", label: "方案 A" }],
          allowText: true,
        },
      ],
    });

    const injectSpy = vi
      .spyOn(askInject, "injectPendingAskText")
      .mockRejectedValueOnce(new Error("inject exploded"));

    __setLarkExecForTest(async (_bin, args) => {
      const joined = args.join(" ");
      if (joined.includes("auth status")) {
        return {
          stdout: JSON.stringify({
            appId: "cli_self",
            identities: {
              bot: { available: true },
              user: { available: true, openId: "ou_owner" },
            },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    try {
      await handleCardActionEvent({
        operator_id: "ou_owner",
        message_id: "om_group_ask",
        chat_id: "oc_group_ask",
        action_value: JSON.stringify({
          kind: "group_ask",
          taskId,
          askId,
          questionId: "q1",
          optionId: "opt1",
          chatId: "oc_group_ask",
        }),
      });

      expect(injectSpy).toHaveBeenCalledTimes(1);
      // 异常后登记已被 restoreGroupReply 归还
      expect(peekGroupReply(taskId, null)).toBeNull();
    } finally {
      clearPendingAsk(taskId);
    }
  });

  it("retryClaims 挂在 globalThis 单例且空 messageId 下 end_all 不互相锁死", async () => {
    const g = globalThis as unknown as Record<
      string,
      Map<string, number> | undefined
    >;

    __setLarkExecForTest(async (_bin, args) => {
      const joined = args.join(" ");
      if (joined.includes("auth status")) {
        return {
          stdout: JSON.stringify({
            appId: "cli_self",
            identities: {
              bot: { available: true },
              user: { available: true, openId: "ou_owner" },
            },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    // 带 message_id 的 end_all 会写入 globalThis[RETRY_CLAIMS_KEY]
    await handleCardActionEvent({
      operator_id: "ou_owner",
      message_id: "om_cleanup_1",
      action_value: JSON.stringify({ kind: "end_all" }),
    });
    expect(g[RETRY_CLAIMS_KEY]?.has("end_all:om_cleanup_1")).toBe(true);

    // __resetCardActionRegistrationForTest 清空该单例
    __resetCardActionRegistrationForTest();
    expect(g[RETRY_CLAIMS_KEY]?.size).toBe(0);

    // 空 message_id 的 end_all 不写入 "end_all:" 全局锁键
    await handleCardActionEvent({
      operator_id: "ou_owner",
      message_id: "",
      action_value: JSON.stringify({ kind: "end_all" }),
    });
    expect(g[RETRY_CLAIMS_KEY]?.has("end_all:")).toBe(false);
  });
});

describe("P3-2: outbound.ts sendFallbackChunk 限流重试前校验剩余预算", () => {
  it("剩余预算不足以完成 fallbackRetryDelayMs + finalizeMinSendMs 时立即放弃，不空等重试延迟", async () => {
    __setBridgeEnabledForTest(true);
    __setGetBotAppInfoForTest(async () => ({
      appId: "cli_self",
      ownerOpenId: "ou_owner",
    }));
    // 总预算 300ms、单次发送最低预算 150ms、限流重试延迟 1_500ms → 明显不够 sleep+发
    __setFinalizeBudgetForTest(300, 150);
    __setFallbackRetryDelayForTest(1_500);

    __setCreateCardStreamForTest(() => ({
      start: async () => {},
      pushProcess: () => {},
      pushAnswer: () => {},
      setHeaderStatus: () => {},
      appendAskUser: async () => {},
      appendRetryButton: async () => {},
      finalize: async () => {},
      getFailCount: () => 1,
      getHealth: () => ({
        failCount: 1,
        consecutiveFails: 1,
        fatalActive: false,
        fatalEver: false,
        finalizeOk: false,
        lastError: "card failed",
      }),
      getIds: () => ({}),
    }));

    const sentTexts: string[] = [];
    __setSendTextMessageForTest(async (_openId, text) => {
      sentTexts.push(text);
      throw new LarkApiError("rate limit", { code: 99991400 });
    });

    const taskId = "task-fallback-budget";
    const baseTask = {
      id: taskId,
      title: "预算测试",
      mode: "chat" as const,
      repoStatus: "developing" as const,
      runStatus: "awaiting_user" as const,
      createdAt: 1_000,
      updatedAt: 1_000,
      repoPaths: [],
      currentActionId: null,
      mrs: [],
      actions: [],
      events: [],
    };
    const t0 = performance.now();
    await handleFeishuOutboundEvent(taskId, {
      kind: "task",
      task: baseTask,
    });
    await handleFeishuOutboundEvent(taskId, {
      kind: "event",
      event: {
        id: "ev_u1",
        ts: Date.now(),
        kind: "user_reply",
        text: "hi",
        meta: { source: "feishu" },
      },
    });
    await handleFeishuOutboundEvent(taskId, {
      kind: "assistant_delta",
      text: "需要补发的正文内容",
    });
    await handleFeishuOutboundEvent(taskId, {
      kind: "done",
      task: baseTask,
      ok: true,
    });
    const elapsed = performance.now() - t0;

    // 首次正文补发遇限流后因预算不足立即抛出，既不空等 1500ms 也不发起第二次补发
    const fallbackCalls = sentTexts.filter((t) => t.includes("需要补发的正文内容"));
    expect(fallbackCalls).toHaveLength(1);
    expect(elapsed).toBeLessThan(800);
  });
});
