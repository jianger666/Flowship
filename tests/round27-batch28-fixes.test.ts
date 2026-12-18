import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@/lib/types";
import {
  __resetSelfRegistrationStateForTest,
  __setGroupRegistryDepsForTest,
  parseGroupMemberRegistry,
  registerSelfToGroupRegistry,
} from "@/lib/server/feishu-group-registry";
import {
  __resetEnsureGroupInFlightForTest,
  __resetUnpersistedGroupsForTest,
  __setFeishuGroupDepsForTest,
  bindExistingRequirementGroup,
  buildShareCardJson,
  ensureRequirementGroup,
  FeishuGroupError,
  isSafeHttpUrl,
} from "@/lib/server/feishu-group";
import { LarkApiError } from "@/lib/server/feishu-bridge/types";

const mockGetTask = vi.fn();
const mockSetTaskGroupAssociation = vi.fn();

vi.mock("@/lib/server/task-fs", () => ({
  getTask: (...args: unknown[]) => mockGetTask(...args),
  listTasks: vi.fn(async () => []),
  setTaskGroupAssociation: (...args: unknown[]) =>
    mockSetTaskGroupAssociation(...args),
}));

const proto = (scheme: string) => `${scheme}:${"//"}`;

const makeTask = (overrides: Partial<Task> = {}): Task =>
  ({
    id: "task-b28-1",
    title: "测试需求",
    status: "in_progress",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }) as Task;

const makeJsonRequest = (body: unknown): Request =>
  ({
    text: async () => JSON.stringify(body),
    json: async () => body,
  }) as unknown as Request;

afterEach(() => {
  __setGroupRegistryDepsForTest(null);
  __resetSelfRegistrationStateForTest();
  __setFeishuGroupDepsForTest(null);
  __resetUnpersistedGroupsForTest();
  __resetEnsureGroupInFlightForTest();
  vi.clearAllMocks();
});

