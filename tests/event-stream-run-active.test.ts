/**
 * 事件流「运行态」契约（P0 回归闸）
 *
 * 背景：task 详情页曾漏传 `isRunning` → EventStream 内 runActive 恒 false →
 * 每次渲染都跑 coerceStaleRunningTools，跑 action 时的长 shell / subagent 全被
 * 渲染成灰色「已中断」（chat 侧一直传、所以只坏了 task 侧）。
 *
 * 现在容器（chat-view / 任务页）渲染的是 `<ConversationPane live={…}>`，Pane 再把整份 `live` 交给 `<SmoothEventStream>`：
 * 运行态随整份 `live`（useConversationLive 的返回值）必填地一路往下，SmoothEventStream 显式透传给 `<EventStream isRunning=…>`。
 * 「运行态怎么算」（latch ∪ runStatus）的行为见 tests/use-conversation-live.test.ts。
 *
 * UI 组件在 node 环境跑不起来（见 vitest.config.ts），所以这条闸靠**源码契约**守：
 * 1. 每个 `<EventStream>` 调用点都必须显式传 `isRunning`；每个 `<SmoothEventStream>` 调用点都必须传 `live`（本文件）
 * 2. `isRunning` / `live` 是必填 prop（可选 = 下一个调用方还能漏）、事件流的 runActive 参数无默认值
 *    （默认成 true/false 都会在某条路径上悄悄判错）——这两条改用 AST 对账（写法无关、注释不算），
 *    在 tests/conversation-wiring-contract.test.ts；运行态的值对不对（传的是并入 runStatus 的 live.mainRunActive）
 *    与 Pane 整树渲染的行为证明在 tests/conversation-pane-render.test.ts
 *
 * 工具块「非 running 就改判已中断」的行为本身由 tests/tool-display.test.ts 覆盖。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = path.resolve(import.meta.dirname, "..", "src");

const listTsxFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...listTsxFiles(full));
      continue;
    }
    if (full.endsWith(".tsx")) out.push(full);
  }
  return out;
};

/** `<Name` 开标签起点；排除 `<EventStreamSearchBar` 这类以 Name 为前缀的别的组件 */
const tagStart = (source: string, name: string, from: number): number => {
  const needle = `<${name}`;
  let idx = from;
  for (;;) {
    const start = source.indexOf(needle, idx);
    if (start < 0) return -1;
    const after = source[start + needle.length];
    if (!after || !/[A-Za-z0-9_]/.test(after)) return start;
    idx = start + needle.length;
  }
};

/** 抠出每个 `<Name ...>` 开标签的完整属性串（到第一个 `>` 为止，跳过字符串里的 `>`） */
const openTags = (source: string, name: string): string[] => {
  const tags: string[] = [];
  let from = 0;
  for (;;) {
    const start = tagStart(source, name, from);
    if (start < 0) break;
    let depth = 0;
    let end = -1;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      else if (ch === ">" && depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) break;
    tags.push(source.slice(start, end + 1));
    from = end + 1;
  }
  return tags;
};

describe("事件流的运行态契约", () => {
  const files = listTsxFiles(srcDir);

  /** 每个 `<name>` 调用点的开标签都得带 mustPass；返回调用点个数 */
  const checkCallSites = (name: string, mustPass: string): number => {
    let callSites = 0;
    for (const file of files) {
      const source = readFileSync(file, "utf-8");
      if (tagStart(source, name, 0) < 0) continue;
      for (const tag of openTags(source, name)) {
        callSites += 1;
        expect(tag, `${path.relative(srcDir, file)} 的 <${name}> 漏传 ${mustPass}`).toContain(
          mustPass,
        );
      }
    }
    return callSites;
  };

  it("<EventStream> 调用点显式传 isRunning（漏传 = 运行中的工具全渲染成「已中断」）", () => {
    // 防「调用点被删光 / 组件改名」时本测试静默空跑
    expect(checkCallSites("EventStream", "isRunning")).toBeGreaterThanOrEqual(1);
  });

  it("<ConversationPane> 调用点（chat / task 两个容器）都传整份 live，Pane 再原样交给 <SmoothEventStream>——运行态、红条、后台子代理条随它一起给，不会一边漏传", () => {
    expect(checkCallSites("ConversationPane", "live=")).toBeGreaterThanOrEqual(2);
    // 事件流只有 Pane 这一处调用点（容器不再各自装配，也就不会再有「这边忘了传」的第二份）
    expect(checkCallSites("SmoothEventStream", "live=")).toBe(1);
  });

  // isRunning / live 必填、runActive 无默认值：现在用 AST 对账（写法无关、注释不算），见 tests/conversation-wiring-contract.test.ts
});
