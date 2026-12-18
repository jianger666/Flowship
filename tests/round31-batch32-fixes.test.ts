import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GROUP_REPLY_MAX_PER_TASK,
  GROUP_REPLY_TTL_MS,
  __resetGroupReplyStateForTest,
  __resetThrottleForTest,
  listGroupReplies,
  peekGroupReply,
  rememberGroupReply,
  restoreGroupReply,
  retagGroupReplyToRestricted,
  sanitizeGroupMemberName,
  setGroupAdvanceExpiryHandler,
  setGroupQuestionDroppedHandler,
  throttleOncePerMinute,
  truncateForGroup,
} from "@/lib/server/feishu-bridge/group-shared";
import {
  createGroupCardStream,
  type GroupCardStreamDeps,
} from "@/lib/server/feishu-bridge/group-card-stream";
import { LarkApiError } from "@/lib/server/feishu-bridge/types";
import {
  __setChatsPanelDepsForTest,
  createPanelChat,
  handleChatsCardAction,
  isAllowedPanelRepo,
  listPanelChats,
  readPanelProviderBrief,
  showAllModelsCard,
  showRepoListCard,
} from "@/lib/server/feishu-bridge/chats-panel";
import type { Task, TaskSummary } from "@/lib/types";

const hasLoneSurrogate = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const makeChatSummary = (
  id: string,
  overrides: Partial<TaskSummary> = {},
): TaskSummary =>
  ({
    id,
    title: `对话 ${id}`,
    mode: "chat",
    runStatus: "idle",
    repoPaths: [],
    model: { id: "claude-4" },
    provider: "cursor",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }) as unknown as TaskSummary;

const makeChatTask = (id: string, overrides: Partial<Task> = {}): Task =>
  ({
    ...makeChatSummary(id, overrides),
    actions: [],
    ...overrides,
  }) as unknown as Task;

