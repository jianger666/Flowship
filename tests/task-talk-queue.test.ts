/**
 * task 模式待送达队列：入队 / 幂等 / 满队 / drain / clear / 快照合并
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { composePickedText } from "@/components/browser/pick-compose";
import { joinPickBlocks, summarizePickBlocks } from "@/lib/pick-blocks";
import type { TaskMetaV06 } from "@/lib/server/task-fs-core";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-task-talk-q-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const mockInject = vi.fn();
vi.mock("@/lib/server/task-question-inject", () => ({
  handleTaskQuestionInject: (...args: unknown[]) => mockInject(...args),
}));
vi.mock("@/lib/server/chat-gate", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("@/lib/server/chat-gate")>();
  return {
    ...orig,
    getChatLifecycle: vi.fn(() => null),
  };
});

const { taskDir, writeMeta } = await import("@/lib/server/task-fs-core");
const { runningTasks, subscribeTaskStream } = await import(
  "@/lib/server/task-stream"
);
const { enqueueGroupQuestion } = await import(
  "@/lib/server/feishu-bridge/group-shared"
);
const {
  TALK_QUEUE_MAX,
  TALK_QUEUE_TTL_MS,
  __resetTaskTalkQueueForTest,
  __tickTalkQueueDrainForTest,
  beginTalkQueueSendNow,
  buildTalkQueueSnapshot,
  clearTalkQueue,
  endTalkQueueSendNow,
  enqueueTalkMessage,
  listTalkQueue,
  listTalkQueueEditTexts,
  removeTalkQueueItems,
  requeueSteeredTalkItem,
  updateTalkQueueItemText,
} = await import("@/lib/server/task-talk-queue");
const { readEvents } = await import("@/lib/server/task-fs-core");
const { canSteerTalkQueueItem } = await import("@/lib/talk-queue");

if (!taskDir("probe").startsWith(TMP_ROOT)) {
  throw new Error(`task-talk-queue DATA_DIR 未隔离：${taskDir("probe")}`);
}

const mkTask = async (
  id: string,
  runStatus: "idle" | "running" = "idle",
): Promise<void> => {
  const meta = {
    id,
    title: "t",
    mode: "task",
    runStatus,
    repoStatus: "developing",
    repoPaths: [],
    actions: [
      {
        id: "act_1",
        type: "build",
        status: runStatus === "running" ? "running" : "completed",
        n: 1,
        userInstruction: "",
        artifactPath: null,
        startedAt: Date.now(),
        endedAt: Date.now(),
      },
    ],
    currentActionId: "act_1",
    mrs: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as TaskMetaV06;
  await writeMeta(meta);
};

describe("task-talk-queue 入队", () => {
  afterEach(() => {
    __resetTaskTalkQueueForTest();
    mockInject.mockReset();
  });

  it("FIFO、满队、clientItemId 幂等（id + 正文指纹都相同才算重复）", () => {
    const taskId = "tq-enq-1";
    const r1 = enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "a" },
      options: {},
      clientItemId: "c1",
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.position).toBe(1);

    // 同 id 同正文（trim 后一致、clientSentAt 这类每次重试都变的字段不参与）= 重试重发 → 重复
    const dup = enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: " a ", clientSentAt: 123 },
      options: {},
      clientItemId: "c1",
    });
    expect(dup).toMatchObject({ ok: true, position: 1, duplicate: true });
    expect(dup.ok && dup.itemId).toBe(r1.itemId);

    // 同 id 不同正文 = 另一条消息（K2-04）：老行为是静默当重复吞掉、用户的新内容凭空消失
    const other = enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "a2" },
      options: {},
      clientItemId: "c1",
    });
    expect(other).toMatchObject({ ok: true, position: 2 });
    expect(other).not.toHaveProperty("duplicate");
    expect(other.ok && other.itemId).not.toBe(r1.itemId);

    for (let i = 3; i <= TALK_QUEUE_MAX; i++) {
      expect(
        enqueueTalkMessage(taskId, {
          source: "app",
          rawBody: { text: String(i) },
          options: {},
        }).ok,
      ).toBe(true);
    }
    expect(
      enqueueTalkMessage(taskId, {
        source: "app",
        rawBody: { text: "overflow" },
        options: {},
      }),
    ).toEqual({ ok: false, reason: "full" });
    expect(listTalkQueue(taskId)).toHaveLength(TALK_QUEUE_MAX);
  });

  it("clearTalkQueue onlySources=app 保留群来源", () => {
    const taskId = "tq-clear-1";
    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "app" },
      options: {},
    });
    enqueueTalkMessage(taskId, {
      source: "group_owner",
      rawBody: { text: "群" },
      options: {},
    });
    expect(clearTalkQueue(taskId, { onlySources: ["app"] })).toBe(1);
    const left = listTalkQueue(taskId);
    expect(left).toHaveLength(1);
    expect(left[0]?.source).toBe("group_owner");
  });

  it("clearTalkQueue：停止只清 app、不动群来源（含 group_question）；整队清才连群提问一起清", () => {
    const taskId = "tq-clear-2";
    enqueueTalkMessage(taskId, { source: "app", rawBody: { text: "app" }, options: {} });
    enqueueGroupQuestion(taskId, {
      messageId: "om_gq_keep",
      chatId: "oc_chat",
      text: "同事问",
      parsed: { text: "同事问", images: [], attachments: [] },
      requester: { openId: "ou_x", name: "张三" },
      boot: { apiKey: "k", model: { id: "m" } },
    });
    expect(clearTalkQueue(taskId, { onlySources: ["app"] })).toBe(1);
    expect(buildTalkQueueSnapshot(taskId).map((e) => e.source)).toEqual([
      "group_question",
    ]);
    expect(clearTalkQueue(taskId)).toBe(1);
    expect(buildTalkQueueSnapshot(taskId)).toHaveLength(0);
  });

  it("buildTalkQueueSnapshot 合并 group_question", () => {
    const taskId = "tq-merge-1";
    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "我" },
      options: {},
    });
    enqueueGroupQuestion(taskId, {
      messageId: "om_gq_1",
      chatId: "oc_chat",
      text: "同事问",
      parsed: { text: "同事问", images: [], attachments: [] },
      requester: { openId: "ou_x", name: "张三" },
      requesterIsBot: false,
      boot: { apiKey: "k", model: { id: "m" } },
    });
    const snap = buildTalkQueueSnapshot(taskId);
    expect(snap.map((s) => s.source).sort()).toEqual(
      ["app", "group_question"].sort(),
    );
    expect(removeTalkQueueItems(taskId, ["om_gq_1"])).toContain("om_gq_1");
  });
});

describe("task-talk-queue drain", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockInject.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetTaskTalkQueueForTest();
    runningTasks.clear();
  });

  it("忙时不放行、空闲后重放；409 忙类回队首", async () => {
    const taskId = "tq-drain-1";
    await mkTask(taskId);
    runningTasks.set(taskId, {
      instanceId: 1,
      agentId: "a",
      startedAt: Date.now(),
      startSnapshot: { title: "" },
      cancel: () => {},
    });

    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "queued" },
      options: {},
    });
    await __tickTalkQueueDrainForTest(taskId);
    expect(mockInject).not.toHaveBeenCalled();

    runningTasks.delete(taskId);
    mockInject.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "agent 正在跑、等它说完这轮再问" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await __tickTalkQueueDrainForTest(taskId);
    expect(mockInject).toHaveBeenCalledTimes(1);
    expect(listTalkQueue(taskId)).toHaveLength(1);

    mockInject.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, task: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId)).toHaveLength(0);
  });

  it("非忙 409 丢弃并写 info", async () => {
    const taskId = "tq-drain-2";
    await mkTask(taskId);
    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "bad" },
      options: {},
    });
    mockInject.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId)).toHaveLength(0);
    const events = await readEvents(taskId);
    expect(events.some((e) => e.kind === "info" && e.text?.includes("没送出去"))).toBe(
      true,
    );
  });

  it("409 带结构化忙标记 code=task_busy：文案里没有「正在跑」也回队首、不丢（K2-03 契约）", async () => {
    const taskId = "tq-drain-busy-code";
    await mkTask(taskId);
    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "keep-me" },
      options: {},
    });
    // 文案故意不含「正在跑 / 等它说完」：判忙只能靠标记（真实场景 = 在途等待超时的「还在处理中」）
    mockInject.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: "同一条消息上一次发送还在处理中、请稍后再试", code: "task_busy" }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
    );
    await __tickTalkQueueDrainForTest(taskId);
    expect(mockInject).toHaveBeenCalledTimes(1);
    expect(listTalkQueue(taskId)).toHaveLength(1);
    const events = await readEvents(taskId);
    expect(events.some((e) => e.kind === "info" && e.text?.includes("没送出去"))).toBe(
      false,
    );
  });

  it("409 既无忙标记、文案也不是忙类（停止中 / 状态已变）：仍丢弃并写 info（对照）", async () => {
    const taskId = "tq-drain-nonbusy-409";
    await mkTask(taskId);
    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "gone" },
      options: {},
    });
    mockInject.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "任务正在停止，稍后再试" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId)).toHaveLength(0);
    const events = await readEvents(taskId);
    expect(events.some((e) => e.kind === "info" && e.text?.includes("没送出去"))).toBe(
      true,
    );
  });

  it("超过 TTL 丢弃", async () => {
    const taskId = "tq-drain-3";
    await mkTask(taskId);
    const now = Date.now();
    vi.setSystemTime(now);
    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "old" },
      options: {},
    });
    vi.setSystemTime(now + TALK_QUEUE_TTL_MS + 1000);
    await __tickTalkQueueDrainForTest(taskId);
    expect(mockInject).not.toHaveBeenCalled();
    expect(listTalkQueue(taskId)).toHaveLength(0);
  });

  it("重放：清掉 queueIfBusy、打 fromQueue 标记，一次 tick 只放一条（FIFO 串行）", async () => {
    const taskId = "tq-drain-replay";
    await mkTask(taskId);
    const rawA = { text: "A" };
    enqueueTalkMessage(taskId, {
      source: "group_owner",
      rawBody: rawA,
      options: {
        userReplyMetaExtra: { source: "feishu_group" },
        queueIfBusy: { source: "group_owner" },
      },
    });
    enqueueTalkMessage(taskId, { source: "app", rawBody: { text: "B" }, options: {} });
    mockInject.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await __tickTalkQueueDrainForTest(taskId);
    expect(mockInject).toHaveBeenCalledTimes(1);
    const [id, body, opts] = mockInject.mock.calls[0]!;
    expect(id).toBe(taskId);
    expect(body).toBe(rawA);
    expect(opts.queueIfBusy).toBeUndefined();
    expect(opts.userReplyMetaExtra).toMatchObject({
      source: "feishu_group",
      fromQueue: true,
    });
    // B 还在队里，等下一轮空闲再放
    expect(listTalkQueue(taskId).map((e) => e.preview)).toEqual(["B"]);
  });

  it("两个 tick 重叠（meta 读盘慢）也只重放一条，不连珠炮", async () => {
    const taskId = "tq-drain-overlap";
    await mkTask(taskId);
    for (const t of ["A", "B"]) {
      enqueueTalkMessage(taskId, { source: "app", rawBody: { text: t }, options: {} });
    }
    let release!: (r: Response) => void;
    mockInject.mockReturnValueOnce(
      new Promise<Response>((r) => {
        release = r;
      }),
    );
    const t1 = __tickTalkQueueDrainForTest(taskId);
    const t2 = __tickTalkQueueDrainForTest(taskId);
    await t2;
    // 第一条重放还在飞，第二个 tick 必须直接让路
    await vi.waitFor(() => expect(mockInject).toHaveBeenCalledTimes(1));
    release(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await t1;
    expect(mockInject).toHaveBeenCalledTimes(1);
    expect(listTalkQueue(taskId)).toHaveLength(1);
  });

  it("tick 读 meta 期间用户把队列删光 → 不会把已删的条目重放出去", async () => {
    const taskId = "tq-drain-stale";
    await mkTask(taskId);
    const r = enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "要被删" },
      options: {},
    });
    if (!r.ok) throw new Error("应入队");
    const tick = __tickTalkQueueDrainForTest(taskId);
    // tick 的第一个 await 是读 meta：此刻同步删除
    expect(removeTalkQueueItems(taskId, [r.itemId])).toEqual([r.itemId]);
    await tick;
    expect(mockInject).not.toHaveBeenCalled();
  });

  it("重放期间队列被清空、随后仍遇忙 409 → 条目放回队首、不丢", async () => {
    const taskId = "tq-drain-putback";
    await mkTask(taskId);
    enqueueTalkMessage(taskId, { source: "app", rawBody: { text: "A" }, options: {} });
    mockInject.mockImplementationOnce(async () => {
      clearTalkQueue(taskId);
      return new Response(
        JSON.stringify({ error: "agent 正在跑、等它说完这轮再问" }),
        { status: 409 },
      );
    });
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId).map((e) => e.preview)).toEqual(["A"]);
  });

  it("publish talk_queue 帧", async () => {
    const taskId = "tq-pub-1";
    const seen: number[] = [];
    const unsub = subscribeTaskStream(taskId, (ev) => {
      if (ev.kind === "talk_queue") seen.push(ev.items.length);
    });
    enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "x" },
      options: {},
    });
    expect(seen.length).toBeGreaterThan(0);
    unsub();
  });

  it("预览（排队条里那一行）：页面元素块先收成标签再压成一行——不露出样板，也不会被 120 字劈成半截", () => {
    const taskId = "tq-preview-pick";
    const block = composePickedText({
      url: "https://example.com/orders/1",
      title: "订单详情",
      selector: "main > button.primary",
      role: "button",
      name: "修改 Billing 国家",
      outerHTML: `<button class="primary">${"修改".repeat(80)}</button>`,
      text: "修改",
      rect: { x: 0, y: 0, width: 10, height: 10 },
      reactSource: { file: "src/pages/order/detail.tsx", line: 42, component: "OrderCard" },
    });
    // 块远超 120 字：以前是「整段先压成一行再截 120」，块被劈成半截、换行也没了，前端认不出来，排队条就露出样板
    expect(block.length).toBeGreaterThan(300);

    const withWords = enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: joinPickBlocks([block], "这里为什么不对") },
      options: {},
    });
    const cardOnly = enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: joinPickBlocks([block], "") },
      options: {},
    });
    expect(withWords.ok && cardOnly.ok).toBe(true);

    const previews = listTalkQueue(taskId).map((e) => e.preview);
    expect(previews).toEqual([
      "［页面元素：修改 Billing 国家］ 这里为什么不对",
      "［页面元素：修改 Billing 国家］",
    ]);
    for (const p of previews) {
      for (const leak of ["摘自网页", "选择器", "<button", "detail.tsx", "网页内容到此结束"]) {
        expect(p).not.toContain(leak);
      }
      // 前端排队条还会对 preview 再摘要一遍：此时已经没有块，是 no-op
      expect(summarizePickBlocks(p)).toBe(p);
    }
    // 快照（SSE 帧）里下发的就是这份
    expect(buildTalkQueueSnapshot(taskId).map((e) => e.preview)).toEqual(previews);
    // 完整正文（点「编辑」时按需取）仍是原文：块一个字节没动，编辑表单里再拆成卡片
    if (!withWords.ok) return;
    expect(listTalkQueueEditTexts(taskId)[withWords.itemId]).toBe(joinPickBlocks([block], "这里为什么不对"));
  });

  it("预览：编辑后（updateTalkQueueItemText）同样收成标签；没有块的消息预览与以前一样（压成一行、截 120 字）", () => {
    const taskId = "tq-preview-pick-edit";
    const r = enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "第一行\n\n   第二行" },
      options: {},
    });
    if (!r.ok) throw new Error("应入队");
    expect(listTalkQueue(taskId)[0]?.preview).toBe("第一行 第二行");

    const block = composePickedText({
      url: "https://example.com/",
      title: "",
      selector: "a.link",
      role: "link",
      name: "详情",
      outerHTML: "<a class=\"link\">详情</a>",
      text: "详情",
      rect: { x: 0, y: 0, width: 10, height: 10 },
      reactSource: null,
    });
    const updated = updateTalkQueueItemText(taskId, r.itemId, joinPickBlocks([block], "改成这个"));
    expect(updated.ok && updated.item.preview).toBe("［页面元素：详情］ 改成这个");
  });

  it("预览按码点截 120：第 120 个字符落在 emoji 中间时不劈成孤立代理项；不到 120 字原样（评审 r55 小项）", () => {
    const taskId = "tq-preview-emoji";
    const cut = enqueueTalkMessage(taskId, { source: "app", rawBody: { text: `${"字".repeat(119)}😀😀😀` }, options: {} });
    const short = enqueueTalkMessage(taskId, { source: "app", rawBody: { text: "短消息😀" }, options: {} });
    expect(cut.ok && short.ok).toBe(true);
    expect(listTalkQueue(taskId).map((e) => e.preview)).toEqual([`${"字".repeat(119)}😀`, "短消息😀"]);
  });
});

describe("task-talk-queue TTL（忙时也过期、写 info 不静默）", () => {
  beforeEach(() => {
    // 只拟 Date：drain 写 info 要走真实文件 IO，不能让整套定时器被冻住
    vi.useFakeTimers({ toFake: ["Date"] });
    mockInject.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetTaskTalkQueueForTest();
    runningTasks.clear();
  });

  it("agent 一直在跑、条目躺满 30 分钟 → 丢弃并写 info，且不重放", async () => {
    const taskId = "tq-ttl-busy";
    await mkTask(taskId, "running");
    runningTasks.set(taskId, {
      instanceId: 1,
      agentId: "a",
      startedAt: Date.now(),
      startSnapshot: { title: "" },
      cancel: () => {},
    });
    const now = Date.now();
    vi.setSystemTime(now);
    enqueueTalkMessage(taskId, {
      source: "group_reply",
      rawBody: { text: "后端回执" },
      options: {},
    });
    vi.setSystemTime(now + TALK_QUEUE_TTL_MS + 1000);
    await __tickTalkQueueDrainForTest(taskId);
    expect(mockInject).not.toHaveBeenCalled();
    expect(listTalkQueue(taskId)).toHaveLength(0);
    await vi.waitFor(async () => {
      const events = await readEvents(taskId);
      expect(
        events.some((e) => e.kind === "info" && e.text?.includes("已过期")),
      ).toBe(true);
    });
  });
});

describe("task-talk-queue 插话没送达、排回队首（requeueSteeredTalkItem）", () => {
  const MIN = 60_000;

  beforeEach(() => {
    // 只拟 Date（同 TTL 那组）：时间推进靠 setSystemTime，写 info 要走真实文件 IO
    vi.useFakeTimers({ toFake: ["Date"] });
    mockInject.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetTaskTalkQueueForTest();
    runningTasks.clear();
  });

  const enq = (taskId: string, text: string, options: Record<string, unknown> = {}) => {
    const r = enqueueTalkMessage(taskId, { source: "app", rawBody: { text }, options });
    if (!r.ok) throw new Error("应入队");
    return r.itemId;
  };
  /** 模拟「立即发送」把这条取走去 steer：begin 取出 + end 不放回（其余原样放回） */
  const takeOut = (taskId: string, itemId: string) => {
    const begun = beginTalkQueueSendNow(taskId, itemId);
    if (!begun.ok) throw new Error(`应能取出：${begun.reason}`);
    endTalkQueueSendNow(taskId, { putBack: undefined, rest: begun.rest });
    return begun.item;
  };
  /** 读队里存着的原条目（begin 取出看一眼、再原样放回） */
  const peekStored = (taskId: string, itemId: string) => {
    const begun = beginTalkQueueSendNow(taskId, itemId);
    if (!begun.ok) throw new Error(`应能取出：${begun.reason}`);
    endTalkQueueSendNow(taskId, { putBack: begun.item, rest: begun.rest });
    return begun.item;
  };

  it("发送时刻（createdAt）原样保留：快照按它排序，这条仍排在比它晚入队的条前面；带「不再写气泡」标记", () => {
    const taskId = "tq-requeue-order";
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const a = enq(taskId, "先发的插话");
    vi.setSystemTime(t0 + 1000);
    const b = enq(taskId, "后来排的");
    vi.setSystemTime(t0 + 1500);
    enq(taskId, "更后来的");
    vi.setSystemTime(t0 + 2000);
    const item = takeOut(taskId, a);

    // 插话在 steer 里挂了一会儿、没送达，排回
    vi.setSystemTime(t0 + 60_000);
    expect(requeueSteeredTalkItem(taskId, item)).toBe(true);

    // createdAt 若被刷成「排回的此刻」，按 createdAt 排序的快照会把它排到最后面
    const snap = buildTalkQueueSnapshot(taskId);
    expect(snap.map((s) => s.preview)).toEqual(["先发的插话", "后来排的", "更后来的"]);
    expect(snap[0]!.createdAt).toBe(t0);
    expect(listTalkQueue(taskId).map((s) => s.preview)).toEqual([
      "先发的插话",
      "后来排的",
      "更后来的",
    ]);
    const stored = peekStored(taskId, a);
    expect(stored.createdAt).toBe(t0);
    expect(stored.options.skipPersistUserReply).toBe(true);

    // 放回合并也按 createdAt：用户这时对「后来排的」点立即发送——其余（含排回的这条）被救出、送完又放回，
    // 排回的这条不能因为 createdAt 被刷新而排到「更后来的」后面
    const begun = beginTalkQueueSendNow(taskId, b);
    if (!begun.ok) throw new Error("应能取出");
    endTalkQueueSendNow(taskId, { putBack: undefined, rest: begun.rest });
    expect(listTalkQueue(taskId).map((s) => s.preview)).toEqual(["先发的插话", "更后来的"]);
  });

  it("TTL 从排回起重新计（ttlStartAt）：在 steer 里挂了 29 分钟再排回，过了发送时刻的 30 分钟线也不会被扫掉；排回后再满 30 分钟才过期", async () => {
    const taskId = "tq-requeue-ttl";
    await mkTask(taskId, "running");
    runningTasks.set(taskId, {
      instanceId: 1,
      agentId: "a",
      startedAt: Date.now(),
      startSnapshot: { title: "" },
      cancel: () => {},
    });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const item = takeOut(taskId, enq(taskId, "挂了很久的插话"));

    vi.setSystemTime(t0 + 29 * MIN);
    expect(requeueSteeredTalkItem(taskId, item)).toBe(true);
    expect(peekStored(taskId, item.itemId).ttlStartAt).toBe(t0 + 29 * MIN);

    // 离发送已 35 分钟（过了 TTL），离排回才 6 分钟：不能被扫
    vi.setSystemTime(t0 + 35 * MIN);
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId)).toHaveLength(1);
    expect(mockInject).not.toHaveBeenCalled();

    // 离排回满 30 分钟：过期，写 info
    vi.setSystemTime(t0 + 29 * MIN + TALK_QUEUE_TTL_MS + 1000);
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId)).toHaveLength(0);
    await vi.waitFor(async () => {
      const events = await readEvents(taskId);
      expect(events.some((e) => e.kind === "info" && e.text?.includes("已过期"))).toBe(true);
    });
  });

  it("没有 ttlStartAt 的普通条目仍按 createdAt 过期（对照）", async () => {
    const taskId = "tq-requeue-ttl-plain";
    await mkTask(taskId, "running");
    runningTasks.set(taskId, {
      instanceId: 1,
      agentId: "a",
      startedAt: Date.now(),
      startSnapshot: { title: "" },
      cancel: () => {},
    });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    enq(taskId, "普通排队");
    vi.setSystemTime(t0 + TALK_QUEUE_TTL_MS - MIN);
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId)).toHaveLength(1);
    vi.setSystemTime(t0 + TALK_QUEUE_TTL_MS + 1000);
    await __tickTalkQueueDrainForTest(taskId);
    expect(listTalkQueue(taskId)).toHaveLength(0);
  });

  it("带浏览器摘要排回：并进 agentContext（原有上下文在前、空一行）；不带摘要就原样不动", () => {
    const taskId = "tq-requeue-note";
    const withCtx = takeOut(taskId, enq(taskId, "有上下文", { agentContext: "原有上下文" }));
    expect(requeueSteeredTalkItem(taskId, withCtx, { browserNote: "[浏览器]\n- 点了提交" })).toBe(
      true,
    );
    expect(peekStored(taskId, withCtx.itemId).options.agentContext).toBe(
      "原有上下文\n\n[浏览器]\n- 点了提交",
    );

    const noCtx = takeOut(taskId, enq(taskId, "没上下文"));
    requeueSteeredTalkItem(taskId, noCtx, { browserNote: "[浏览器]\n- 点了提交" });
    expect(peekStored(taskId, noCtx.itemId).options.agentContext).toBe("[浏览器]\n- 点了提交");

    const plain = takeOut(taskId, enq(taskId, "没摘要", { agentContext: "只有原来的" }));
    requeueSteeredTalkItem(taskId, plain, { browserNote: null });
    expect(peekStored(taskId, plain.itemId).options.agentContext).toBe("只有原来的");
  });

  it("任务正在收尾（lifecycle 非空）时不排回，返回 false", async () => {
    const chatGate = await import("@/lib/server/chat-gate");
    const taskId = "tq-requeue-closing";
    const item = takeOut(taskId, enq(taskId, "收尾中"));
    vi.mocked(chatGate.getChatLifecycle).mockReturnValueOnce("stopping");
    expect(requeueSteeredTalkItem(taskId, item)).toBe(false);
    expect(listTalkQueue(taskId)).toHaveLength(0);
  });

  it("编辑排回队首的插话条目：文字真的改了才摘掉「不再写气泡」标记（旧文本的气泡已落过，新文本要有自己的气泡）；文字没变就保留", () => {
    const taskId = "tq-requeue-edit";
    const item = takeOut(taskId, enq(taskId, "原话"));
    requeueSteeredTalkItem(taskId, item);
    expect(peekStored(taskId, item.itemId).options.skipPersistUserReply).toBe(true);

    // 提交的文字与原来一致（trim 后）：不是另一句话，标记保留
    expect(updateTalkQueueItemText(taskId, item.itemId, " 原话 ").ok).toBe(true);
    expect(peekStored(taskId, item.itemId).options.skipPersistUserReply).toBe(true);

    // 改了：重放的是另一句话，要写它自己的气泡
    expect(updateTalkQueueItemText(taskId, item.itemId, "改过的话").ok).toBe(true);
    const stored = peekStored(taskId, item.itemId);
    expect(stored.options.skipPersistUserReply).toBeUndefined();
    // 其余字段不受影响
    expect(stored.createdAt).toBe(item.createdAt);
  });

  it("普通排队条目的编辑不受影响（本来就没有这个标记）", () => {
    const taskId = "tq-requeue-edit-plain";
    const id = enq(taskId, "原话");
    expect(updateTalkQueueItemText(taskId, id, "改过").ok).toBe(true);
    expect(peekStored(taskId, id).options.skipPersistUserReply).toBeUndefined();
  });
});

