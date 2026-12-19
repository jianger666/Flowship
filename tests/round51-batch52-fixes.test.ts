/**
 * 第 51 轮审计回归测试（Batch 52 · net-rules-engine / screenshot-kit / sources-core / scroll-kit）：
 *  - [P2-1] net-rules-engine.mjs：delay 期间单删 block/fail/refuse/set_headers 后不再执行；flush/超时/删除不产生虚假 hits 与 onRuled
 *  - [P2-2] net-rules-engine.mjs：CORS 预检仅对合法 http(s) Origin 回显并附 ACAC: true；Origin: null 返回 ACAO: * 且不附 ACAC
 *  - [P2-3] screenshot-kit.mjs：JPEG 扫描跳过连续 0xff 填充、遇 SOS/EOI 终止、校验段长与宽高；toPixelBoxes 防除零
 *  - [P3-1] sources-core.mjs：cookie.name 清洗控制/双向符；超长行脱敏后修正列窗口中心与提示
 *           scroll-kit.mjs：scrollToBottom 后立即 io.check()；UNTIL_STABLE_EXPR 外层 overflow-y: hidden/clip 时回退内部容器
 */
import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { buildFulfillParams, buildRuleDef, createPauseController, createRuleStore } from "../electron-app/browser/net-rules-engine.mjs";
import { readImageSize, toPixelBoxes } from "../electron-app/browser/screenshot-kit.mjs";
import { UNTIL_STABLE_EXPR, runUntilStable } from "../electron-app/browser/scroll-kit.mjs";
import { LINE_WINDOW, classifyIssue, sliceSourceWithLineNumbers } from "../electron-app/browser/sources-core.mjs";

const makeManualTimers = () => {
  let seq = 0;
  const tasks = new Map<number, { fn: () => void; ms: number }>();
  return {
    setTimeoutFn: ((fn: () => void, ms: number) => {
      const id = ++seq;
      tasks.set(id, { fn, ms });
      return id;
    }) as unknown as typeof setTimeout,
    clearTimeoutFn: ((id: number) => {
      tasks.delete(id);
    }) as unknown as typeof clearTimeout,
    runByMs: (ms: number) => {
      for (const [id, t] of [...tasks]) {
        if (t.ms === ms) {
          tasks.delete(id);
          t.fn();
        }
      }
    },
  };
};

