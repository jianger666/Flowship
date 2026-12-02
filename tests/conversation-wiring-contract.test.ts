/**
 * 对话层接线契约（AST 版；第三十六轮 review P2-5）。
 *
 * 容器（chat-view / 任务页）里「把共享层接起来」的那几行没法在 node 里渲染（页面 3000 行、依赖整套路由 / SSE），
 * 但它们的**值**写错就是回归：运行态传成裸 latch → 打开正在跑的 task 首帧画「发送」键（Q5-05）；
 * 容器漏接 / 多接某项能力 → chat 有 task 没有（或反过来）——正是这次重构要消灭的漂移。
 *
 * 以前这里是整文件文本断言（`expect(page).toContain("isRunning={live.mainRunActive}")`）：只认 JSX 写法，
 * 而真正的消费点之一是 `useTaskChannel({ isRunning: … })` 的对象字面量，换个写法 / 把同样的字串留在注释里，断言都照样绿。
 * 现在用 TypeScript AST 按「属性名 → 初始化表达式」对账：写法无关（JSX 属性 / 对象字面量 / 简写都认），注释不算。
 *
 * ⚠ 这仍是静态契约（证明「接线语句还在、值对」），不是行为证明；行为在：
 *   tests/conversation-pane-render.test.ts（Pane 整树渲染）、tests/conversation-dock-wiring.test.ts（Dock 胶水）、
 *   tests/use-stream-event-append.test.ts、tests/conversation-channel.test.ts、tests/use-reply-actions.test.ts。
 * 能力「有没有」不写死在这里，而是跟登记表走（lib/conversation-capabilities）：登记表改了、容器没跟，这里变红。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { capabilitiesOf } from "@/lib/conversation-capabilities";

const ROOT = path.resolve(__dirname, "..");
const PAGE = "src/app/tasks/[id]/page.tsx";
const CHAT_VIEW = "src/components/tasks/chat-view.tsx";
const PANE = "src/components/conversation-pane.tsx";

const parsed = new Map<string, ts.SourceFile>();
const parseFile = (rel: string): ts.SourceFile => {
  let sf = parsed.get(rel);
  if (!sf) {
    sf = ts.createSourceFile(
      rel,
      readFileSync(path.join(ROOT, rel), "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    parsed.set(rel, sf);
  }
  return sf;
};

const walk = (node: ts.Node, visit: (n: ts.Node) => void): void => {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
};

/** 属性名 → 初始化表达式文本（JSX 属性取花括号里的表达式；字符串属性取原文；简写 `{ a }` 的值就是 `a`） */
type PropMap = Map<string, string>;

const jsxPropsOf = (sf: ts.SourceFile, el: ts.JsxOpeningLikeElement): PropMap => {
  const props: PropMap = new Map();
  for (const attr of el.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attr)) {
      props.set(`...${attr.expression.getText(sf)}`, "");
      continue;
    }
    const name = attr.name.getText(sf);
    const init = attr.initializer;
    if (!init) props.set(name, "true");
    else if (ts.isJsxExpression(init)) props.set(name, init.expression?.getText(sf) ?? "");
    else props.set(name, init.getText(sf));
  }
  return props;
};

const objectPropsOf = (sf: ts.SourceFile, obj: ts.ObjectLiteralExpression): PropMap => {
  const props: PropMap = new Map();
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p)) props.set(p.name.getText(sf), p.initializer.getText(sf));
    else if (ts.isShorthandPropertyAssignment(p)) props.set(p.name.text, p.name.text);
    else if (ts.isSpreadAssignment(p)) props.set(`...${p.expression.getText(sf)}`, "");
    else if (ts.isMethodDeclaration(p)) props.set(p.name.getText(sf), "<method>");
  }
  return props;
};

/** 文件里所有 `<Tag …>` / `<Tag … />` 的属性表 */
const jsxElements = (sf: ts.SourceFile, tag: string): PropMap[] => {
  const out: PropMap[] = [];
  walk(sf, (n) => {
    if (
      (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) &&
      n.tagName.getText(sf) === tag
    ) {
      out.push(jsxPropsOf(sf, n));
    }
  });
  return out;
};

/** 文件里所有 `fn({ … })` 调用的第一个对象字面量实参的属性表 */
const callObjectArgs = (sf: ts.SourceFile, fn: string): PropMap[] => {
  const out: PropMap[] = [];
  walk(sf, (n) => {
    if (!ts.isCallExpression(n) || n.expression.getText(sf) !== fn) return;
    const arg = n.arguments[0];
    if (arg && ts.isObjectLiteralExpression(arg)) out.push(objectPropsOf(sf, arg));
  });
  return out;
};

