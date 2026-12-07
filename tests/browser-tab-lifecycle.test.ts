/**
 * 标签页回收（Memory Saver）的纯策略与调度器（electron-app/browser/tab-lifecycle.mjs）。
 *
 * 钉三类事实：
 * 1. 清单规整 / 匹配：用户随手粘网址、带端口、通配符都能对上；不合法的丢掉，不会把整张清单带崩；
 * 2. 回收计划：闲置超时 + 全局预算两条规则，以及所有「宁可不收」的豁免（前台 / blockers / 保活站点 / 共用进程 / 时间戳异常）；
 * 3. 调度器：单飞、分批、异常吞掉、设置现读、定时器启停。
 */
import { describe, expect, it, vi, type Mock } from "vitest";

import {
  DISCARD_RETRY_COOLDOWN_MS,
  INPUT_TRACKER_QUERY_SOURCE,
  KEEP_ALIVE_MAX_ITEMS,
  MAX_ATTEMPTS_PER_TICK,
  MAX_DISCARDS_PER_TICK,
  PAGE_STATE_PROBE_SOURCE,
  TAB_SAVER_PROFILES,
  createTabLifecycleScheduler,
  isReloadableUrl,
  matchKeepAlive,
  normalizeKeepAlive,
  normalizeTabSaverMode,
  parseInputTrackerRows,
  parsePageStateProbe,
  planDiscards,
} from "../electron-app/browser/tab-lifecycle.mjs";

const MIN = 60_000;
const NOW = 100 * 60 * MIN;

interface Snap {
  key: string;
  url: string;
  discarded: boolean;
  visible: boolean;
  lastUsedAt: number;
  pid: number;
  blockers: string[];
  discard?: () => Promise<{ ok: boolean; reason?: string }>;
}

let pidSeq = 1000;
const snap = (key: string, over: Partial<Snap> = {}): Snap => ({
  key,
  url: `https://site-${key}.test/`,
  discarded: false,
  visible: false,
  lastUsedAt: NOW - 20 * MIN,
  pid: ++pidSeq,
  blockers: [],
  ...over,
});
const keysOf = (plan: { key: string }[]) => plan.map((p) => p.key);

describe("normalizeTabSaverMode：缺省 / 坏值 → balanced，只有显式 off 才关", () => {
  it("合法值原样；其余一律 balanced", () => {
    expect(normalizeTabSaverMode("off")).toBe("off");
    expect(normalizeTabSaverMode("balanced")).toBe("balanced");
    expect(normalizeTabSaverMode("aggressive")).toBe("aggressive");
    for (const bad of [undefined, null, "", "OFF", "on", 1, true, {}]) {
      expect(normalizeTabSaverMode(bad)).toBe("balanced");
    }
  });
});

