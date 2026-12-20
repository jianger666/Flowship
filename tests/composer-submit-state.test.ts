/**
 * 对话输入条（chat / task 共用）「回车之后」的状态收口（第三轮 review D7-03 / R5-01 / R3-02）
 *
 * - D7-03：chat 空闲首发，回车 → 服务端受理（热 1.3–2.7s / 冷 4.5–6.7s）整段，编辑器整体灰掉（粘贴 / 拖图短路），
 *   与第二轮 V5-01「提交中编辑器不锁」相反；发送键也没有「发送中」的表达。
 *   → 编辑器不再有「能不能输入」这个开关（useConversationComposer 不给 useRichInput 传 disabled，
 *     见 tests/use-conversation-composer.test.ts；防双发靠提交闩锁 + 发送键 disabled），发送键转圈、提示「发送中」。
 * - R5-01：失败恢复整体覆盖，飞行中敲的下一句 / 贴的图 / 路径被快照吞掉 → 复用合并规则；
 *   受理后的自动聚焦会抢走用户正选着的上一条 AI 回复 → 有非空选区不聚焦。
 * - R3-02：「有后台子代理」被算成 composer 整套运行态（转圈 / 发送键变「排队发送」/ 附件按钮消失）。
 *   → 单独的 stopOnly：只多出停止键，其余不动。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  shouldShowComposerRunning,
  shouldShowComposerStopOnly,
} from "@/lib/chat-pending-display";
import { deriveComposerActions } from "@/lib/composer-actions";
import {
  hasNonEmptySelection,
  shouldAutoFocusComposer,
} from "@/lib/composer-refocus";
import { composePickedText } from "@/components/browser/pick-compose";
import type { PickedElement } from "@/lib/browser-bridge-types";
import { runOptimisticSubmit, type PendingUploadImage } from "@/lib/optimistic-submit";
import { buildRichInputPayload, type RichInputPayload } from "@/lib/rich-input-payload";
import { restoreDraftMerged } from "@/lib/talk-draft-merge";

const source = (rel: string) =>
  readFileSync(path.resolve(import.meta.dirname, "..", rel), "utf-8");

describe("shouldShowComposerRunning / shouldShowComposerStopOnly（R3-02）", () => {
  it("只有后台子代理：不再算 composer 运行态（不转圈、发送键不变「排队发送」、附件按钮不消失）", () => {
    expect(
      shouldShowComposerRunning({ isRunning: false, submitting: false, awaitingAsk: false }),
    ).toBe(false);
  });

  it("运行态仍由 run 进行中 / 提交飞行决定，待答提问时不画", () => {
    expect(shouldShowComposerRunning({ isRunning: true, submitting: false, awaitingAsk: false })).toBe(true);
    expect(shouldShowComposerRunning({ isRunning: false, submitting: true, awaitingAsk: false })).toBe(true);
    expect(shouldShowComposerRunning({ isRunning: true, submitting: true, awaitingAsk: true })).toBe(false);
  });

  it("stopOnly：主 AI 空闲、后台子代理还在跑 → 只多一个停止键", () => {
    expect(
      shouldShowComposerStopOnly({
        isRunning: false,
        submitting: false,
        awaitingAsk: false,
        backgroundSubagentCount: 2,
      }),
    ).toBe(true);
  });

  it("stopOnly 不与完整运行态叠加（运行态自带停止键）；无后台子代理 / 待答提问时都不出", () => {
    const idle = { isRunning: false, submitting: false, awaitingAsk: false };
    expect(shouldShowComposerStopOnly({ ...idle, isRunning: true, backgroundSubagentCount: 1 })).toBe(false);
    expect(shouldShowComposerStopOnly({ ...idle, submitting: true, backgroundSubagentCount: 1 })).toBe(false);
    expect(shouldShowComposerStopOnly({ ...idle, backgroundSubagentCount: 0 })).toBe(false);
    expect(shouldShowComposerStopOnly({ ...idle, awaitingAsk: true, backgroundSubagentCount: 1 })).toBe(false);
    expect(shouldShowComposerStopOnly({ ...idle })).toBe(false);
  });
});

describe("deriveComposerActions：右侧动作组", () => {
  const act = (o: Partial<Parameters<typeof deriveComposerActions>[0]> = {}) =>
    deriveComposerActions({
      running: false,
      stopOnly: false,
      submitting: false,
      allowQueueWhileRunning: false,
      ...o,
    });

  it("常态：只有「发送」，附件按钮在", () => {
    expect(act()).toEqual({
      showAttach: true,
      runSpinner: false,
      stopButton: false,
      send: { label: "发送", spinning: false, tip: "发送" },
    });
  });

  it("常态提交飞行：发送键转圈、提示「发送中」，附件按钮不动（D7-03）", () => {
    expect(act({ submitting: true })).toEqual({
      showAttach: true,
      runSpinner: false,
      stopButton: false,
      send: { label: "发送", spinning: true, tip: "发送中" },
    });
  });

  it("运行态（chat 可排队）：左侧转圈 + 停止 + 「排队发送」，附件让位", () => {
    expect(act({ running: true, allowQueueWhileRunning: true })).toEqual({
      showAttach: false,
      runSpinner: true,
      stopButton: true,
      send: { label: "排队发送", spinning: false, tip: "排队发送" },
    });
  });

  it("运行态里提交飞行：只留一个转圈——转圈挪到发送键上并提示「发送中」", () => {
    expect(act({ running: true, submitting: true, allowQueueWhileRunning: true })).toEqual({
      showAttach: false,
      runSpinner: false,
      stopButton: true,
      send: { label: "排队发送", spinning: true, tip: "发送中" },
    });
  });

  it("运行态不能排队：没有发送键，左侧转圈保留（没有别处可转）", () => {
    expect(act({ running: true, submitting: true, allowQueueWhileRunning: false })).toEqual({
      showAttach: false,
      runSpinner: true,
      stopButton: true,
      send: null,
    });
  });

  it("stopOnly（R3-02）：只多出停止键，发送键 / 附件 / 转圈语义与常态完全一致", () => {
    const normal = act();
    const stopOnly = act({ stopOnly: true });
    expect(stopOnly).toEqual({ ...normal, stopButton: true });
    // 提交飞行时发送键照常转圈
    expect(act({ stopOnly: true, submitting: true }).send).toEqual({
      label: "发送",
      spinning: true,
      tip: "发送中",
    });
  });
});

describe("restoreDraftMerged（R5-01）：chat 失败恢复不覆盖飞行中新敲的内容", () => {
  const img = (data: string): PendingUploadImage => ({
    id: `i_${data}`,
    file: new File([], `${data}.png`, { type: "image/png" }),
    dataUrl: `data:image/png;base64,${data}`,
    data,
    mimeType: "image/png",
  });

  /** 模拟 chat 输入岛：编辑器内容 / 路径 / 图片三份状态 + 与 useConversationComposer.handleSubmit 相同的 runOptimisticSubmit 接线 */
  const makeComposer = (init: { text: string; paths: string[]; images: PendingUploadImage[] }) => {
    const state = { ...init };
    const payload = (): RichInputPayload => ({
      text: state.text,
      images: state.images.map((i) => ({
        data: i.data,
        mimeType: i.mimeType,
        filename: i.file.name,
      })),
      attachments: [...state.paths],
      skillRefs: [],
    });
    const reset = () => {
      state.text = "";
      state.paths = [];
      state.images = [];
    };
    const restore = (p: RichInputPayload) =>
      restoreDraftMerged(p, {
        setValue: (updater) => {
          state.text = updater(state.text);
        },
        currentPaths: () => state.paths,
        currentImages: () => state.images,
        replacePaths: (paths) => {
          state.paths = paths;
        },
        replaceImages: (images) => {
          state.images = images;
        },
        maxPaths: 3,
        maxImages: 3,
      });
    return { state, payload, reset, restore };
  };

  it("失败：原文放前、飞行中新敲的接后；路径 / 图片合并去重，一个都不丢", async () => {
    const c = makeComposer({ text: "第一句", paths: ["/a"], images: [img("AAA")] });
    const snap = c.payload();
    let fail!: (e: Error) => void;
    const done = runOptimisticSubmit({
      payload: snap,
      reset: c.reset,
      restore: c.restore,
      send: () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    });
    // POST 飞行期间（编辑器不锁）：用户敲了下一句、贴了新图、又拖了一个文件
    expect(c.state.text).toBe("");
    c.state.text = "第二句";
    c.state.paths = ["/b"];
    c.state.images = [img("BBB")];
    fail(new Error("网络断了"));
    const out = await done;
    expect(out.ok).toBe(false);
    expect(c.state.text).toBe("第一句\n第二句");
    expect(c.state.paths).toEqual(["/a", "/b"]);
    expect(c.state.images.map((i) => i.data)).toEqual(["AAA", "BBB"]);
  });

  it("飞行中没敲新内容：恢复就是原样（与旧写法同结果）", async () => {
    const c = makeComposer({ text: "只有这一句", paths: ["/a"], images: [img("AAA")] });
    const out = await runOptimisticSubmit({
      payload: c.payload(),
      reset: c.reset,
      restore: c.restore,
      send: async () => {
        throw new Error("boom");
      },
    });
    expect(out.ok).toBe(false);
    expect(c.state.text).toBe("只有这一句");
    expect(c.state.paths).toEqual(["/a"]);
    expect(c.state.images.map((i) => i.data)).toEqual(["AAA"]);
  });

  it("恢复项与飞行中新附项合并超上限时：全部去重保留不丢弃（由下次提交前校验提示用户移除，#6）", () => {
    const c = makeComposer({ text: "x", paths: ["/a", "/b"], images: [img("A1"), img("A2")] });
    const snap = c.payload();
    c.reset();
    c.state.paths = ["/c", "/d"];
    c.state.images = [img("B1"), img("B2")];
    c.restore(snap);
    expect(c.state.paths).toEqual(["/a", "/b", "/c", "/d"]);
    expect(c.state.images.map((i) => i.data)).toEqual(["A1", "A2", "B1", "B2"]);
  });

  it("两边内容一样（连按两次）不重复拼接", () => {
    const c = makeComposer({ text: "同一句", paths: [], images: [] });
    const snap = c.payload();
    c.reset();
    c.state.text = "同一句";
    c.restore(snap);
    expect(c.state.text).toBe("同一句");
  });
});