/** `const <name> = …` 的初始化表达式文本（文件里第一处） */
const constInit = (sf: ts.SourceFile, name: string): string | undefined => {
  let found: string | undefined;
  walk(sf, (n) => {
    if (
      found === undefined &&
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer
    ) {
      found = n.initializer.getText(sf);
    }
  });
  return found;
};

/** `const <name> = useMemo<…>(() => ({ … }), [...])` 里的那个对象字面量 */
const memoObjectOf = (sf: ts.SourceFile, name: string): PropMap => {
  let result: PropMap | undefined;
  walk(sf, (n) => {
    if (
      result === undefined &&
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer
    ) {
      walk(n.initializer, (m) => {
        if (result === undefined && ts.isObjectLiteralExpression(m)) result = objectPropsOf(sf, m);
      });
    }
  });
  expect(result, `${name} 应是 useMemo(() => ({ … })) 形式`).toBeDefined();
  return result as PropMap;
};

const only = <T>(items: T[], what: string): T => {
  expect(items, `${what}：应当恰好 1 处`).toHaveLength(1);
  return items[0];
};

const listTsx = (dir: string): string[] => {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsx(full));
    else if (full.endsWith(".tsx")) out.push(full);
  }
  return out;
};

describe("运行态：容器与 Pane 都接 live.mainRunActive，不接裸 latch（Q5-05 / D9-03）", () => {
  const RUN_FLAGS = ["isRunning", "isRunActive", "mainRunActive", "runActive"];
  /** 允许作为「运行态入参」的表达式：并入了 runStatus 的渲染期值 */
  const ALLOWED = new Set(["live.mainRunActive", "live.isRunning"]);

  it.each([PAGE, CHAT_VIEW, PANE])("%s：所有运行态入参（JSX 属性 / 对象字面量）取值都是并入 runStatus 的 live.*", (rel) => {
    const sf = parseFile(rel);
    const seen: Array<[string, string]> = [];
    walk(sf, (n) => {
      if (ts.isJsxAttribute(n) && RUN_FLAGS.includes(n.name.getText(sf))) {
        const init = n.initializer;
        if (init && ts.isJsxExpression(init) && init.expression) {
          seen.push([n.name.getText(sf), init.expression.getText(sf)]);
        }
      }
      if (ts.isPropertyAssignment(n) && RUN_FLAGS.includes(n.name.getText(sf))) {
        seen.push([n.name.getText(sf), n.initializer.getText(sf)]);
      }
    });
    for (const [name, value] of seen) {
      // 写成函数 / 回调（`isRunActive: () => runActiveRef.current`）的是稳定回调读 ref，不是渲染值——见下一条
      if (/^\(.*\)\s*=>/.test(value)) continue;
      expect(ALLOWED.has(value), `${rel} 里 ${name}=${value}：运行态必须取 live.mainRunActive / live.isRunning（裸 latch 初值 false）`).toBe(true);
    }
  });

  it("任务页：useTaskChannel 的 isRunning 与 TaskTalkLeading 的 isRunning 都是 live.mainRunActive", () => {
    const sf = parseFile(PAGE);
    expect(only(callObjectArgs(sf, "useTaskChannel"), "useTaskChannel 调用").get("isRunning")).toBe(
      "live.mainRunActive",
    );
    expect(only(jsxElements(sf, "TaskTalkLeading"), "<TaskTalkLeading>").get("isRunning")).toBe(
      "live.mainRunActive",
    );
  });

  it("Pane：输入区吃 live.mainRunActive、后台子代理数来自 live.backgroundSubagents、事件流整份 live", () => {
    const sf = parseFile(PANE);
    const dock = only(jsxElements(sf, "ConversationDock"), "<ConversationDock>");
    expect(dock.get("isRunning")).toBe("live.mainRunActive");
    expect(dock.get("backgroundSubagentCount")).toBe("live.backgroundSubagents.length");
    expect(only(jsxElements(sf, "SmoothEventStream"), "<SmoothEventStream>").get("live")).toBe("live");
  });
});