describe("normalizeKeepAlive：把用户输入规整成清单", () => {
  it("网址 / 通配符 / 端口 / 大小写 / 空白都能规整；不合法项丢掉", () => {
    const out = normalizeKeepAlive([
      "Example.COM",
      " example.com ",
      "https://foo.bar/path?q=1#h",
      "*.baz.dev",
      "localhost:3000",
      "http://localhost:5173/",
      ".exact.io",
      "bad host",
      "",
      123,
      null,
      "a_b.c",
      "x.y.:80",
      "[::1]:3000",
      "host:99999",
      "host:0",
      "::1",
      "user:pw@secure.test/login",
    ]);
    expect(out).toEqual([
      "example.com",
      "foo.bar",
      "baz.dev",
      "localhost:3000",
      "localhost:5173",
      ".exact.io",
      "a_b.c",
      "x.y:80",
      "[::1]:3000",
      "secure.test",
    ]);
  });

  it("字符串整段输入：逗号 / 分号 / 全角逗号 / 空白 / 换行都能分隔", () => {
    expect(normalizeKeepAlive("a.com, b.com;c.com\nd.com  e.com，f.com")).toEqual([
      "a.com",
      "b.com",
      "c.com",
      "d.com",
      "e.com",
      "f.com",
    ]);
  });

  it("去重（规整后相同算重复）保序；超过上限截断；非数组非字符串 → 空", () => {
    expect(normalizeKeepAlive(["a.com", "A.COM", "a.com.", "b.com"])).toEqual(["a.com", "b.com"]);
    const many = Array.from({ length: KEEP_ALIVE_MAX_ITEMS + 10 }, (_, i) => `h${i}.test`);
    expect(normalizeKeepAlive(many)).toHaveLength(KEEP_ALIVE_MAX_ITEMS);
    for (const bad of [undefined, null, 1, true, {}]) expect(normalizeKeepAlive(bad)).toEqual([]);
  });

  it("过长的主机名丢掉", () => {
    expect(normalizeKeepAlive(["a".repeat(300) + ".com"])).toEqual([]);
  });

  it("末尾一长串点：线性时间（评审 r51：旧的 /\\.+$/ 对 5 万个点 + 一个别的字符要约 5 秒，而且在长度检查之前）；去点的结果不变", () => {
    const t0 = Date.now();
    expect(normalizeKeepAlive(["a.com" + ".".repeat(50_000) + "x"])).toEqual([]); // 末尾不是点：整串过长，丢掉
    expect(normalizeKeepAlive(["a.com" + ".".repeat(50_000)])).toEqual(["a.com"]);
    expect(normalizeKeepAlive(["a.com:8080" + ".".repeat(10)])).toEqual([]); // 端口后面的点不是合法写法
    expect(normalizeKeepAlive([".".repeat(50_000)])).toEqual([]);
    expect(normalizeKeepAlive(["a.com.", "a.com..", "A.COM..."])).toEqual(["a.com"]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe("matchKeepAlive：这个网址在不在保活清单里", () => {
  it("example.com 含子域；不含只是后缀相同的别的域", () => {
    const list = ["example.com"];
    expect(matchKeepAlive("https://example.com/", list)).toBe(true);
    expect(matchKeepAlive("https://app.example.com/x?y=1", list)).toBe(true);
    expect(matchKeepAlive("https://notexample.com/", list)).toBe(false);
    expect(matchKeepAlive("https://example.com.evil.io/", list)).toBe(false);
  });

  it("前导点 = 只匹配主机本身", () => {
    const list = [".example.com"];
    expect(matchKeepAlive("https://example.com/", list)).toBe(true);
    expect(matchKeepAlive("https://app.example.com/", list)).toBe(false);
  });

  it("带端口要对上端口，URL 没写端口按协议默认端口算；不带端口 = 任意端口", () => {
    expect(matchKeepAlive("http://localhost:3000/a", ["localhost:3000"])).toBe(true);
    expect(matchKeepAlive("http://localhost:3001/a", ["localhost:3000"])).toBe(false);
    expect(matchKeepAlive("http://localhost/a", ["localhost:3000"])).toBe(false);
    expect(matchKeepAlive("http://localhost:3001/a", ["localhost"])).toBe(true);
    expect(matchKeepAlive("https://example.com/", ["example.com:443"])).toBe(true);
    expect(matchKeepAlive("https://example.com/", ["example.com:80"])).toBe(false);
  });

  it("IPv6 字面量", () => {
    expect(matchKeepAlive("http://[::1]:3000/", ["[::1]:3000"])).toBe(true);
    expect(matchKeepAlive("http://[::1]:3001/", ["[::1]:3000"])).toBe(false);
  });

  it("无效网址 / 空清单 / 坏清单 → false", () => {
    expect(matchKeepAlive("not a url", ["example.com"])).toBe(false);
    expect(matchKeepAlive("https://example.com/", [])).toBe(false);
    expect(matchKeepAlive("https://example.com/", undefined)).toBe(false);
  });
});

describe("isReloadableUrl：只有普通网页能安全地杀掉再 reload", () => {
  it("http / https 可以；其余都不行", () => {
    expect(isReloadableUrl("https://a.test/x")).toBe(true);
    expect(isReloadableUrl("http://127.0.0.1:3000/")).toBe(true);
    for (const bad of [
      "about:blank",
      "file:///Users/x/a.html",
      "blob:https://a.test/uuid",
      "data:text/html,<p>x</p>",
      "chrome-error://chromewebdata/",
      "view-source:https://a.test/",
      "",
      "not a url",
    ]) {
      expect(isReloadableUrl(bad), bad).toBe(false);
    }
  });
});

describe("parsePageStateProbe：CDP 响应 → { dirty, x, y }", () => {
  it("正常形状；坐标取整、负数 / NaN 归 0、超大值截断", () => {
    expect(parsePageStateProbe({ result: { value: { dirty: false, x: 3, y: 120 } } })).toEqual({ dirty: false, x: 3, y: 120 });
    expect(parsePageStateProbe({ result: { value: { dirty: true, x: -5, y: Number.NaN } } })).toEqual({ dirty: true, x: 0, y: 0 });
    expect(parsePageStateProbe({ result: { value: { dirty: false, x: 1.6, y: 1e12 } } })).toEqual({ dirty: false, x: 2, y: 10_000_000 });
  });

  it("探针自己返回 null / 抛异常 / 形状不对 → null（调用方当「探测失败」= 不回收）", () => {
    expect(parsePageStateProbe(null)).toBeNull();
    expect(parsePageStateProbe(undefined)).toBeNull();
    expect(parsePageStateProbe({ result: { value: null } })).toBeNull();
    expect(parsePageStateProbe({ result: { value: { x: 1, y: 2 } } })).toBeNull();
    expect(parsePageStateProbe({ result: { value: { dirty: "no" } } })).toBeNull();
    expect(parsePageStateProbe({ exceptionDetails: { text: "boom" }, result: { value: { dirty: false } } })).toBeNull();
  });
});

describe("PAGE_STATE_PROBE_SOURCE：页面里的脏表单探针", () => {
  type El = Record<string, unknown>;
  const run = (inputs: El[], editable: El[] = [], win: Record<string, number> = {}) => {
    const doc = {
      querySelectorAll: (sel: string) => (sel.startsWith("input") ? inputs : editable),
    };
    const fn = new Function("document", "window", `return ${PAGE_STATE_PROBE_SOURCE}`);
    return fn(doc, win) as { dirty: boolean; x: number; y: number } | null;
  };
  const input = (type: string, value: string, defaultValue: string, extra: El = {}): El => ({
    tagName: "INPUT",
    type,
    value,
    defaultValue,
    ...extra,
  });

  it("源码是合法的 JS 表达式", () => {
    expect(() => new Function(`return ${PAGE_STATE_PROBE_SOURCE}`)).not.toThrow();
  });

  it("干净页面：dirty=false，带回滚动位置（取整）", () => {
    expect(run([input("text", "", "")], [], { scrollX: 2.4, scrollY: 311.6 })).toEqual({ dirty: false, x: 2, y: 312 });
  });

  it("输入框 / 密码框 / 文本域改过 → dirty", () => {
    expect(run([input("text", "abc", "")])?.dirty).toBe(true);
    expect(run([input("password", "p", "")])?.dirty).toBe(true);
    expect(run([{ tagName: "TEXTAREA", value: "草稿", defaultValue: "" }])?.dirty).toBe(true);
  });

  it("没改过（值 = 默认值）不算", () => {
    expect(run([input("text", "init", "init"), { tagName: "TEXTAREA", value: "t", defaultValue: "t" }])?.dirty).toBe(false);
  });

  it("隐藏域 / 按钮类的值变化不算", () => {
    for (const t of ["hidden", "button", "submit", "reset", "image"]) {
      expect(run([input(t, "x", "")])?.dirty, t).toBe(false);
    }
  });

  it("勾选框 / 单选：checked 与默认不同 → dirty", () => {
    expect(run([input("checkbox", "on", "on", { checked: true, defaultChecked: false })])?.dirty).toBe(true);
    expect(run([input("radio", "a", "a", { checked: false, defaultChecked: false })])?.dirty).toBe(false);
  });

  it("文件框：选了文件 → dirty；没选不算", () => {
    expect(run([input("file", "", "", { files: [{ name: "a.png" }] })])?.dirty).toBe(true);
    expect(run([input("file", "", "", { files: [] })])?.dirty).toBe(false);
  });

  it("下拉：选中项与默认选中项不同 → dirty", () => {
    expect(
      run([{ tagName: "SELECT", options: [{ selected: false, defaultSelected: true }, { selected: true, defaultSelected: false }] }])?.dirty,
    ).toBe(true);
    expect(run([{ tagName: "SELECT", options: [{ selected: true, defaultSelected: true }] }])?.dirty).toBe(false);
  });

  it("contenteditable：里面有文字 → 保守当作草稿；只有空白不算", () => {
    expect(run([], [{ textContent: "  写了一半的评论 " }])?.dirty).toBe(true);
    expect(run([], [{ textContent: "   \n " }])?.dirty).toBe(false);
  });

  it("控件数量超过扫描上限（3000）→ 超出的部分看不到，一律当有草稿；刚好 3000 个不算；可编辑区上限 300 同理", () => {
    const plain = () => input("text", "", "");
    expect(run(Array.from({ length: 3000 }, plain))?.dirty).toBe(false);
    expect(run(Array.from({ length: 3001 }, plain))?.dirty).toBe(true);
    expect(run([], Array.from({ length: 300 }, () => ({ textContent: "" })))?.dirty).toBe(false);
    expect(run([], Array.from({ length: 301 }, () => ({ textContent: "" })))?.dirty).toBe(true);
  });

  it("contenteditable 的选择器：一切非 false 的取值（空值 / true / plaintext-only / inherit）都算可编辑区，不能只认 =true", () => {
    const sels: string[] = [];
    const fn = new Function("document", "window", `return ${PAGE_STATE_PROBE_SOURCE}`);
    fn({ querySelectorAll: (sel: string) => (sels.push(sel), []) }, {});
    expect(sels).toContain('[contenteditable]:not([contenteditable="false"])');
  });

  it("页面把 DOM 方法弄坏 → 返回 null，不抛", () => {
    const fn = new Function("document", "window", `return ${PAGE_STATE_PROBE_SOURCE}`);
    const doc = {
      querySelectorAll: () => {
        throw new Error("patched");
      },
    };
    expect(fn(doc, {})).toBeNull();
  });
});

describe("INPUT_TRACKER_QUERY_SOURCE / parseInputTrackerRows：第二道探针（页内追踪器，评审 r51 P1）", () => {
  const ask = (flowship: unknown) => new Function("globalThis", `return ${INPUT_TRACKER_QUERY_SOURCE}`)({ __flowship: flowship });

  it("源码是合法的 JS 表达式", () => {
    expect(() => new Function(`return ${INPUT_TRACKER_QUERY_SOURCE}`)).not.toThrow();
  });

  it("追踪器在：把 unsaved() 包成 { installed:true, dirty }", () => {
    expect(ask({ unsaved: () => true })).toEqual({ installed: true, dirty: true });
    expect(ask({ unsaved: () => false })).toEqual({ installed: true, dirty: false });
  });

  it("没有可信的追踪器一律 installed:false（调用方当拿不准 = 不回收）：没装 / 没有 unsaved / 抛错 / 返回的不是布尔值", () => {
    for (const f of [undefined, null, {}, { unsaved: "x" }, { unsaved: () => undefined }, { unsaved: () => 1 }, { unsaved: () => "true" }]) {
      expect(ask(f), JSON.stringify(f)).toEqual({ installed: false, dirty: false });
    }
    expect(
      ask({
        unsaved: () => {
          throw new Error("坏了");
        },
      }),
    ).toEqual({ installed: false, dirty: false });
  });

  const row = (key: string, value: unknown) => ({ key, value });
  const fine = { installed: true, dirty: false };

  it("parseInputTrackerRows：每个 frame 都答出来且都装了才有结论；任何一个 frame 说有 → dirty", () => {
    expect(parseInputTrackerRows([row("main:F1", fine)], 1)).toEqual({ dirty: false });
    expect(parseInputTrackerRows([row("main:F1", fine), row("s1:F2", fine)], 2)).toEqual({ dirty: false });
    expect(parseInputTrackerRows([row("main:F1", fine), row("s1:F2", { installed: true, dirty: true })], 2)).toEqual({ dirty: true });
  });

  it("parseInputTrackerRows：拿不准一律 null——没有结果 / 条数对不上（有 frame 没回应）/ 有 frame 没装 / 形状不对", () => {
    const cases: [unknown, number][] = [
      [null, 1],
      [undefined, 1],
      [[], 0],
      [[], 1],
      [[row("main:F1", fine)], 2], // 发了两个、只回一个
      [[row("a", fine), row("b", fine)], 1], // 回得比发的多：对不上，也不信
      [[row("a", { installed: false, dirty: false })], 1],
      [[row("a", { installed: true })], 1],
      [[row("a", { installed: true, dirty: "no" })], 1],
      [[row("a", null)], 1],
      [[row("a", "x")], 1],
      [[row("a", undefined)], 1],
      [[null], 1],
      [[row("main:F1", fine), row("s1:F2", { installed: false, dirty: false })], 2],
    ];
    for (const [rows, n] of cases) expect(parseInputTrackerRows(rows as never, n), JSON.stringify(rows)).toBeNull();
  });
});

describe("planDiscards：闲置超时", () => {
  it("档位参数被钉住（改了要在评审里说理由）", () => {
    expect(TAB_SAVER_PROFILES.balanced).toEqual({ idleMs: 15 * MIN, cap: 10, capIdleMs: 3 * MIN });
    expect(TAB_SAVER_PROFILES.aggressive).toEqual({ idleMs: 5 * MIN, cap: 5, capIdleMs: 2 * MIN });
    // 被预算挤掉的最短闲置必须大于录制 / 追踪的 60 秒上限，否则会收掉正在录的标签
    expect(TAB_SAVER_PROFILES.balanced.capIdleMs).toBeGreaterThan(60_000);
    expect(TAB_SAVER_PROFILES.aggressive.capIdleMs).toBeGreaterThan(60_000);
  });

  it("off → 不回收；缺省 mode 按 balanced", () => {
    const s = [snap("a")];
    expect(planDiscards(s, { mode: "off", keepAlive: [], now: NOW })).toEqual([]);
    expect(keysOf(planDiscards(s, { mode: undefined, keepAlive: [], now: NOW }))).toEqual(["a"]);
  });

  it("闲置 ≥ 阈值才回收（含恰好等于）", () => {
    const s = [
      snap("short", { lastUsedAt: NOW - 14 * MIN }),
      snap("exact", { lastUsedAt: NOW - 15 * MIN }),
      snap("long", { lastUsedAt: NOW - 60 * MIN }),
    ];
    expect(planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW })).toEqual([
      { key: "long", reason: "idle" },
      { key: "exact", reason: "idle" },
    ]);
  });

  it("aggressive 的阈值更短", () => {
    const s = [snap("a", { lastUsedAt: NOW - 6 * MIN })];
    expect(planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW })).toEqual([]);
    expect(keysOf(planDiscards(s, { mode: "aggressive", keepAlive: [], now: NOW }))).toEqual(["a"]);
  });

  it("前台（visible）永不回收，闲置多久都一样", () => {
    expect(planDiscards([snap("a", { visible: true, lastUsedAt: 0 })], { mode: "aggressive", keepAlive: [], now: NOW })).toEqual([]);
  });

  it("有 blockers 的不回收", () => {
    expect(planDiscards([snap("a", { blockers: ["media"] })], { mode: "aggressive", keepAlive: [], now: NOW })).toEqual([]);
  });

  it("命中「始终保持活动」站点的不回收", () => {
    const s = [snap("a", { url: "http://localhost:3000/app" }), snap("b", { url: "https://other.test/" })];
    expect(keysOf(planDiscards(s, { mode: "balanced", keepAlive: ["localhost:3000"], now: NOW }))).toEqual(["b"]);
    // 清单传的是用户原始输入也行（planDiscards 内部会规整）
    expect(keysOf(planDiscards(s, { mode: "balanced", keepAlive: "http://localhost:3000/", now: NOW }))).toEqual(["b"]);
  });

  it("与别的存活标签共用渲染进程（pid 相同）的都不回收；pid 拿不到（0）不算共用；已回收的不占 pid", () => {
    const shared = [snap("a", { pid: 7 }), snap("b", { pid: 7 })];
    expect(planDiscards(shared, { mode: "balanced", keepAlive: [], now: NOW })).toEqual([]);
    const unknown = [snap("a", { pid: 0 }), snap("b", { pid: 0 })];
    expect(keysOf(planDiscards(unknown, { mode: "balanced", keepAlive: [], now: NOW })).sort()).toEqual(["a", "b"]);
    const withDead = [snap("a", { pid: 9 }), snap("dead", { pid: 9, discarded: true })];
    expect(keysOf(planDiscards(withDead, { mode: "balanced", keepAlive: [], now: NOW }))).toEqual(["a"]);
  });

  it("时间戳不是有限数 = 拿不准 → 当刚用过、不回收", () => {
    const s = [snap("nan", { lastUsedAt: Number.NaN }), snap("undef", { lastUsedAt: undefined as unknown as number })];
    expect(planDiscards(s, { mode: "aggressive", keepAlive: [], now: NOW })).toEqual([]);
  });

  it("已回收的跳过；坏输入不抛", () => {
    expect(planDiscards([snap("a", { discarded: true })], { mode: "balanced", keepAlive: [], now: NOW })).toEqual([]);
    expect(planDiscards(undefined as never, { mode: "balanced", keepAlive: [], now: NOW })).toEqual([]);
  });
});

describe("planDiscards：skipKeys（冷却中的标签，评审 r51 P2-4）", () => {
  it("冷却中的不当候选（闲置多久都一样），其余照常", () => {
    const s = [snap("cool", { lastUsedAt: NOW - 90 * MIN }), snap("other", { lastUsedAt: NOW - 20 * MIN })];
    expect(keysOf(planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW, skipKeys: new Set(["cool"]) }))).toEqual(["other"]);
    expect(keysOf(planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW, skipKeys: new Set() }))).toEqual(["cool", "other"]);
  });

  it("冷却中的标签仍占后台存活数（它们同样占内存）：预算照旧按全部后台标签算，只是不从它们里挑", () => {
    const bg = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => snap(`${prefix}${i}`, { lastUsedAt: NOW - (4 + i * 0.01) * MIN }));
    const s = [...bg(2, "cool"), ...bg(10, "t")];
    const plan = planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW, skipKeys: new Set(["cool0", "cool1"]) });
    expect(plan).toHaveLength(2); // 后台 12 个、cap 10 → 超出 2 个
    expect(keysOf(plan).every((k) => k.startsWith("t"))).toBe(true);
  });
});