describe("restoreDraftMerged × 页面元素卡片：失败恢复把块认回成卡片，不摊进输入框", () => {
  const pickedEl = (name: string): PickedElement => ({
    url: "https://example.com/orders/1",
    title: "订单详情",
    selector: "main > button.primary",
    role: "button",
    name,
    outerHTML: "<button>修改</button>",
    text: "修改",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    reactSource: null,
  });
  const blockOf = (name: string): string => composePickedText(pickedEl(name));

  /** 带卡片能力的输入条：与 useConversationComposer.handleSubmit 同样的 buildRichInputPayload → runOptimisticSubmit 接线 */
  const makeComposer = (init: { text: string; picks: string[] }) => {
    const state = { text: init.text, picks: [...init.picks] };
    const payload = (): RichInputPayload =>
      buildRichInputPayload({
        value: state.text,
        images: [],
        paths: [],
        picks: state.picks,
        skillRefs: [],
      }).payload;
    const reset = () => {
      state.text = "";
      state.picks = [];
    };
    const restore = (p: RichInputPayload) =>
      restoreDraftMerged(p, {
        setValue: (updater) => {
          state.text = updater(state.text);
        },
        currentPaths: () => [],
        currentImages: () => [],
        replacePaths: () => {},
        replaceImages: () => {},
        maxPaths: 3,
        maxImages: 3,
        currentPicks: () => state.picks,
        replacePicks: (blocks) => {
          state.picks = blocks;
        },
      });
    return { state, payload, reset, restore };
  };

  it("发送文本 = 卡片原文在前、用户的话在后（与原先摊在输入框时逐字节相同）", () => {
    const a = blockOf("A");
    const c = makeComposer({ text: "  这里为什么不对  ", picks: [a] });
    expect(c.payload().text).toBe(`${a}\n\n这里为什么不对`);
  });

  it("失败：卡片回到卡片、正文回到正文；飞行中新点的卡片 / 新敲的话合并在后，一个都不丢", async () => {
    const a = blockOf("A");
    const b = blockOf("B");
    const c = makeComposer({ text: "第一句", picks: [a] });
    const snap = c.payload();
    let fail!: (e: Error) => void;
    const done = runOptimisticSubmit({
      payload: snap,
      reset: c.reset,
      restore: c.restore,
      send: () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    });
    expect(c.state).toEqual({ text: "", picks: [] });
    // POST 飞行期间：又点了一个元素、又敲了一句
    c.state.picks = [b];
    c.state.text = "第二句";
    fail(new Error("网络断了"));
    expect((await done).ok).toBe(false);
    expect(c.state.picks).toEqual([a, b]);
    expect(c.state.text).toBe("第一句\n第二句");
    expect(c.state.text).not.toContain("引用页面元素");
  });

  it("只发了卡片（没写字）失败：卡片回来、正文保持空", async () => {
    const a = blockOf("A");
    const c = makeComposer({ text: "", picks: [a] });
    const out = await runOptimisticSubmit({
      payload: c.payload(),
      reset: c.reset,
      restore: c.restore,
      send: async () => {
        throw new Error("boom");
      },
    });
    expect(out.ok).toBe(false);
    expect(c.state).toEqual({ text: "", picks: [a] });
  });

  it("飞行中又点了同一个元素：按原文去重，不出现两张一样的卡片", () => {
    const a = blockOf("A");
    const c = makeComposer({ text: "话", picks: [a] });
    const snap = c.payload();
    c.reset();
    c.state.picks = [a];
    c.restore(snap);
    expect(c.state.picks).toEqual([a]);
  });

  it("不传卡片 sinks 的输入条（没有卡片能力）：整段文本原样放回，行为与旧版一致", () => {
    const a = blockOf("A");
    let text = "";
    restoreDraftMerged(
      { text: `${a}\n\n话` },
      {
        setValue: (u) => {
          text = u(text);
        },
        currentPaths: () => [],
        currentImages: () => [],
        replacePaths: () => {},
        replaceImages: () => {},
        maxPaths: 3,
        maxImages: 3,
      },
    );
    expect(text).toBe(`${a}\n\n话`);
  });
});