describe("Batch 28 [P1-1] feishu-group-registry BOM 与损坏 JSON 保护", () => {
  it("含 UTF-8 BOM 的远端 group-members.json 能正常解析并保留所有同事记录", async () => {
    const bomJson =
      "\uFEFF" +
      JSON.stringify({
        version: 1,
        members: {
          "alice@corp.local": {
            openId: "ou_alice",
            botAppId: "cli_alice",
            name: "Alice",
            updatedAt: 100,
          },
        },
      });

    const parsed = parseGroupMemberRegistry(bomJson);
    expect(parsed.members["alice@corp.local"]?.openId).toBe("ou_alice");

    let written: string | null = null;
    __setGroupRegistryDepsForTest({
      fetchLocalEmail: async () => "bob@corp.local",
      fetchLocalLarkIdentity: async () => ({
        appId: "cli_bob",
        openId: "ou_bob",
        userName: "Bob",
      }),
      fetchLocalName: async () => null,
      readRegistryRaw: async () => bomJson,
      writeRegistry: async (mutate) => {
        written = mutate(bomJson);
        return { ok: true, changed: written !== null };
      },
      now: () => 200,
      warn: vi.fn(),
    });

    const res = await registerSelfToGroupRegistry();
    expect(res).toEqual({ status: "registered" });
    expect(written).not.toBeNull();
    const after = parseGroupMemberRegistry(written);
    expect(after.members["alice@corp.local"]?.openId).toBe("ou_alice");
    expect(after.members["bob@corp.local"]?.openId).toBe("ou_bob");
  });

  it("远端非空但 JSON 损坏或结构非法时中止写回，不覆盖共享注册表", async () => {
    for (const badRaw of [
      "{corrupted json",
      "[]",
      JSON.stringify({ version: 1, members: [] }),
    ]) {
      const warn = vi.fn();
      let mutateReturned: string | null | undefined;
      __setGroupRegistryDepsForTest({
        fetchLocalEmail: async () => "bob@corp.local",
        fetchLocalLarkIdentity: async () => ({
          appId: "cli_bob",
          openId: "ou_bob",
          userName: "Bob",
        }),
        fetchLocalName: async () => null,
        readRegistryRaw: async () => badRaw,
        writeRegistry: async (mutate) => {
          mutateReturned = mutate(badRaw);
          return { ok: true, changed: mutateReturned !== null };
        },
        now: () => 300,
        warn,
      });

      const res = await registerSelfToGroupRegistry();
      expect(mutateReturned).toBeNull();
      expect(res.status).toBe("failed");
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });
});

describe("Batch 28 [P3-1] registerSelfToGroupRegistry 不重复调用 fetchLocalEmail", () => {
  it("缺 email 或缺 lark 身份时 fetchLocalEmail 最多调用 1 次", async () => {
    const fetchLocalEmail1 = vi.fn(async () => null);
    __setGroupRegistryDepsForTest({
      fetchLocalEmail: fetchLocalEmail1,
      fetchLocalLarkIdentity: async () => null,
    });
    expect(await registerSelfToGroupRegistry()).toEqual({
      status: "skipped",
      reason: "no_email",
    });
    expect(fetchLocalEmail1).toHaveBeenCalledTimes(1);

    const fetchLocalEmail2 = vi.fn(async () => "bob@corp.local");
    __setGroupRegistryDepsForTest({
      fetchLocalEmail: fetchLocalEmail2,
      fetchLocalLarkIdentity: async () => null,
    });
    expect(await registerSelfToGroupRegistry()).toEqual({
      status: "skipped",
      reason: "no_lark_identity",
    });
    expect(fetchLocalEmail2).toHaveBeenCalledTimes(1);
  });
});

describe("Batch 28 [P2-1] ensureRequirementGroup 并发建群互斥", () => {
  it("同一 task.id 并发调用两次 ensureRequirementGroup 时 createChat 仅调用 1 次并返回同一 chatId", async () => {
    let resolveCreate!: (val: { chat_id: string }) => void;
    const createChat = vi.fn(
      () =>
        new Promise<{ chat_id: string }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const persistLocalGroup = vi.fn(async () => {});

    __setFeishuGroupDepsForTest({
      scheduleSelfRegister: () => {},
      getBotInfo: async () => ({
        appId: "cli_bot",
        ownerOpenId: "ou_owner",
      }),
      createChat,
      warn: vi.fn(),
    });

    const task = makeTask({ id: "task-concurrent-1" });
    const p1 = ensureRequirementGroup(task, { persistLocalGroup });
    const p2 = ensureRequirementGroup(task, { persistLocalGroup });

    // 等 microtask 让第一个调用进入 createChat
    await new Promise((r) => setTimeout(r, 20));
    expect(createChat).toHaveBeenCalledTimes(1);

    resolveCreate({ chat_id: "oc_newgroup123" });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(createChat).toHaveBeenCalledTimes(1);
    expect(persistLocalGroup).toHaveBeenCalledTimes(1);
    expect(r1.chatId).toBe("oc_newgroup123");
    expect(r2.chatId).toBe("oc_newgroup123");
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(false);
  });
});

describe("Batch 28 [P2-2] bindExistingRequirementGroup user 未登录不误判为 502", () => {
  it("botAvailable=true 但 probeSelfInChat 抛未登录 LarkApiError 时稳定抛 lark_not_authed", async () => {
    __setFeishuGroupDepsForTest({
      scheduleSelfRegister: () => {},
      fetchChatInfo: async (chatId) => ({ chatId, name: "目标需求群" }),
      probeAuthStatus: async () => ({
        botAvailable: true,
        userAvailable: false,
        appId: "cli_bot",
        userOpenId: "",
      }),
      probeSelfInChat: async () => {
        throw new LarkApiError("user not logged in, run auth login", {
          api: "im/v1/chats/oc_target1/members/is_in_chat",
        });
      },
      warn: vi.fn(),
    });

    const task = makeTask();
    await expect(
      bindExistingRequirementGroup(task, "oc_target1", async () => {}),
    ).rejects.toMatchObject({
      name: "FeishuGroupError",
      code: "lark_not_authed",
    } satisfies Partial<FeishuGroupError>);
  });
});

describe("Batch 28 [P2-3] 三个需求群 POST 路由校验纯对象与 content 类型", () => {
  it("向三个路由发送 null / [] / 原始值以及非字符串 content 均返回 400", async () => {
    mockGetTask.mockResolvedValue(makeTask());
    const ctx = { params: Promise.resolve({ id: "task-b28-1" }) };

    const { POST: postGroup } = await import(
      "@/app/api/tasks/[id]/requirement-group/route"
    );
    const { POST: postBind } = await import(
      "@/app/api/tasks/[id]/requirement-group/bind/route"
    );
    const { POST: postShare } = await import(
      "@/app/api/tasks/[id]/share-to-group/route"
    );

    for (const badBody of [null, [], "str", 42]) {
      const res1 = await postGroup(makeJsonRequest(badBody), ctx);
      expect(res1.status).toBe(400);

      const res2 = await postBind(makeJsonRequest(badBody), ctx);
      expect(res2.status).toBe(400);

      const res3 = await postShare(makeJsonRequest(badBody), ctx);
      expect(res3.status).toBe(400);
    }

    const badContentRes = await postShare(
      makeJsonRequest({ kind: "message", content: 123 }),
      ctx,
    );
    expect(badContentRes.status).toBe(400);
  });
});

describe("Batch 28 [P3-2] 分享卡片外链 http/https 协议校验", () => {
  it("isSafeHttpUrl 与 buildShareCardJson 仅保留合法 http/https 链接", () => {
    const validHttps = `${proto("https")}docs-internal/spec/1`;
    const validHttp = `${proto("http")}intranet-host:8080/mr/2`;
    const badJs = "javascript:alert(1)";
    const badRelative = "/relative/path";
    const badMalformed = "not a url";

    expect(isSafeHttpUrl(validHttps)).toBe(true);
    expect(isSafeHttpUrl(validHttp)).toBe(true);
    expect(isSafeHttpUrl(badJs)).toBe(false);
    expect(isSafeHttpUrl(badRelative)).toBe(false);
    expect(isSafeHttpUrl(badMalformed)).toBe(false);

    const card = buildShareCardJson({
      requirementName: "测试需求",
      kind: "message",
      content: "正文",
      senderName: "Alice",
      links: [
        { label: "恶意", url: badJs },
        { label: "相对", url: badRelative },
        { label: "畸形", url: badMalformed },
        { label: "文档", url: validHttps },
        { label: "内网", url: validHttp },
      ],
    });

    const elements = (card.body as { elements: Array<Record<string, unknown>> })
      .elements;
    const buttons = elements.filter((el) => el.tag === "button");
    expect(buttons).toHaveLength(2);
    expect(
      (buttons[0]!.behaviors as Array<{ default_url: string }>)[0]!.default_url,
    ).toBe(validHttps);
    expect(
      (buttons[1]!.behaviors as Array<{ default_url: string }>)[0]!.default_url,
    ).toBe(validHttp);
  });

  it("share-to-group 路由在传给 shareToRequirementGroup 前过滤非法协议链接", async () => {
    const validHttps = `${proto("https")}docs-internal/spec/9`;
    mockGetTask.mockResolvedValue(
      makeTask({ feishuGroupChatId: "oc_existing1" }),
    );
    const sendCard = vi.fn(async (chatId: string, cardJson: unknown) => {
      void cardJson;
      return {
        message_id: "om_1",
        chat_id: chatId,
        card_id: "card_1",
      };
    });
    __setFeishuGroupDepsForTest({
      scheduleSelfRegister: () => {},
      fetchChatInfo: async (chatId) => ({ chatId, name: "测试群" }),
      probeSelfInChat: async () => true,
      resolveSenderName: async () => "Alice",
      sendCard,
      warn: vi.fn(),
    });

    const { POST: postShare } = await import(
      "@/app/api/tasks/[id]/share-to-group/route"
    );
    const res = await postShare(
      makeJsonRequest({
        kind: "message",
        content: "hello",
        links: [
          { label: "XSS", url: "javascript:void(0)" },
          { label: "OK", url: validHttps },
        ],
      }),
      { params: Promise.resolve({ id: "task-b28-1" }) },
    );

    expect(res.status).toBe(200);
    expect(sendCard).toHaveBeenCalledTimes(1);
    const sentCard = sendCard.mock.calls[0]![1] as {
      body: { elements: Array<Record<string, unknown>> };
    };
    const buttons = sentCard.body.elements.filter((el) => el.tag === "button");
    expect(buttons).toHaveLength(1);
    expect(
      (buttons[0]!.behaviors as Array<{ default_url: string }>)[0]!.default_url,
    ).toBe(validHttps);
  });
});