describe("装配只有一处：事件流 + 输入区只经 ConversationPane", () => {
  const files = listTsx(path.join(ROOT, "src"));
  const countTag = (tag: string): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const abs of files) {
      const rel = path.relative(ROOT, abs);
      const n = jsxElements(parseFile(rel), tag).length;
      if (n > 0) counts[rel] = n;
    }
    return counts;
  };

  it("<ConversationDock> 只在 Pane 里渲染（容器不得绕过 Pane 自己摆输入区）", () => {
    expect(countTag("ConversationDock")).toEqual({ [PANE]: 1 });
  });

  it("<SmoothEventStream> 只在 Pane 里渲染", () => {
    expect(countTag("SmoothEventStream")).toEqual({ [PANE]: 1 });
  });

  it("<ConversationPane> 恰好两个调用点：chat-view 与任务页各一个，且都整份传 live", () => {
    expect(countTag("ConversationPane")).toEqual({ [CHAT_VIEW]: 1, [PAGE]: 1 });
    for (const rel of [CHAT_VIEW, PAGE]) {
      const pane = only(jsxElements(parseFile(rel), "ConversationPane"), `${rel} 的 <ConversationPane>`);
      expect(pane.get("live")).toBe("live");
      // 会话形态不是 prop（从 task.mode 换算，见 Pane 的注释）：传了就是又开了第二个来源
      expect(pane.has("kind"), `${rel}：<ConversationPane> 不应再传 kind`).toBe(false);
    }
  });
});

describe("能力接线跟登记表走（chat 有而 task 没有的，只能是登记表说的）", () => {
  it("useReplyActions 的 editRewind：传没传 = 登记表 rewind（chat 有、task 无）", () => {
    for (const [rel, kind] of [
      [CHAT_VIEW, "chat"],
      [PAGE, "task"],
    ] as const) {
      const call = only(
        callObjectArgs(parseFile(rel), "useReplyActions"),
        `${rel} 的 useReplyActions 调用`,
      );
      expect(call.get("kind"), `${rel} 的 kind`).toBe(`"${kind}"`);
      expect(
        call.has("editRewind"),
        `${rel}：editRewind 应与登记表 rewind(${kind})=${capabilitiesOf(kind).rewind} 一致`,
      ).toBe(capabilitiesOf(kind).rewind);
    }
  });

  it("事件流的 onRewind（回退到这里）：容器传没传 = 登记表 rewind", () => {
    for (const [rel, kind] of [
      [CHAT_VIEW, "chat"],
      [PAGE, "task"],
    ] as const) {
      const pane = only(jsxElements(parseFile(rel), "ConversationPane"), `${rel} 的 <ConversationPane>`);
      const streamExpr = pane.get("stream") ?? "";
      expect(
        /\bonRewind\b/.test(streamExpr),
        `${rel}：stream.onRewind 应与登记表 rewind(${kind})=${capabilitiesOf(kind).rewind} 一致`,
      ).toBe(capabilitiesOf(kind).rewind);
    }
  });
});