describe("受理后自动聚焦避让非空选区（R5-01 ◐）", () => {
  const sel = (text: string) => ({ isCollapsed: text.length === 0, toString: () => text });

  it("hasNonEmptySelection：只有真的选着字才算", () => {
    expect(hasNonEmptySelection(sel("上一条回复里的一段"))).toBe(true);
    expect(hasNonEmptySelection(sel(""))).toBe(false);
    expect(hasNonEmptySelection(null)).toBe(false);
    expect(hasNonEmptySelection(undefined)).toBe(false);
    // 折叠的光标（isCollapsed）即使 toString 有值也不算（防御异常实现）
    expect(hasNonEmptySelection({ isCollapsed: true, toString: () => "x" })).toBe(false);
  });

  it("没有选区、焦点不在抽屉：聚焦（原有行为）", () => {
    expect(shouldAutoFocusComposer({ activeInsideSheet: false, selection: sel("") })).toBe(true);
    expect(shouldAutoFocusComposer({ activeInsideSheet: false, selection: null })).toBe(true);
  });

  it("用户正选着一段字（多半在复制上一条 AI 回复）：不抢焦点", () => {
    expect(shouldAutoFocusComposer({ activeInsideSheet: false, selection: sel("要复制的一段") })).toBe(false);
  });

  it("焦点在右侧抽屉里：照旧不抢", () => {
    expect(shouldAutoFocusComposer({ activeInsideSheet: true, selection: sel("") })).toBe(false);
  });
});

describe("接线契约（补充；行为已由上面的纯函数测试锁住）", () => {
  const composer = source("src/components/conversation-composer.tsx");
  const chatView = source("src/components/tasks/chat-view.tsx");

  it("composer：右侧动作组走 deriveComposerActions，stopOnly 单独一个 prop", () => {
    expect(composer).toMatch(/deriveComposerActions\(/);
    expect(composer).toMatch(/stopOnly\?: boolean/);
  });

  it("chat-view：不再传「正在发送、稍候」这条失活提示（编辑器不锁了，它是死代码）", () => {
    expect(chatView).not.toContain("正在发送、稍候");
  });
});