describe("Round 31 / Batch 32 fixes", () => {
  beforeEach(() => {
    __resetGroupReplyStateForTest();
    __resetThrottleForTest();
    setGroupAdvanceExpiryHandler(null);
    setGroupQuestionDroppedHandler(null);
    __setChatsPanelDepsForTest(null);
  });

  afterEach(() => {
    setGroupAdvanceExpiryHandler(null);
    setGroupQuestionDroppedHandler(null);
    __setChatsPanelDepsForTest(null);
    vi.restoreAllMocks();
  });

  describe("P2-1: retagGroupReplyToRestricted restores displaced handle.previous", () => {
    it("restores previous owner-channel entry and clears handle.previous so restoreGroupReply does not duplicate it", () => {
      const taskId = "task-retag-1";
      const handleA = rememberGroupReply(taskId, {
        chatId: "oc_1",
        requesterOpenId: "ou_a",
        requesterName: "A",
        kind: "question",
        channel: "owner",
      });
      expect(handleA).not.toBeNull();

      const handleB = rememberGroupReply(taskId, {
        chatId: "oc_1",
        requesterOpenId: "ou_b",
        requesterName: "B",
        kind: "question",
        channel: "owner",
      });
      expect(handleB).not.toBeNull();
      expect(handleB!.previous?.token).toBe(handleA!.token);

      const newTag = retagGroupReplyToRestricted(taskId, handleB);
      expect(newTag).toBe(handleB!.token);
      expect(handleB!.runTag).toBe(handleB!.token);
      expect(handleB!.previous).toBeNull();

      // A is back in the owner slot, B is in its restricted slot
      expect(peekGroupReply(taskId, null)?.token).toBe(handleA!.token);
      expect(peekGroupReply(taskId, newTag)?.token).toBe(handleB!.token);
      expect(listGroupReplies(taskId)).toHaveLength(2);

      // Rolling back B removes only B and does not re-insert A a second time
      restoreGroupReply(taskId, handleB);
      const remaining = listGroupReplies(taskId);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.token).toBe(handleA!.token);
    });

    it("does not restore an already-expired question from handle.previous", () => {
      const taskId = "task-retag-2";
      const handleA = rememberGroupReply(taskId, {
        chatId: "oc_1",
        requesterOpenId: "ou_a",
        requesterName: "A",
        kind: "question",
        channel: "owner",
      });
      const handleB = rememberGroupReply(taskId, {
        chatId: "oc_1",
        requesterOpenId: "ou_b",
        requesterName: "B",
        kind: "question",
        channel: "owner",
      });
      expect(handleA).not.toBeNull();
      expect(handleB?.previous).not.toBeNull();
      // Force previous A to be expired
      handleB!.previous!.expiresAt = Date.now() - 1;

      const newTag = retagGroupReplyToRestricted(taskId, handleB);
      expect(newTag).toBe(handleB!.token);
      expect(handleB!.previous).toBeNull();
      expect(peekGroupReply(taskId, null)).toBeNull();
      expect(peekGroupReply(taskId, newTag)?.token).toBe(handleB!.token);
    });
  });

  describe("P2-2: throttleMarks on globalThis & hook exception isolation", () => {
    it("persists throttleMarks on globalThis under __flowshipGroupThrottleMarksV1__", () => {
      const now = 1_700_000_000_000;
      expect(throttleOncePerMinute("k1", now)).toBe(true);
      expect(throttleOncePerMinute("k1", now + 1000)).toBe(false);
      const g = globalThis as unknown as Record<string, unknown>;
      expect(g.__flowshipGroupThrottleMarksV1__).toBeDefined();
    });

    it("isolates throwing expiry and eviction hooks without breaking state reads or subsequent hooks", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const taskId = "task-hook-1";

      // 1) Eviction hook throws -> rememberGroupReply still succeeds
      const evictedTokens: string[] = [];
      setGroupQuestionDroppedHandler((_tid, dropped, reason) => {
        if (reason === "evicted") {
          evictedTokens.push(dropped.token);
          throw new Error("evict boom");
        }
      });

      const handles = [];
      for (let i = 0; i < GROUP_REPLY_MAX_PER_TASK + 1; i++) {
        const h = rememberGroupReply(taskId, {
          chatId: "oc_1",
          requesterOpenId: `ou_${i}`,
          requesterName: `U${i}`,
          kind: "question",
          channel: "restricted",
        });
        expect(h).not.toBeNull();
        handles.push(h!);
      }
      expect(evictedTokens).toEqual([handles[0]!.token]);
      expect(listGroupReplies(taskId)).toHaveLength(GROUP_REPLY_MAX_PER_TASK);

      // 2) Expiry hooks throw -> pruneTask still invokes all remaining hooks and returns cleanly
      __resetGroupReplyStateForTest();
      const baseNow = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(baseNow);

      const adv = rememberGroupReply("task-hook-2", {
        chatId: "oc_1",
        requesterOpenId: "ou_owner",
        requesterName: "Owner",
        kind: "advance",
        channel: "owner",
      });
      const q1 = rememberGroupReply("task-hook-2", {
        chatId: "oc_1",
        requesterOpenId: "ou_1",
        requesterName: "Q1",
        kind: "question",
        channel: "restricted",
      });
      const q2 = rememberGroupReply("task-hook-2", {
        chatId: "oc_1",
        requesterOpenId: "ou_2",
        requesterName: "Q2",
        kind: "question",
        channel: "restricted",
      });
      expect(adv && q1 && q2).toBeTruthy();

      const expiredCalls: string[] = [];
      let advCalled = 0;
      setGroupAdvanceExpiryHandler(() => {
        advCalled += 1;
        throw new Error("advance hook boom");
      });
      setGroupQuestionDroppedHandler((_tid, dropped, reason) => {
        if (reason === "expired") {
          expiredCalls.push(dropped.token);
          throw new Error("expired hook boom");
        }
      });

      vi.spyOn(Date, "now").mockReturnValue(baseNow + GROUP_REPLY_TTL_MS + 10);
      // Should not throw; advance entry stays (extended), both expired questions trigger hooks
      const remaining = listGroupReplies("task-hook-2");
      expect(advCalled).toBe(1);
      expect(expiredCalls).toHaveLength(2);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.kind).toBe("advance");
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe("P2-3: group-card-stream shrink fence closure & finalize fallback", () => {
    const makeStreamDeps = (
      overrides: Partial<GroupCardStreamDeps> = {},
    ): {
      deps: GroupCardStreamDeps;
      putCardCalls: unknown[];
      patchSettingsCalls: unknown[];
      sentMarkdown: string[];
    } => {
      const putCardCalls: unknown[] = [];
      const patchSettingsCalls: unknown[] = [];
      const sentMarkdown: string[] = [];
      let seq = 0;
      const deps: GroupCardStreamDeps = {
        createCard: vi.fn(async () => ({ card_id: "card_1" })),
        sendCard: vi.fn(async () => ({ message_id: "msg_1" })),
        putContent: vi.fn(async () => undefined),
        putCard: vi.fn(async (_id, cardJson) => {
          putCardCalls.push(cardJson);
        }),
        batchUpdate: vi.fn(async () => undefined),
        patchSettings: vi.fn(async (_id, settings) => {
          patchSettingsCalls.push(settings);
        }),
        sendMarkdown: vi.fn(async (_chatId, md) => {
          sentMarkdown.push(md);
        }),
        nextSeq: () => {
          seq += 1;
          return seq;
        },
        ...overrides,
      };
      return { deps, putCardCalls, patchSettingsCalls, sentMarkdown };
    };

    const extractAnswerContent = (cardJson: unknown): string => {
      const body = (cardJson as { body?: { elements?: Array<Record<string, unknown>> } }).body;
      const el = body?.elements?.find((e) => e.element_id === "md_answer");
      return String(el?.content ?? "");
    };

    const extractProcessContent = (cardJson: unknown): string => {
      const body = (cardJson as { body?: { elements?: Array<Record<string, unknown>> } }).body;
      const panel = body?.elements?.find((e) => e.element_id === "panel_process") as
        | { elements?: Array<Record<string, unknown>> }
        | undefined;
      const el = panel?.elements?.find((e) => e.element_id === "md_process");
      return String(el?.content ?? "");
    };

    it("closes unclosed code fences BEFORE SHRINK_HINT within budget and avoids lone surrogates", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let firstPut = true;
      const { deps, putCardCalls } = makeStreamDeps({
        putCard: vi.fn(async (_id, cardJson) => {
          putCardCalls.push(cardJson);
          if (firstPut) {
            firstPut = false;
            throw new LarkApiError("Card content exceeds limit", { code: 200860 });
          }
        }),
      });

      const stream = createGroupCardStream({
        chatId: "oc_1",
        deps,
        finalRetryDelaysMs: [0, 0],
      });
      stream.push("initial");
      // Put emoji near the 10_000 cut point inside an unclosed code block
      const longBody = "```ts\n" + "😀".repeat(6000) + "\nconst x = 1;";
      const longProc = "```bash\n" + "echo ok\n".repeat(1000);
      stream.pushProcess(longProc);

      const res = await stream.finalize([longBody], { body: longBody });
      expect(res.delivered).toBe(true);
      expect(putCardCalls).toHaveLength(2);

      const shrunkAnswer = extractAnswerContent(putCardCalls[1]);
      expect(shrunkAnswer.length).toBeLessThanOrEqual(10_000);
      expect(hasLoneSurrogate(shrunkAnswer)).toBe(false);
      // Fence must be closed BEFORE the shrink hint
      expect(shrunkAnswer.endsWith("\n```\n\n（内容较长，后半已省略）")).toBe(true);
      expect((shrunkAnswer.match(/^```/gm) ?? []).length % 2).toBe(0);

      const shrunkProc = extractProcessContent(putCardCalls[1]);
      expect(shrunkProc.length).toBeLessThanOrEqual(5_000);
      expect(shrunkProc.endsWith("\n```\n\n（内容较长，后半已省略）")).toBe(true);
      expect((shrunkProc.match(/^```/gm) ?? []).length % 2).toBe(0);
    });

    it("breaks immediately without retrying or patching settings on gone/auth errors", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      for (const err of [
        new LarkApiError("card entity does not exist", { code: 200740 }),
        new LarkApiError("permission denied", { code: 99991672 }),
      ]) {
        const putCard = vi.fn(async () => {
          throw err;
        });
        const { deps, patchSettingsCalls, sentMarkdown } = makeStreamDeps({
          putCard,
        });
        const stream = createGroupCardStream({
          chatId: "oc_1",
          deps,
          finalRetryDelaysMs: [10, 10],
        });
        stream.push("hello");
        const res = await stream.finalize(["final answer"]);
        expect(res.delivered).toBe(true);
        expect(putCard).toHaveBeenCalledTimes(1);
        expect(patchSettingsCalls).toHaveLength(0);
        expect(sentMarkdown).toEqual(["final answer"]);
      }
    });

    it("best-effort closes streaming_mode before plain fallback on transient putCard failures", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const putCard = vi.fn(async () => {
        throw new LarkApiError("internal server error", { code: 500 });
      });
      const { deps, patchSettingsCalls, sentMarkdown } = makeStreamDeps({
        putCard,
      });
      const stream = createGroupCardStream({
        chatId: "oc_1",
        deps,
        finalRetryDelaysMs: [0, 0],
      });
      stream.push("hello");
      const res = await stream.finalize(["final answer"]);
      expect(res.delivered).toBe(true);
      expect(putCard).toHaveBeenCalledTimes(3);
      expect(patchSettingsCalls).toHaveLength(1);
      expect(
        (patchSettingsCalls[0] as { config?: { streaming_mode?: boolean } })
          ?.config?.streaming_mode,
      ).toBe(false);
      expect(sentMarkdown).toEqual(["final answer"]);
    });
  });

  describe("P2-4: chats-panel Windows trailing backslash normalization", () => {
    it("normalizes trailing backslashes across brief, allowlist, filter, create, repo list, and card actions", async () => {
      const createdInputs: Array<Parameters<typeof createPanelChat>[0] | unknown> = [];
      const sentCards: unknown[] = [];
      const sentTexts: string[] = [];

      __setChatsPanelDepsForTest({
        readSettingsFile: async () => ({
          status: "ok",
          settings: {
            provider: "cursor",
            apiKey: "sk-test",
            defaultModel: { id: "claude-4" },
            repos: [{ path: "C:\\work\\repo\\" }],
          },
        }),
        listTasks: async () => [
          makeChatSummary("t1", { repoPaths: ["C:\\work\\repo\\"] }),
          makeChatSummary("t2", { repoPaths: ["C:\\work\\repo"] }),
        ],
        getEndedChatTaskIds: async () => [],
        createTask: async (input) => {
          createdInputs.push(input);
          return makeChatTask("t_new", {
            title: input.title,
            repoPaths: input.repoPaths,
            model: input.model,
          });
        },
        setCurrentChatTaskId: async () => undefined,
        prewarm: () => undefined,
        sendOwnerCard: async (card) => {
          sentCards.push(card);
          return { message_id: "m1", card_id: "c1" };
        },
        sendOwnerText: async (text) => {
          sentTexts.push(text);
        },
      });

      const brief = await readPanelProviderBrief();
      expect(brief?.repos).toEqual(["C:\\work\\repo"]);

      expect(await isAllowedPanelRepo("C:\\work\\repo\\")).toBe(true);
      expect(await isAllowedPanelRepo("C:\\work\\repo")).toBe(true);

      const listedWithSlash = await listPanelChats({ repo: "C:\\work\\repo\\" });
      expect(listedWithSlash.map((r) => r.id).sort()).toEqual(["t1", "t2"]);

      const listedNoSlash = await listPanelChats({ repo: "C:\\work\\repo" });
      expect(listedNoSlash.map((r) => r.id).sort()).toEqual(["t1", "t2"]);

      const created = await createPanelChat({ repoPath: "C:\\work\\repo\\" });
      expect(created.ok).toBe(true);
      expect((createdInputs[0] as { repoPaths?: string[] }).repoPaths).toEqual([
        "C:\\work\\repo",
      ]);

      await showRepoListCard({ purpose: "switch" });
      const repoCardStr = JSON.stringify(sentCards[0]);
      // Combined count = 2 for the single deduplicated repo
      expect(repoCardStr).toContain("repo（2）");

      await handleChatsCardAction({
        kind: "chats",
        op: "create",
        repo: "C:\\work\\repo\\",
      });
      expect(sentTexts[sentTexts.length - 1]).toContain("已建");
      expect((createdInputs[1] as { repoPaths?: string[] }).repoPaths).toEqual([
        "C:\\work\\repo",
      ]);
    });
  });

  describe("P3-1: chats-panel showAllModelsCard providerGone & model_set missing task", () => {
    it("aborts showAllModelsCard immediately when task provider is gone without fetching models", async () => {
      const sentTexts: string[] = [];
      const fetchAllModels = vi.fn(async () => [{ id: "m1", displayName: "M1" }]);

      __setChatsPanelDepsForTest({
        getTask: async () =>
          makeChatTask("t_gone", { provider: "deleted_custom_provider" }),
        readSettingsFile: async () => ({
          status: "ok",
          settings: {
            provider: "cursor",
            apiKey: "sk-test",
            defaultModel: { id: "claude-4" },
            customProviders: [],
          },
        }),
        fetchAllModels,
        sendOwnerText: async (text) => {
          sentTexts.push(text);
        },
      });

      await showAllModelsCard({ taskId: "t_gone" });
      expect(fetchAllModels).not.toHaveBeenCalled();
      expect(sentTexts).toEqual([
        "这个对话的提供方已经没了，去电脑设置页看看",
      ]);
    });

    it("short-circuits handleChatsCardAction model_set when task is missing or not a chat without fetching models", async () => {
      const sentTexts: string[] = [];
      const fetchAllModels = vi.fn(async () => [{ id: "m-other", displayName: "M" }]);
      const setTaskModel = vi.fn(async () => null);

      __setChatsPanelDepsForTest({
        getTask: async (id) =>
          id === "non_chat" ? makeChatTask(id, { mode: "task" }) : null,
        readSettingsFile: async () => ({
          status: "ok",
          settings: {
            provider: "cursor",
            apiKey: "sk-test",
            defaultModel: { id: "claude-4" },
          },
        }),
        fetchAllModels,
        setTaskModel,
        sendOwnerText: async (text) => {
          sentTexts.push(text);
        },
      });

      await handleChatsCardAction({
        kind: "chats",
        op: "model_set",
        taskId: "missing_id",
        modelId: "m-other",
      });
      await handleChatsCardAction({
        kind: "chats",
        op: "model_set",
        taskId: "non_chat",
        modelId: "m-other",
      });

      expect(fetchAllModels).not.toHaveBeenCalled();
      expect(setTaskModel).not.toHaveBeenCalled();
      expect(sentTexts).toEqual(["这个对话不在了", "这个对话不在了"]);
    });
  });

  describe("P3-2: sanitizeGroupMemberName & truncateForGroup surrogate safety", () => {
    it("does not split emoji surrogate pairs at GROUP_MEMBER_NAME_MAX or truncateForGroup boundary", () => {
      const nameInput = "a".repeat(31) + "😀尾巴";
      const sanitized = sanitizeGroupMemberName(nameInput);
      expect(hasLoneSurrogate(sanitized)).toBe(false);
      expect(Array.from(sanitized).length).toBeLessThanOrEqual(32);

      const emojiOnlyName = "😀".repeat(40);
      const sanitizedEmoji = sanitizeGroupMemberName(emojiOnlyName);
      expect(hasLoneSurrogate(sanitizedEmoji)).toBe(false);
      expect(Array.from(sanitizedEmoji).length).toBe(32);

      const longEmojiText = "a".repeat(10) + "😀尾巴";
      const truncated = truncateForGroup(longEmojiText, 11);
      expect(hasLoneSurrogate(truncated)).toBe(false);
      expect(truncated).toBe("aaaaaaaaaa😀…（内容较长，后半已省略）");

      // Exact code-point fit should not be truncated even though UTF-16 length > max
      const exactEmojiText = "😀".repeat(10);
      expect(truncateForGroup(exactEmojiText, 10)).toBe(exactEmojiText);
    });
  });
});