describe("发送通道与停止键的接线：两个容器都把停止键 / 提交态交给通道，落定后都经 settleAfterSend", () => {
  it("chat-view：chatChannel 的 submitting / stop / stopping 来自提交锁与 useStopControl；send 经 makeChatSend", () => {
    const sf = parseFile(CHAT_VIEW);
    const channel = memoObjectOf(sf, "chatChannel");
    expect(channel.get("submitting")).toBe("isSubmitting");
    expect(channel.get("stop")).toBe("stopControl.handleStop");
    expect(channel.get("stopping")).toBe("stopControl.stopping");
    // send = makeChatSend({ submit: submitUserReply, settleAfterSend })——落定后兑现「受理前点过的停止」的行为在 tests/conversation-channel.test.ts
    const send = only(callObjectArgs(sf, "makeChatSend"), "makeChatSend 调用");
    expect(send.get("submit")).toBe("submitUserReply");
    expect(send.get("settleAfterSend")).toBe("settleAfterSend");
    expect(channel.get("send")).toMatch(/^makeChatSend\(/);
    expect(constInit(sf, "settleAfterSend")).toBe("stopControl.settleAfterSend");
  });

  it("任务页：conversationChannel 的 stop / stopping 来自 useStopControl；useTaskChannel 落定后调 stopControl.settleAfterSend", () => {
    const sf = parseFile(PAGE);
    const channel = memoObjectOf(sf, "conversationChannel");
    expect(channel.get("precheck")).toBe("taskPrecheck");
    expect(channel.get("send")).toBe("taskSend");
    expect(channel.get("submitting")).toBe("taskSubmitting");
    expect(channel.get("stop")).toBe("stopControl.handleStop");
    expect(channel.get("stopping")).toBe("stopControl.stopping");
    expect(only(callObjectArgs(sf, "useTaskChannel"), "useTaskChannel 调用").get("onSettled")).toBe(
      "stopControl.settleAfterSend",
    );
  });
});

describe("编辑回退（chat 独有）的真实接线：runEditRewind 的依赖都接对（编排本身的行为在 tests/edit-rewind-flow.test.ts）", () => {
  // runEditRewind(ev, { … })：依赖对象是第二个实参（callObjectArgs 只取第一个），单独抠
  const depsOf = (): PropMap => {
    const sf = parseFile(CHAT_VIEW);
    const found: PropMap[] = [];
    walk(sf, (n) => {
      if (ts.isCallExpression(n) && n.expression.getText(sf) === "runEditRewind") {
        const arg = n.arguments[1];
        if (arg && ts.isObjectLiteralExpression(arg)) found.push(objectPropsOf(sf, arg));
      }
    });
    return only(found, "runEditRewind 的依赖对象");
  };

  it("依赖项齐全（漏一项 = 编辑回退要么编译不过、要么运行时 undefined 调用）", () => {
    expect([...depsOf().keys()].sort()).toEqual(
      [
        "confirm",
        "getTask",
        "getTaskId",
        "isConflict",
        "isRunActive",
        "lockHeld",
        "notify",
        "onRewound",
        "onTaskUpdate",
        "rewind",
        "runExclusive",
        "sleep",
        "stopNow",
      ].sort(),
    );
  });

  it("关键依赖的取值：先停用 useStopControl.stopNow、回退走 rewindChatToEvent、409 才重试、锁与运行态读 ref", () => {
    const d = depsOf();
    const sf = parseFile(CHAT_VIEW);
    expect(d.get("stopNow")).toBe("stopNow");
    expect(constInit(sf, "stopNow")).toBe("stopControl.stopNow");
    expect(d.get("rewind")).toBe("rewindChatToEvent");
    expect(d.get("isConflict")).toMatch(/ApiRequestError/);
    expect(d.get("isConflict")).toMatch(/status\s*===\s*409/);
    expect(d.get("isRunActive")).toContain("runActiveRef.current");
    expect(d.get("lockHeld")).toContain("rewindLockRef.current !== null");
    expect(d.get("notify")).toBe("toast");
  });

  it("useReplyActions 拿到的 editRewind 就是 handleEditRewind（没传 = 原地编辑静默退回「编辑后追加」）", () => {
    const call = only(
      callObjectArgs(parseFile(CHAT_VIEW), "useReplyActions"),
      "chat-view 的 useReplyActions 调用",
    );
    expect(call.get("editRewind")).toBe("handleEditRewind");
  });
});

describe("SSE 事件追加：chat / task 共用 useStreamEventAppend 这一份", () => {
  it("任务页只有一处 useStreamEventAppend，且同一个回调既当 SSE sink 又当 ChatView 的 onEventAppend", () => {
    const sf = parseFile(PAGE);
    const call = only(callObjectArgs(sf, "useStreamEventAppend"), "useStreamEventAppend 调用");
    expect([...call.keys()].sort()).toEqual(["resyncEvents", "setTask", "taskRef"]);

    const live = only(callObjectArgs(sf, "useConversationLive"), "useConversationLive 调用");
    const sinkExpr = live.get("sink") ?? "";
    expect(sinkExpr).toMatch(/\bappendEvent:\s*appendStreamEvent\b/);

    const chatView = only(jsxElements(sf, "ChatView"), "<ChatView>");
    expect(chatView.get("onEventAppend")).toBe("appendStreamEvent");
  });

  it("任务页里没有第二份内联追加（不再直接调 appendTaskEvent / rewindNeedsResync）", () => {
    const sf = parseFile(PAGE);
    const calls: string[] = [];
    walk(sf, (n) => {
      if (ts.isCallExpression(n)) calls.push(n.expression.getText(sf));
    });
    expect(calls).not.toContain("appendTaskEvent");
    expect(calls).not.toContain("rewindNeedsResync");
  });
});

describe("chat 模式 task 整页走 ChatView：任务页自己的 task 专属 hook 对它空转", () => {
  it("useConversationLive 只在非 chat 时订阅（ChatView 内部自己订一份，父子两份会重复 setTask）", () => {
    const call = only(callObjectArgs(parseFile(PAGE), "useConversationLive"), "useConversationLive 调用");
    expect(call.get("enabled")).toMatch(/\.mode\s*!==\s*"chat"/);
  });

  it("useTalkModel 的 task 入参排除 chat 模式（它自带模型选择；不排除 = chat 页白拉一遍模型列表）", () => {
    const call = only(callObjectArgs(parseFile(PAGE), "useTalkModel"), "useTalkModel 调用");
    const taskExpr = call.get("task") ?? "";
    expect(taskExpr).toMatch(/\.mode\s*!==\s*"chat"/);
    expect(taskExpr).toMatch(/:\s*null$/);
  });
});

describe("必填 prop 不能变可选（可选 = 下一个调用方还能漏；原先在 event-stream-run-active 里是文本断言）", () => {
  const EVENT_STREAM = "src/components/tasks/event-stream.tsx";
  const SMOOTH = "src/components/tasks/smooth-event-stream.tsx";

  const propSignatures = (rel: string, name: string): ts.PropertySignature[] => {
    const sf = parseFile(rel);
    const out: ts.PropertySignature[] = [];
    walk(sf, (n) => {
      if (ts.isPropertySignature(n) && n.name.getText(sf) === name) out.push(n);
    });
    return out;
  };

  it("EventStream 的 isRunning：必填 boolean（漏传 → 在跑的工具块被画成「已中断」，P0）", () => {
    const sf = parseFile(EVENT_STREAM);
    const sigs = propSignatures(EVENT_STREAM, "isRunning");
    expect(sigs.length).toBeGreaterThan(0);
    for (const sig of sigs) {
      expect(sig.questionToken, "isRunning 不能是可选").toBeUndefined();
      expect(sig.type?.getText(sf)).toBe("boolean");
    }
  });

  it("事件流的 runActive 参数：非可选、无默认值（默认成 true / false 都会在某条路径上悄悄判错）", () => {
    const sf = parseFile(EVENT_STREAM);
    const params: ts.ParameterDeclaration[] = [];
    walk(sf, (n) => {
      if (ts.isParameter(n) && n.name.getText(sf) === "runActive") params.push(n);
    });
    expect(params.length).toBeGreaterThan(0);
    for (const p of params) {
      expect(p.questionToken, "runActive 不能是可选参数").toBeUndefined();
      expect(p.initializer, "runActive 不能有默认值").toBeUndefined();
    }
  });

  it.each([SMOOTH, PANE])("%s 的 live：必填（不是 live?:）", (rel) => {
    const sigs = propSignatures(rel, "live");
    expect(sigs.length).toBeGreaterThan(0);
    for (const sig of sigs) expect(sig.questionToken, `${rel} 的 live 不能是可选`).toBeUndefined();
  });
});

describe("定时条（ScheduleChip）只由 Dock 挂（原先在 schedule-wiring-contract 里是文本断言；Dock 内的位置 / props 见 conversation-dock-wiring）", () => {
  it.each([PAGE, CHAT_VIEW, "src/components/tasks/event-stream.tsx"])(
    "%s 里没有 <ScheduleChip>（容器 / 事件流自己再挂一份 = 同一时刻出两条）",
    (rel) => {
      expect(jsxElements(parseFile(rel), "ScheduleChip")).toHaveLength(0);
    },
  );

  it("Dock 里恰有两处（island 一处、footer 一处加 inset），同一时刻只渲染其一", () => {
    const chips = jsxElements(parseFile("src/components/conversation-dock.tsx"), "ScheduleChip");
    expect(chips).toHaveLength(2);
    expect(chips.filter((c) => c.has("inset"))).toHaveLength(1);
  });
});

describe("「现在能不能推进」只有 planAdvanceBlock / planFixBugDeepLink 一份判定（原先在 error-card-recovery 里是文本断言）", () => {
  it("顶部「推进」按钮的 canAdvance 取自 planAdvanceBlock", () => {
    expect(constInit(parseFile(PAGE), "canAdvance")).toMatch(/^planAdvanceBlock\(/);
  });

  it("错误卡「重新推进」只有任务页注入（chat 没有「推进」），且走 planAdvanceBlock", () => {
    const pageActions = memoObjectOf(parseFile(PAGE), "streamActions");
    expect(pageActions.get("onReadvance") ?? "").toMatch(/planAdvanceBlock\(/);
    const chatActions = memoObjectOf(parseFile(CHAT_VIEW), "streamActions");
    expect(chatActions.has("onReadvance")).toBe(false);
  });

  it("收件箱「改bug」深链 ?advance=fix-bug 也走同一份判定（planFixBugDeepLink → planAdvanceBlock），页面里不再手写 runStatus / repoStatus 判断", () => {
    const sf = parseFile(PAGE);
    const calls: string[] = [];
    walk(sf, (n) => {
      if (ts.isCallExpression(n)) calls.push(n.expression.getText(sf));
    });
    expect(calls).toContain("planFixBugDeepLink");
    // 旧的内联判定把「待答提问」存成 deepLinkAwaitingAsk 再手写一串 runStatus / repoStatus 比较
    const identifiers = new Set<string>();
    walk(sf, (n) => {
      if (ts.isIdentifier(n)) identifiers.add(n.text);
    });
    expect(identifiers.has("deepLinkAwaitingAsk")).toBe(false);
  });
});
