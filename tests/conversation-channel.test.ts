/**
 * makeChatSend：chat 通道的 `send`（提交本体 + 落定后兑现 / 作废「受理前点过的停止」）。
 *
 * 之前这三行写在 ChatView 的 useMemo 里（第三十六轮 review P2-5：「chatChannel 没有任何测试」）。
 * 钉的是它对停止键的承诺：
 *  - 受理 / 未受理 / 抛错，**每一种落定都调一次 settleAfterSend**，且 send 要等它做完才 resolve
 *    （停止键的「停止中」转圈只在 settle 里复位——漏了就卡死；登记过的停止意图也只在 settle 里作废——漏了会误停下一条消息）；
 *  - 返回值原样是「是否受理」（共享层据此决定要不要把草稿放回输入框）。
 */
import { describe, expect, it, vi } from "vitest";

import { makeChatSend } from "@/lib/conversation-channel";

import { deferred } from "./helpers/deferred";

const image = { mediaType: "image/png", data: "AAAA" } as never;

describe("makeChatSend", () => {
  it("把消息的四个字段按顺序交给提交本体", async () => {
    const submit = vi.fn(async () => true);
    const send = makeChatSend({ submit, settleAfterSend: async () => {} });
    const skillRefs = [{ name: "review", absPath: "/skills/review" }];
    await send({ text: "你好", images: [image], attachments: ["/tmp/a.md"], skillRefs });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith("你好", [image], ["/tmp/a.md"], skillRefs);
  });

  it("只有文字时，其余字段原样是 undefined（不替调用方编空数组）", async () => {
    const submit = vi.fn(async () => true);
    await makeChatSend({ submit, settleAfterSend: async () => {} })({ text: "hi" });
    expect(submit).toHaveBeenCalledWith("hi", undefined, undefined, undefined);
  });

  it.each([true, false])("受理结果 %s：settleAfterSend 收到同一个值，send 原样返回它", async (accepted) => {
    const settle = vi.fn(async () => {});
    const send = makeChatSend({ submit: async () => accepted, settleAfterSend: settle });
    await expect(send({ text: "x" })).resolves.toBe(accepted);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(accepted);
  });

  it("提交落定之后才 settle，settle 做完才 resolve（停止要等这次提交落地再兑现）", async () => {
    const submitGate = deferred<boolean>();
    const settleGate = deferred<void>();
    const order: string[] = [];
    const send = makeChatSend({
      submit: async () => {
        order.push("submit:start");
        const r = await submitGate.promise;
        order.push("submit:done");
        return r;
      },
      settleAfterSend: async (a) => {
        order.push(`settle:${a}:start`);
        await settleGate.promise;
        order.push("settle:done");
      },
    });

    let resolved = false;
    const p = send({ text: "x" }).then((v) => {
      resolved = true;
      return v;
    });

    await Promise.resolve();
    expect(order).toEqual(["submit:start"]);

    submitGate.resolve(true);
    await vi.waitFor(() => expect(order).toContain("settle:true:start"));
    expect(resolved).toBe(false);

    settleGate.resolve();
    await expect(p).resolves.toBe(true);
    expect(order).toEqual(["submit:start", "submit:done", "settle:true:start", "settle:done"]);
  });

  it("提交抛错：仍然 settle(false)（作废登记过的停止意图、复位「停止中」），错误原样抛给共享层补 toast", async () => {
    const boom = new Error("网络断了");
    const settle = vi.fn(async () => {});
    const send = makeChatSend({
      submit: async () => {
        throw boom;
      },
      settleAfterSend: settle,
    });
    await expect(send({ text: "x" })).rejects.toBe(boom);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(false);
  });
});
