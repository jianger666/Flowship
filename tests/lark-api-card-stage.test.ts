/**
 * lark-api：往群里发一张卡 = 两步（建卡实体 → 发消息），两步各自的失败要分得清（第 40 轮评审 P3-2）。
 *
 * 提测 @ 的防重占位要知道「这条错抛出来时，消息有没有可能已经落群」：建卡一步只产出 card_id、不往任何群里落消息，它失败 = 一定没发；
 * 发消息一步失败（超时 / 回包丢了 / 缺 message_id）才是结果不明。`sendInteractiveCardToChat` 用 `isCardCreateStageError` 把前一种标出来，
 * `shareToRequirementGroup` 据此给抛出的错标 `maybeDelivered`（整条链的用例在 feishu-group.test.ts / group-tester-notify-issues.test.ts）。
 *
 * 本文件只盯 lark-api 这一层：用假 lark-cli（tests/helpers/fake-lark-card-cli.ts）驱动真的 `runLark`，钉死——
 * 记号只打在「建卡那一步」抛的错上；发消息那一步的错不打；记号不往错误对象上挂字段（`LarkApiError` 的形状不变）；
 * 也不外溢到 `createCardEntity` 的其它调用方（card-stream 的流式卡直接调它，不经过 sendInteractiveCardToChat）。
 * 第 41 轮评审（b）补了「lark-cli 起不来」（spawn ENOENT / EACCES）：建卡那一步起不来 = 带记号；发消息那一步起不来 = **不**带记号（保守，见下面的用例说明）。
 * 全程不起真子进程、不联网。
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  __setLarkPlatformForTest,
  createCardEntity,
  isCardCreateStageError,
  sendInteractiveCardToChat,
} from "@/lib/server/feishu-bridge/lark-api";
import { LARK_ARGV_TOO_LONG_CODE, LarkApiError } from "@/lib/server/feishu-bridge/types";

import { type CardCliReply, type FakeCardCli, installFakeCardCli, type SpawnErrorCode } from "./helpers/fake-lark-card-cli";

let cli: FakeCardCli | undefined;
afterEach(() => {
  cli?.restore();
  cli = undefined;
});

const CARD = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "hi" }] } };

const caught = (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);

describe("sendInteractiveCardToChat：两步都成功", () => {
  it("先建卡再发消息，返回 message_id + card_id", async () => {
    cli = await installFakeCardCli();
    const r = await sendInteractiveCardToChat("oc_exist", CARD);
    expect(r).toMatchObject({ chat_id: "oc_exist", message_id: "om_fake_1", card_id: "card_fake_1" });
    expect(cli.calls).toEqual(["create", "send"]);
  });
});

describe("sendInteractiveCardToChat：建卡那一步抛的错带阶段记号（一定没发出去）", () => {
  it.each<[string, CardCliReply]>([
    ["lark-cli 超时被杀", { kind: "killed" }],
    ["飞书拒收卡片（200860 卡片内容超限）", { kind: "reject", error: { code: 200860, message: "card content exceeds limit" } }],
    ["飞书拒收：权限不足", { kind: "reject", error: { code: 99991672, message: "Access denied", permission_violations: [{ subject: "cardkit:card:write" }] } }],
    ["建卡「成功」但回包缺 card_id", { kind: "ok", data: {} }],
  ])("%s → isCardCreateStageError === true，发消息那一步根本没发生", async (_label, reply) => {
    cli = await installFakeCardCli({ create: [reply] });
    const err = await caught(sendInteractiveCardToChat("oc_exist", CARD));
    expect(err).toBeInstanceOf(LarkApiError);
    expect(isCardCreateStageError(err)).toBe(true);
    expect(cli.calls).toEqual(["create"]);
  });

  it("win32 命令行预检拒收（ARGV_TOO_LONG）也是建卡那一步抛的：带记号，且 lark-cli 连起都没起", async () => {
    cli = await installFakeCardCli();
    __setLarkPlatformForTest("win32");
    const hugeCard = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "字".repeat(40_000) }] } };
    const err = await caught(sendInteractiveCardToChat("oc_exist", hugeCard));
    expect(err).toBeInstanceOf(LarkApiError);
    expect((err as LarkApiError).code).toBe(LARK_ARGV_TOO_LONG_CODE);
    expect(isCardCreateStageError(err)).toBe(true);
    expect(cli.calls).toEqual([]);
  });
});

describe("sendInteractiveCardToChat：发消息那一步抛的错不带记号（结果不明，保守）", () => {
  it.each<[string, CardCliReply]>([
    ["lark-cli 超时（回执丢了）", { kind: "killed" }],
    ["发成功但回包缺 message_id", { kind: "ok", data: { chat_id: "oc_exist" } }],
    // 连「被飞书明确拒收」的也不在这一层打记号：阶段记号只说「建卡那一步」，拒收码的判断在 shareToRequirementGroup 里按码做
    ["飞书拒收：bot 不在群（230002）", { kind: "reject", error: { code: 230002, message: "The bot can not be outside the group" } }],
  ])("%s → isCardCreateStageError === false；建卡那一步已经成功", async (_label, reply) => {
    cli = await installFakeCardCli({ send: [reply] });
    const err = await caught(sendInteractiveCardToChat("oc_exist", CARD));
    expect(err).toBeInstanceOf(LarkApiError);
    expect(isCardCreateStageError(err)).toBe(false);
    expect(cli.calls).toEqual(["create", "send"]);
  });
});

// 第 41 轮评审（b）：lark-cli 不存在 / 没有执行权限——进程根本没起来，是「出错在哪一步」最干净的一种。
// 夹具造的错取自 Node 22 对不存在 / 无执行权限的二进制的实测形状（message `spawn <bin> ENOENT`、code 是字符串、stdout / stderr 空串、没有 killed）。
describe("lark-cli 起不来（spawn ENOENT / EACCES）：按「出在哪一步」分", () => {
  const SPAWN_CASES: Array<[string, SpawnErrorCode]> = [
    ["二进制不存在", "ENOENT"],
    ["没有执行权限", "EACCES"],
  ];

  it.each(SPAWN_CASES)("建卡那一步：%s（spawn %s）→ 带阶段记号（建卡不落消息，进程都没起来）；不当瞬时错误重试", async (_label, code) => {
    cli = await installFakeCardCli({ create: [{ kind: "spawn_error", code }] });
    const err = await caught(sendInteractiveCardToChat("oc_exist", CARD));
    expect(err).toBeInstanceOf(LarkApiError);
    expect((err as LarkApiError).code).toBe(code);
    expect((err as LarkApiError).message).toMatch(new RegExp(`^spawn .*${code}$`));
    expect(isCardCreateStageError(err)).toBe(true);
    // 只试了一次：ENOENT / EACCES 不是瞬时传输错误，重试不会好（也没必要在队列里多占几轮）；发消息那一步根本没发生
    expect(cli.calls).toEqual(["create"]);
  });

  // 保守：spawn 起不来在道理上**能**证明「这一步没发出」（进程没起来、请求没出门），但这里不放宽成「一定没发」——
  // 发消息这一步前一刻建卡刚用同一个二进制成功过，它突然 ENOENT / EACCES 说明环境在被改动（二进制刚被删 / 换），我们对这一步没有任何可靠的「没发」证据；
  // 要放宽得先有真机样例与明确的判据。所以与超时 / 缺 message_id 同一口径：不带记号 = 结果不明。
  it.each(SPAWN_CASES)("发消息那一步：%s（spawn %s）→ 不带记号（保守，不放宽成「一定没发」）；建卡那一步已经成功", async (_label, code) => {
    cli = await installFakeCardCli({ send: [{ kind: "spawn_error", code }] });
    const err = await caught(sendInteractiveCardToChat("oc_exist", CARD));
    expect(err).toBeInstanceOf(LarkApiError);
    expect((err as LarkApiError).code).toBe(code);
    expect(isCardCreateStageError(err)).toBe(false);
    expect(cli.calls).toEqual(["create", "send"]);
    // 接住的确实是「发往这个群的 interactive 消息、按建卡拿到的 card_id」——不是别的命令；全程只有假夹具（没起任何真进程）
    const sendArgs = cli.invocations[1]!.args;
    expect(sendArgs).toEqual(expect.arrayContaining(["--chat-id", "oc_exist", "--msg-type", "interactive"]));
    expect(sendArgs[sendArgs.indexOf("--content") + 1]).toContain("card_fake_1");
  });
});

describe("红线自检：没装假夹具时绝不会起真 lark-cli", () => {
  // 默认 exec 在 vitest 下是 deny 闸（lark-api 的 `denyRealExec`）：漏装夹具只会立刻炸、报清是哪条命令，不会真 spawn / 打飞书。
  // 真机冒烟（FEISHU_BRIDGE_LIVE=1）会豁免这道闸——那时这条用例若照跑就是真起 lark-cli，所以显式跳过。
  it.skipIf(process.env.FEISHU_BRIDGE_LIVE === "1")("夹具 restore 之后再调 lark-api：被 deny 闸拦下，错误里点名命令", async () => {
    const installed = await installFakeCardCli();
    installed.restore();
    const err = await caught(createCardEntity(CARD));
    expect(err).toBeInstanceOf(LarkApiError);
    expect((err as LarkApiError).message).toContain("单测禁止真起 lark-cli 子进程");
    expect((err as LarkApiError).message).toContain("api POST /open-apis/cardkit/v1/cards");
    // 夹具已卸、没有任何一次调用走到它
    expect(installed.calls).toEqual([]);
  });
});

describe("阶段记号的边界", () => {
  it("不往错误对象上挂字段：与直接调 createCardEntity 抛的同一类错，自有属性完全一致", async () => {
    cli = await installFakeCardCli({ create: [{ kind: "killed" }, { kind: "killed" }] });
    const viaStage = (await caught(sendInteractiveCardToChat("oc_exist", CARD))) as LarkApiError;
    const direct = (await caught(createCardEntity(CARD))) as LarkApiError;
    expect(viaStage).toBeInstanceOf(LarkApiError);
    expect(Object.getOwnPropertyNames(viaStage).sort()).toEqual(Object.getOwnPropertyNames(direct).sort());
    expect(viaStage.message).toBe(direct.message);
    expect(viaStage.code).toBe(direct.code);
  });

  it("不外溢：直接调 createCardEntity（card-stream 的流式卡走这条）抛的错不带记号——记号只属于 sendInteractiveCardToChat 内部的建卡那一步", async () => {
    cli = await installFakeCardCli({ create: [{ kind: "killed" }] });
    const err = await caught(createCardEntity(CARD));
    expect(err).toBeInstanceOf(LarkApiError);
    expect(isCardCreateStageError(err)).toBe(false);
  });

  it("记号跟着错误对象走、不是全局状态：同一进程里先后两次发卡各判各的", async () => {
    cli = await installFakeCardCli({ create: [{ kind: "killed" }], send: [{ kind: "killed" }] });
    const first = await caught(sendInteractiveCardToChat("oc_exist", CARD)); // 建卡就超时
    const second = await caught(sendInteractiveCardToChat("oc_exist", CARD)); // 建卡成功、发消息超时
    expect(isCardCreateStageError(first)).toBe(true);
    expect(isCardCreateStageError(second)).toBe(false);
    // 第一个错先前打过记号，后面的调用不该把它洗掉
    expect(isCardCreateStageError(first)).toBe(true);
  });

  it("不是对象的东西 / 没登记过的错一律 false，不抛", () => {
    for (const v of [undefined, null, "boom", 42, {}, new Error("x"), new LarkApiError("y")]) {
      expect(isCardCreateStageError(v)).toBe(false);
    }
  });
});