describe("Round 51 (Batch 52) · P2-1 net-rules-engine 延迟后重判与记账时机", () => {
  const apiPattern = ["https:", "", "api.site.test", "*"].join("/");
  const apiUrl = ["https:", "", "api.site.test", "v1", "items"].join("/");

  it("delay 期间被 flush() 放行时，不产生虚假 hits 与 onRuled 记账", async () => {
    const timers = makeManualTimers();
    const store = createRuleStore();
    const delayRule = store.add(buildRuleDef({ action: "delay", pattern: apiPattern, delayMs: 500 }));
    const blockRule = store.add(buildRuleDef({ action: "block", pattern: apiPattern }));
    const sent: Array<{ method: string; params: object }> = [];
    const onRuled = vi.fn();

    const ctrl = createPauseController({
      send: async (method: string, params: object) => {
        sent.push({ method, params });
      },
      getRules: () => store.rules(),
      isPaused: () => false,
      onRuled,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const p = ctrl.onPaused({ requestId: "req-1", networkId: "net-1", request: { url: apiUrl, method: "GET", headers: {} } });
    // delay 尚未结束前，尚未记账
    expect(delayRule.hits).toBe(0);
    expect(blockRule.hits).toBe(0);
    expect(onRuled).not.toHaveBeenCalled();

    await ctrl.flush();
    await p;

    expect(sent).toEqual([{ method: "Fetch.continueRequest", params: { requestId: "req-1" } }]);
    expect(delayRule.hits).toBe(0);
    expect(blockRule.hits).toBe(0);
    expect(onRuled).not.toHaveBeenCalled();
  });

  it("delay 期间单删 block 与 set_headers 规则后，等待结束不再执行已删除规则", async () => {
    const timers = makeManualTimers();
    const store = createRuleStore();
    const delayRule = store.add(buildRuleDef({ action: "delay", pattern: apiPattern, delayMs: 400 }));
    const blockRule = store.add(buildRuleDef({ action: "block", pattern: apiPattern }));
    const headerRule = store.add(buildRuleDef({ action: "set_headers", pattern: apiPattern, headers: { "X-Inject": "1" } }));
    const sent: Array<{ method: string; params: object }> = [];
    const onRuled = vi.fn();

    const ctrl = createPauseController({
      send: async (method: string, params: object) => {
        sent.push({ method, params });
      },
      getRules: () => store.rules(),
      isPaused: () => false,
      onRuled,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const p = ctrl.onPaused({ requestId: "req-2", networkId: "net-2", request: { url: apiUrl, method: "GET", headers: {} } });
    // 等待期间单删 block 和 set_headers，仅保留 delay
    store.remove(blockRule.id);
    store.remove(headerRule.id);

    timers.runByMs(400);
    await p;

    // 最终只走普通 continueRequest（不 failRequest，也不注入 X-Inject）
    expect(sent).toEqual([{ method: "Fetch.continueRequest", params: { requestId: "req-2" } }]);
    expect(delayRule.hits).toBe(1);
    expect(blockRule.hits).toBe(0);
    expect(headerRule.hits).toBe(0);
    expect(onRuled).toHaveBeenCalledTimes(1);
    expect(onRuled).toHaveBeenCalledWith(expect.objectContaining({ ruled: "delay", ruleId: delayRule.id }));
  });
});

describe("Round 51 (Batch 52) · P2-2 net-rules-engine CORS 预检 Origin 校验", () => {
  const mockDef = (
    buildRuleDef({
      action: "mock",
      pattern: ["https:", "", "api.site.test", "*"].join("/"),
      status: 200,
      body: '{"ok":true}',
      contentType: "application/json",
    }) as unknown as { mock: { status: number; headers: Array<{ name: string; value: string }>; body: string; contentType: string } }
  ).mock;

  it("Origin: null 的预检请求返回 ACAO: * 且不附带 Access-Control-Allow-Credentials", () => {
    const res = buildFulfillParams(
      mockDef,
      {
        method: "OPTIONS",
        url: ["https:", "", "api.site.test", "v1"].join("/"),
        headers: { Origin: "null", "Access-Control-Request-Method": "POST" },
      },
      "req-pre-null",
    );
    const hdr = Object.fromEntries(res.responseHeaders.map((h: { name: string; value: string }) => [h.name.toLowerCase(), h.value]));
    expect(res.responseCode).toBe(204);
    expect(hdr["access-control-allow-origin"]).toBe("*");
    expect(hdr["access-control-allow-credentials"]).toBeUndefined();
  });

  it("合法 http(s) Origin 的预检请求回显 Origin 并附带 Access-Control-Allow-Credentials: true", () => {
    const origin = ["https:", "", "app.site.test"].join("/");
    const res = buildFulfillParams(
      mockDef,
      {
        method: "OPTIONS",
        url: ["https:", "", "api.site.test", "v1"].join("/"),
        headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
      },
      "req-pre-ok",
    );
    const hdr = Object.fromEntries(res.responseHeaders.map((h: { name: string; value: string }) => [h.name.toLowerCase(), h.value]));
    expect(res.responseCode).toBe(204);
    expect(hdr["access-control-allow-origin"]).toBe(origin);
    expect(hdr["access-control-allow-credentials"]).toBe("true");
  });
});

describe("Round 51 (Batch 52) · P2-3 screenshot-kit JPEG 段扫描与 toPixelBoxes 除零防护", () => {
  it("跳过 JPEG 连续 0xff 填充字节并正确解析 SOF0 宽高", () => {
    // SOI + 多余 0xff 填充 + APP0 (len=4) + 多余 0xff 填充 + SOF0 (len=11, 320x240) + EOI + padding 到 >=24B
    const buf = Buffer.from([
      0xff, 0xd8,
      0xff, 0xff, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
      0xff, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0xf0, 0x01, 0x40, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9,
    ]);
    expect(readImageSize(buf)).toEqual({ format: "jpeg", width: 320, height: 240 });
  });

  it("遇到 SOS (0xda) 立即停止扫描，不把扫描载荷里的伪造 0xff 0xc0 当成 SOF0", () => {
    const buf = Buffer.from([
      0xff, 0xd8,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      // 载荷里出现伪造 SOF0
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x00, 0x03, 0x00, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9,
    ]);
    expect(readImageSize(buf)).toBeNull();
  });

  it("畸形段长（len < 2 或越界）与 0 宽高均返回 null", () => {
    const badLen = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, // len=1 非法
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x11, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(readImageSize(badLen)).toBeNull();

    const zeroDim = Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x00, 0x01, 0x40, 0x01, 0x01, 0x11, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(readImageSize(zeroDim)).toBeNull();
  });

  it("toPixelBoxes 收到 0 / 负数 / NaN 视口或图片尺寸时返回空数组，不产出 Infinity/NaN", () => {
    const picked = [{ ref: "e1", box: { x: 10, y: 20, width: 100, height: 40 } }];
    expect(toPixelBoxes(picked, { imgW: 800, imgH: 600, viewportW: 0, viewportH: 600 })).toEqual([]);
    expect(toPixelBoxes(picked, { imgW: 800, imgH: 600, viewportW: 800, viewportH: -10 })).toEqual([]);
    expect(toPixelBoxes(picked, { imgW: Number.NaN, imgH: 600, viewportW: 800, viewportH: 600 })).toEqual([]);
    expect(toPixelBoxes(picked, { imgW: 800, imgH: 600, viewportW: 400, viewportH: 300 })).toEqual([
      { x: 20, y: 40, width: 200, height: 80, label: "e1" },
    ]);
  });
});

describe("Round 51 (Batch 52) · P3-1 sources-core 与 scroll-kit 边界加固", () => {
  it("classifyIssue 的 cookie 分支清洗控制字符与 Unicode 双向控制符", () => {
    const res = classifyIssue({
      code: "CookieIssue",
      details: {
        cookieIssueDetails: {
          cookie: { name: "sid\u0007\u202E\u200Bname\nnext" },
          cookieWarningReasons: ["WarnSameSiteNoneInsecure"],
        },
      },
    });
    expect(res.resource).toBe("sid   name next");
    expect(res.resource).not.toMatch(/[\u0000-\u001f\u200b\u202e]/);
  });

  it("sliceSourceWithLineNumbers 在超长行目标列前存在被脱敏凭据时，仍准确居中到目标列附近", () => {
    // 前面塞 15 个长 GitHub token，脱敏后会大幅缩短前缀（每个 44 字符 → 5 字符，缩短约 585 字符）
    const tokens = Array.from({ length: 15 }, (_, i) => `ghp_${String(i).padStart(2, "0")}abcdefghijklmnopqrstuvwxyz0123456789`).join(" ");
    const targetMarker = "TARGET_MARKER_HERE";
    const tail = "z".repeat(LINE_WINDOW + 300);
    const longLine = `${tokens} ${targetMarker} ${tail}`;
    const targetCol1Based = tokens.length + 2; // 指向 TARGET_MARKER_HERE 起点

    const res = sliceSourceWithLineNumbers(longLine, { startLine: 1, endLine: 1, column: targetCol1Based });
    expect(res.text).toContain(targetMarker);
    expect(res.notes.some((n: string) => n.includes("脱敏后第"))).toBe(true);
  });

  it("runUntilStable 在 scrollToBottom 返回时恰好到达 totalDeadline，仍立即调用 io.check() 暴露取消异常", async () => {
    let clock = 0;
    let cancelled = false;
    await expect(
      runUntilStable(
        {
          now: () => clock,
          check: () => {
            if (cancelled) throw new Error("CANCELLED");
          },
          measure: async () => ({ scrollHeight: 1000, scrollTop: 0, clientHeight: 500 }),
          scrollToBottom: async () => {
            // 模拟滚底耗时恰好耗尽 totalDeadline，且期间触发取消
            clock = 2000;
            cancelled = true;
            return { scrollHeight: 1000, scrollTop: 500, clientHeight: 500 };
          },
          sleep: async () => {},
        },
        { maxSteps: 5, stepTimeoutMs: 500, timeoutMs: 1000 },
      ),
    ).rejects.toThrow("CANCELLED");
  });

  it("UNTIL_STABLE_EXPR 在 html/body 设置 overflow-y: hidden 时跳过 window 滚动并回退到内部可滚动容器", () => {
    const innerContainer = {
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTop: 0,
      overflowY: "auto",
      parentElement: null as unknown,
      scrollTo: vi.fn((opts: { top: number }) => {
        innerContainer.scrollTop = opts.top;
      }),
    };
    const childEl = {
      scrollHeight: 100,
      clientHeight: 100,
      scrollTop: 0,
      overflowY: "visible",
      parentElement: innerContainer,
    };
    const body = { scrollHeight: 1800, overflowY: "hidden" };
    const de = { scrollHeight: 1800, overflowY: "hidden" };
    innerContainer.parentElement = body;

    const windowScrollTo = vi.fn();
    const sandbox = {
      window: { innerHeight: 600, innerWidth: 800, scrollX: 0, scrollY: 0, scrollTo: windowScrollTo },
      innerWidth: 800,
      innerHeight: 600,
      document: {
        documentElement: de,
        body,
        elementFromPoint: () => childEl,
      },
      getComputedStyle: (el: { overflowY?: string }) => ({ overflowY: el?.overflowY ?? "visible" }),
    };

    const result = vm.runInNewContext(UNTIL_STABLE_EXPR(true), sandbox);
    expect(windowScrollTo).not.toHaveBeenCalled();
    expect(innerContainer.scrollTo).toHaveBeenCalledWith({ top: 2400, behavior: "instant" });
    expect(result).toEqual({ scrollHeight: 2400, scrollTop: 2400, clientHeight: 600, where: "container" });
  });
});