describe("planDiscards：全局预算（后台存活数超过 cap）", () => {
  const bg = (n: number, idleMin: number, prefix = "t") =>
    Array.from({ length: n }, (_, i) => snap(`${prefix}${i}`, { lastUsedAt: NOW - (idleMin + i * 0.01) * MIN }));

  it("超出 cap 的部分，从最久没用的开始收，reason = budget", () => {
    // 13 个后台、都闲置约 4 分钟（没到 15 分钟的闲置线、过了 3 分钟的预算线）→ 超出 3 个
    const s = bg(13, 4);
    const plan = planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW });
    expect(plan).toHaveLength(3);
    expect(plan.every((p) => p.reason === "budget")).toBe(true);
    // 最久没用 = idleMin + i*0.01 最大的，即序号最大的三个
    expect(keysOf(plan)).toEqual(["t12", "t11", "t10"]);
  });

  it("闲置没到 capIdleMs 的不被预算挤掉（刚用完不能被挤走）", () => {
    const s = bg(13, 1);
    expect(planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW })).toEqual([]);
  });

  it("被豁免挡住的后台标签也占预算（它们同样占内存），但自己不会被收", () => {
    const s = [...bg(2, 4, "blocked").map((x) => ({ ...x, blockers: ["media"] })), ...bg(10, 4)];
    // 后台共 12 个，cap 10 → 超出 2 个，只能从没被挡的 10 个里收
    const plan = planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW });
    expect(plan).toHaveLength(2);
    expect(keysOf(plan).every((k) => k.startsWith("t"))).toBe(true);
  });

  it("前台标签不计入后台存活数；已回收的也不计", () => {
    const s = [...bg(10, 4), snap("front", { visible: true }), snap("dead", { discarded: true })];
    expect(planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW })).toEqual([]);
  });

  it("闲置超时已经选中的，抵扣超出的数量", () => {
    // 13 个后台：2 个闲置 16 分钟（idle 收）+ 11 个闲置 4 分钟；超出 3 个，idle 已占 2 个 → 再补 1 个 budget
    const s = [snap("old1", { lastUsedAt: NOW - 16 * MIN }), snap("old2", { lastUsedAt: NOW - 17 * MIN }), ...bg(11, 4)];
    const plan = planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW });
    expect(plan.filter((p) => p.reason === "idle").map((p) => p.key)).toEqual(["old2", "old1"]);
    expect(plan.filter((p) => p.reason === "budget")).toHaveLength(1);
  });

  it("aggressive：cap 更小、更早挤", () => {
    const s = bg(8, 3);
    const plan = planDiscards(s, { mode: "aggressive", keepAlive: [], now: NOW });
    expect(plan).toHaveLength(3);
    expect(plan.every((p) => p.reason === "budget")).toBe(true);
  });

  it("跨任务统一排队：key 只是不同的字符串，策略不关心它属于哪个任务", () => {
    const s = [...bg(7, 4, "taskA:"), ...bg(7, 4, "taskB:")];
    expect(planDiscards(s, { mode: "balanced", keepAlive: [], now: NOW })).toHaveLength(4);
  });
});