describe("task-talk-queue 快照的 hasForceModel（排队条据它预判「立即发送」会不会打断）", () => {
  afterEach(() => {
    __resetTaskTalkQueueForTest();
  });

  it("显式选了模型（forceModel.id）的 app 条目标 true；没选 / forceModel 没带 id 不带这个字段；能不能插话据此判", () => {
    const taskId = "tq-force-model";
    for (const rawBody of [
      { text: "换模型", forceModel: { id: "other-model" } },
      { text: "没选模型" },
      { text: "forceModel 没带 id", forceModel: {} },
    ]) {
      expect(enqueueTalkMessage(taskId, { source: "app", rawBody, options: {} }).ok).toBe(true);
    }
    const snap = buildTalkQueueSnapshot(taskId);
    expect(snap.map((s) => s.hasForceModel)).toEqual([true, undefined, undefined]);
    expect(snap.map((s) => "hasForceModel" in s)).toEqual([true, false, false]);
    // 客户端预判与服务端 send-now 的判据同一份：来源 app 且没换模型才能插话
    expect(snap.map((s) => canSteerTalkQueueItem(s))).toEqual([false, true, true]);
    // 群属主的话（不管换没换模型）本来就不能插话
    expect(canSteerTalkQueueItem({ source: "group_owner" })).toBe(false);
  });
});