describe("createTabLifecycleScheduler", () => {
  const mk = (over: Record<string, unknown> = {}) => {
    const discardSpies: Record<string, Mock<() => Promise<{ ok: boolean; reason?: string }>>> = {};
    const logs: string[] = [];
    const snapshots: Snap[] = [];
    const add = (key: string, idleMin = 20, result: { ok: boolean; reason?: string } | Error = { ok: true }) => {
      discardSpies[key] = vi.fn(async () => {
        if (result instanceof Error) throw result;
        return result;
      });
      snapshots.push(snap(key, { lastUsedAt: NOW - idleMin * MIN, discard: discardSpies[key] }));
    };
    const listSnapshots = vi.fn(() => snapshots);
    const sched = createTabLifecycleScheduler({
      listSnapshots,
      getMode: () => "balanced",
      getKeepAlive: () => [],
      now: () => NOW,
      log: (m: string) => logs.push(m),
      ...over,
    });
    return { sched, add, discardSpies, logs, listSnapshots, snapshots };
  };

  it("按计划回收，返回成功的；不满足条件的不动", async () => {
    const h = mk();
    h.add("old", 20);
    h.add("fresh", 1);
    const r = await h.sched.tick();
    expect(r.discarded).toEqual([{ key: "old", reason: "idle" }]);
    expect(h.discardSpies.old).toHaveBeenCalledTimes(1);
    expect(h.discardSpies.fresh).not.toHaveBeenCalled();
    expect(h.logs.some((l) => l.includes("已回收闲置标签页 old"))).toBe(true);
  });

  it("off：不读快照、不回收；设置现读（下一次变 balanced 就开始收）", async () => {
    let mode = "off";
    const h = mk({ getMode: () => mode });
    h.add("old", 20);
    expect(await h.sched.tick()).toEqual({ skipped: "off", discarded: [] });
    expect(h.listSnapshots).not.toHaveBeenCalled();
    mode = "balanced";
    expect((await h.sched.tick()).discarded).toHaveLength(1);
  });

  it("一轮进行中用户把回收关了（设置现读）：已经收掉的算数，后面的标签不再尝试（评审 r55：r51 遗留）", async () => {
    let mode = "balanced";
    const h = mk({ getMode: () => mode });
    h.add("a", 30);
    h.add("b", 25);
    // a 正在被收的过程中，用户在设置页关掉了标签回收
    h.discardSpies.a!.mockImplementation(async () => {
      mode = "off";
      return { ok: true };
    });
    const r = await h.sched.tick();
    expect(r.discarded).toEqual([{ key: "a", reason: "idle" }]);
    expect(h.discardSpies.b).not.toHaveBeenCalled();
  });

  it("discard 返回 ok:false / 抛错：不计入结果、记日志、继续收下一个", async () => {
    const h = mk();
    h.add("blocked", 30, { ok: false, reason: "dirty-form" });
    h.add("boom", 25, new Error("崩了"));
    h.add("good", 20);
    const r = await h.sched.tick();
    expect(r.discarded).toEqual([{ key: "good", reason: "idle" }]);
    expect(h.logs.some((l) => l.includes("boom") && l.includes("崩了"))).toBe(true);
  });

  it("单次最多回收 MAX_DISCARDS_PER_TICK 个", async () => {
    const h = mk();
    for (let i = 0; i < 10; i++) h.add(`t${i}`, 20 + i);
    const r = await h.sched.tick();
    expect(r.discarded).toHaveLength(MAX_DISCARDS_PER_TICK);
    // 先收最久没用的
    expect(r.discarded[0].key).toBe("t9");
  });

  it("单飞：上一轮没跑完，下一轮直接跳过", async () => {
    let release: (v: { ok: boolean }) => void = () => {};
    const h = mk();
    h.snapshots.push(
      snap("slow", {
        lastUsedAt: NOW - 20 * MIN,
        discard: () => new Promise((res) => (release = res)),
      }),
    );
    const first = h.sched.tick();
    expect(await h.sched.tick()).toEqual({ skipped: "busy", discarded: [] });
    release({ ok: true });
    expect((await first).discarded).toHaveLength(1);
    // 跑完后可以再来（这个标签已经被回收掉了，快照里清掉，免得又被计划一次、又挂在没人 resolve 的 discard 上）
    h.snapshots.length = 0;
    expect(await h.sched.tick()).toEqual({ discarded: [] });
  });

  describe("冷却与尝试名额（评审 r51 P2-4）", () => {
    const calls = (h: ReturnType<typeof mk>, key: string) => h.discardSpies[key].mock.calls.length;

    it("探测发现有草稿 / 探测失败 / 杀进程失败：冷却 5 分钟，期间不再尝试，到点再试", async () => {
      for (const reason of ["dirty-form", "probe-failed", "kill-failed", "unsupported"]) {
        const clock = { t: NOW };
        const h = mk({ now: () => clock.t });
        h.add("draft", 30, { ok: false, reason });
        await h.sched.tick();
        expect(calls(h, "draft"), reason).toBe(1);
        clock.t += DISCARD_RETRY_COOLDOWN_MS - 1;
        await h.sched.tick();
        expect(calls(h, "draft"), `${reason} 冷却内`).toBe(1);
        clock.t += 1;
        await h.sched.tick();
        expect(calls(h, "draft"), `${reason} 冷却后`).toBe(2);
      }
    });

    it("别的原因（刚被用过 / 正在加载 / 被前台占用…）不冷却：下一轮就再看", async () => {
      const h = mk();
      h.add("busy", 30, { ok: false, reason: "touched" });
      await h.sched.tick();
      await h.sched.tick();
      expect(calls(h, "busy")).toBe(2);
    });

    it("discard 抛错也冷却（不让一个坏标签每 30 秒报一次错、占一次名额）", async () => {
      const clock = { t: NOW };
      const h = mk({ now: () => clock.t });
      h.add("boom", 30, new Error("崩了"));
      await h.sched.tick();
      await h.sched.tick();
      expect(calls(h, "boom")).toBe(1);
      clock.t += DISCARD_RETRY_COOLDOWN_MS;
      await h.sched.tick();
      expect(calls(h, "boom")).toBe(2);
    });

    it("标签没了（关掉 / 已回收）冷却条目一并清掉，不会无限增长；同 key 回来就是新的一次", async () => {
      const h = mk();
      h.add("draft", 30, { ok: false, reason: "dirty-form" });
      await h.sched.tick();
      h.snapshots.length = 0;
      await h.sched.tick();
      h.add("draft", 30, { ok: false, reason: "dirty-form" }); // 新的 spy
      await h.sched.tick();
      expect(calls(h, "draft")).toBe(1);
    });

    it("队首一直被拒的标签不饿死后面的：失败的不占回收名额，后面的 good 照样被收", async () => {
      const h = mk();
      for (let i = 0; i < 8; i++) h.add(`draft${i}`, 100 + i, { ok: false, reason: "dirty-form" }); // 最久没用的 8 个都有草稿
      h.add("good", 20);
      const r = await h.sched.tick();
      expect(r.discarded).toEqual([{ key: "good", reason: "idle" }]);
    });

    it(`单次最多尝试 ${MAX_ATTEMPTS_PER_TICK} 个（含失败的）；剩下的下一轮接着来，不重复尝试冷却中的`, async () => {
      const h = mk();
      const total = MAX_ATTEMPTS_PER_TICK + 5;
      for (let i = 0; i < total; i++) h.add(`d${i}`, 100 + i, { ok: false, reason: "dirty-form" });
      const tried = () => Object.values(h.discardSpies).filter((spy) => spy.mock.calls.length > 0).length;
      await h.sched.tick();
      expect(tried()).toBe(MAX_ATTEMPTS_PER_TICK);
      await h.sched.tick();
      expect(tried()).toBe(total);
      expect(Object.values(h.discardSpies).every((spy) => spy.mock.calls.length === 1)).toBe(true);
    });
  });

  it("读快照抛错：跳过这一轮、记日志，不抛", async () => {
    const h = mk({
      listSnapshots: () => {
        throw new Error("快照炸了");
      },
    });
    expect(await h.sched.tick()).toEqual({ skipped: "error", discarded: [] });
    expect(h.logs.some((l) => l.includes("快照炸了"))).toBe(true);
  });

  it("start / stop：定时器只注册一次，stop 后清掉且不再工作", async () => {
    const handles: unknown[] = [];
    let cb: () => void = () => {};
    // 显式写出完整签名：下面要读 mock.calls[0][1]（间隔毫秒），实现里用不到第二个参数
    const setIntervalFn = vi.fn<(fn: () => void, ms?: number) => { unref: Mock }>((fn) => {
      cb = fn;
      const h = { unref: vi.fn() };
      handles.push(h);
      return h;
    });
    const clearIntervalFn = vi.fn();
    const h = mk({ setIntervalFn, clearIntervalFn, tickMs: 1234 });
    h.add("old", 20);
    h.sched.start();
    h.sched.start();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(setIntervalFn.mock.calls[0][1]).toBe(1234);
    expect((handles[0] as { unref: ReturnType<typeof vi.fn> }).unref).toHaveBeenCalled();
    cb();
    await vi.waitFor(() => expect(h.discardSpies.old).toHaveBeenCalledTimes(1));
    h.sched.stop();
    expect(clearIntervalFn).toHaveBeenCalledWith(handles[0]);
    expect(await h.sched.tick()).toEqual({ skipped: "stopped", discarded: [] });
    h.sched.start();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
  });
});
