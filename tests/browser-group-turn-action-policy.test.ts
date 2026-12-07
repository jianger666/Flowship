/**
 * 浏览器工具 × 群里非属主轮：每个工具 / 每个动作都得有一个「明确的判定」
 *
 * 背景（审代码 r31 P2-5）：内置浏览器的「高级调试」组改成出厂默认开之后，原来「默认关 = 群里碰不到」的那批动作
 * （browser_sources / browser_record / browser_perf / browser_clipboard……）在「同权的群非属主轮」和「属主轮里引用了外来内容」
 * （都是 scope=desktop，只拒 GROUP_OPEN_TURN_DENIED_RULES 那张静态表）里变成了可调。
 * 表里没有的动作不是「天然安全」，只是「没人判过」——所以这里把判定摆到明面上：
 *
 *   · 每个真实注册的浏览器工具、它的每个 `action` 取值，都必须落在下面两张表之一：
 *       DENIED —— 会把所有者的数据 / 授权交给 AI，必须被 groupOpenTurnToolDenied 拒（这里用真函数验证）；
 *       SAFE   —— 明确标为安全，并写明理由（这里验证它确实没被拒）；
 *   · 新增一个工具 / 动作而没来这里登记 → 红（逼着回来判一次，而不是默认放行）；
 *   · 表里登记了已经不存在的工具 / 动作 → 红（别留死条目）。
 *
 * 判定口径：「同权 = 同事」只放开任务 / 代码类权限。会把**所有者的登录身份、授权、操作记录**交给 AI 的动作不放开；
 * 页面内容与页面操作本身（snapshot / click / 读页面源码……）与同权成员本来就能做的同一档，不拦。
 * 见 flowship-tools.ts 的 GROUP_OPEN_TURN_DENIED_RULES 头注释。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { groupOpenTurnToolDenied } from "@/lib/server/flowship-tools";
import { __resetBrowserSettingsForTest } from "@/lib/server/browser/settings";
import { getBrowserTools } from "@/lib/server/browser/tools";

import { installFakeBrowser, type FakeBrowser } from "./helpers/browser-bridge-fake";

/** 整个工具都拒（入参怎么写都一样） */
const DENIED_WHOLE = ["browser_evaluate", "browser_storage", "browser_user_activity"] as const;

/** 按动作拒：给出能触发 `when` 的最小入参（动作名之外的参数） */
const DENIED_ACTIONS: Record<string, Record<string, Record<string, unknown>>> = {
  browser_network: { export_har: {} },
  browser_debug: { scope: {} },
  browser_perf: { heap_snapshot: {} },
  browser_network_rules: { mock: {} },
  browser_permissions: { grant: {}, deny: {}, reset: {} },
  browser_record: { stop: {}, export: {}, export_activity: {} },
};

/**
 * 明确标为安全的整工具（没有 action 参数的那些）。理由写短，但要写：「为什么这不会把所有者的数据 / 授权交给 AI」。
 */
const SAFE_WHOLE: Record<string, string> = {
  browser_snapshot: "页面可访问性树：页面内容，与同权成员本来就能读的同一档",
  browser_screenshot: "页面截图：页面内容，同上",
  browser_click: "页面操作，不返回所有者的数据",
  browser_hover: "页面操作，同上",
  browser_type: "页面操作（密码类字段另有拒写 / 脱敏），不返回所有者的数据",
  browser_press_key: "页面操作，同上",
  browser_select: "页面操作，同上",
  browser_scroll: "页面操作，同上",
  browser_drag: "页面操作，同上",
  browser_wait_for: "等待页面条件，只返回是否满足",
  browser_console: "页面控制台输出：页面内容，与 browser_read 同一档（工具返回里的文字已按不可信内容包装）",
  browser_ask_user_to_act:
    "请所有者亲自做一步并等他点『完成』。**有条件的安全**：返回里只有 完成 / 放弃 / 超时 + 所有者亲手填的留言（对这次请求的主动回应）；" +
    "壳侧原本还会把所有者的浏览器操作记录（含「记录输入」记下的字段内容）一并返回并标已读，群轮里由请求的 withActivity:false 关掉、server 渲染时再兜一道——" +
    "行为钉在 browser-tools.test.ts（ask_user_to_act 群轮用例）/ browser-session.test.ts（withActivity:false）/ browser-actions.test.ts（dispatch）",
  browser_fill_form: "页面操作，同 browser_type",
  browser_read: "页面正文：页面内容，同 snapshot",
  browser_inspect: "元素盒模型 / 样式 / 属性：页面内容，同 snapshot",
  browser_save:
    "把当前页存成文件（PDF / 截图 / HTML），路径由系统决定、不能指定，写进本任务自己的数据目录（browser-saves 子目录，不进系统下载目录）。" +
    "有意不单独拦：存下的文件在任务目录里，群答疑旁路（read / grep / glob 钳制在 cwd + 本任务目录，见 pi-coding-tools 的 clampBypassBasePath）也读得到——" +
    "与同目录的 events.jsonl / uploads / workspace / browser-state 同口径，Cursor 路径的 read 本来就没有路径约束（restricted-question.ts 头注释的「残余」）；见 BROWSER-AUTOMATION §24.4",
  browser_upload: "只能传任务目录 / 临时目录 / 下载目录里的文件（凭据类一律拒）；同权轮里 agent 的 shell 本来就能发出去——有意放行，见 GROUP_OPEN_TURN_DENIED_RULES 头注释",
  browser_emulate: "模拟设备 / 环境，只改当前标签页的渲染条件，不返回所有者的数据",
};

/**
 * 明确标为安全的动作（有 action 参数、且该动作不在 DENIED_ACTIONS 里）。
 * 键 = 工具名 → 动作名 → 理由。
 */
const SAFE_ACTIONS: Record<string, Record<string, string>> = {
  browser_navigate: {
    back: "页面导航",
    forward: "页面导航",
    reload: "页面导航",
  },
  browser_tabs: {
    list: "标签页标题 / 地址：页面内容，同 snapshot",
    new: "标签页管理",
    select: "标签页管理",
    close: "标签页管理",
  },
  browser_network: {
    list: "请求列表 / 头 / 状态（不含正文：include_body 与 export_har 另在 DENIED 里）",
  },
  browser_mouse: {
    move: "坐标鼠标操作，同 click",
    click: "同上",
    double_click: "同上",
    down: "同上",
    up: "同上",
    wheel: "同上",
  },
  browser_downloads: {
    list: "只含内置浏览器里下载过的文件名 / 路径（文件在下载目录），不含内容",
    wait: "等下载结束，只返回结果",
  },
  browser_dialog: {
    status: "页面弹出的 alert / confirm 状态",
    accept: "处理页面对话框",
    dismiss: "同上",
  },
  browser_permissions: {
    list: "只读现状（哪些权限开着 / 被拒过），授予 / 拒绝 / 重置另在 DENIED 里",
  },
  browser_touch: {
    tap: "触屏手势，同 click",
    long_press: "同上",
    swipe: "同上",
    pinch: "同上",
  },
  browser_clipboard: {
    write: "往剪贴板写文字（用户可见的页面操作配套），不读任何东西",
    watch_start: "开始监听『之后发生的』复制，不读现有剪贴板",
    read: "只能拿到 watch_start 之后页面『复制』按钮触发的变化，**绝不返回所有者原有的剪贴板内容**",
  },
  browser_network_rules: {
    block: "改页面请求（屏蔽），不返回数据；可执行内容的 mock 另在 DENIED 里",
    set_headers: "改页面请求头，请求头的值不会出现在任何输出里",
    fail: "制造失败，不返回数据",
    delay: "延迟请求，不返回数据",
    list: "列出规则（头的值已隐去）",
    clear: "清规则",
  },
  browser_perf: {
    start_trace: "录制性能 trace，原始数据只写任务目录、供用户在 DevTools 打开",
    stop_trace: "只返回 LCP / CLS / INP / 长任务 / 最慢请求的摘要数字",
    metrics: "堆 / DOM / 布局指标（数字）",
    coverage_start: "开始统计 JS / CSS 覆盖率",
    coverage_stop: "只返回未使用比例（数字）；堆快照另在 DENIED 里",
  },
  browser_sources: {
    list: "页面已加载的脚本 / 样式表清单：页面对任何访客公开的内容，与 browser_read / snapshot 同一档",
    get: "脚本源码（带行号），源码里的凭据名变量已遮蔽；页面公开内容，同上",
    sourcemap: "还原原始位置：页面公开内容，同上",
    issues: "浏览器报告的问题（CSP / 混合内容 / Cookie 属性 / 弃用 API），不含 Cookie 值",
  },
  browser_debug: {
    set_breakpoint: "普通断点（带 condition 的另在 DENIED 里：条件在页面里执行）",
    remove_breakpoint: "断点管理",
    list_breakpoints: "断点管理",
    pause_on_exception: "异常时暂停，不读运行时变量",
    status: "暂停位置 / 原因，不含变量值",
    step_over: "单步",
    step_into: "单步",
    step_out: "单步",
    resume: "继续执行",
  },
  browser_record: {
    start: "开始录制（面板上有提示条）：只管开始，不带操作记录",
    status: "录制状态（帧数 / 时长 / 体积）：不带操作记录",
  },
};

let fake: FakeBrowser | null = null;

beforeEach(() => {
  __resetBrowserSettingsForTest({ advancedTools: true }); // 高级调试组要开着才注册（出厂默认就是开；这里显式写出来不依赖默认值）
  fake = installFakeBrowser({});
});
afterEach(() => {
  fake?.cleanup();
  fake = null;
});

type ToolShape = { name: string; actions: string[] | null };

/** 真实注册的浏览器工具及其 action 取值（从 schema 里量出来，不是手抄） */
const realTools = (): ToolShape[] =>
  getBrowserTools({ taskId: "t_policy", readOnly: false }).map((t) => {
    const params = JSON.parse(JSON.stringify(t.parameters)) as {
      properties?: Record<string, { enum?: unknown[]; anyOf?: Array<{ const?: unknown }> }>;
    };
    const a = params.properties?.action;
    if (!a) return { name: t.name, actions: null };
    const vals = a.enum ?? a.anyOf?.map((x) => x.const);
    return { name: t.name, actions: (vals ?? []).filter((v): v is string => typeof v === "string") };
  });

describe("前提：真实工具表读得出来（防止空表让下面的对账全部空转）", () => {
  it("注册了数十个浏览器工具，高级调试组与带 action 的核心工具都在", () => {
    const tools = realTools();
    expect(tools.length).toBeGreaterThanOrEqual(30);
    const names = tools.map((t) => t.name);
    for (const n of ["browser_snapshot", "browser_evaluate", "browser_storage", "browser_record", "browser_sources", "browser_clipboard", "browser_debug"]) {
      expect(names, n).toContain(n);
    }
    expect(tools.find((t) => t.name === "browser_record")!.actions).toEqual(
      expect.arrayContaining(["start", "stop", "status", "export", "export_activity"]),
    );
  });
});

describe("每个浏览器工具、每个动作都有明确判定（进拒绝表 或 明确标为安全）", () => {
  it("没有漏判：真实工具的每个工具 / 每个 action 取值都在 DENIED 或 SAFE 里", () => {
    const missing: string[] = [];
    for (const t of realTools()) {
      if (t.actions === null) {
        const known = (DENIED_WHOLE as readonly string[]).includes(t.name) || t.name in SAFE_WHOLE;
        if (!known) missing.push(`${t.name}（整个工具）`);
        continue;
      }
      if ((DENIED_WHOLE as readonly string[]).includes(t.name)) continue;
      for (const act of t.actions) {
        const known = act in (DENIED_ACTIONS[t.name] ?? {}) || act in (SAFE_ACTIONS[t.name] ?? {});
        if (!known) missing.push(`${t.name}.${act}`);
      }
    }
    expect(
      missing,
      `这些浏览器工具 / 动作还没有「群里非属主轮」的判定：${missing.join("、")}。` +
        "会把所有者的数据 / 授权 / 操作记录交给 AI 的 → 进 flowship-tools.ts 的 GROUP_OPEN_TURN_DENIED_RULES（并在本文件 DENIED 里登记、在设置页折叠区文案里加词）；" +
        "否则在本文件 SAFE 里登记并写明理由。",
    ).toEqual([]);
  });

  it("没有死条目：表里登记的工具 / 动作都真实存在（工具改名 / 删动作后，这里要跟着清）", () => {
    const real = new Map(realTools().map((t) => [t.name, t.actions] as const));
    const stale: string[] = [];
    for (const n of DENIED_WHOLE) if (!real.has(n)) stale.push(`DENIED_WHOLE:${n}`);
    for (const n of Object.keys(SAFE_WHOLE)) {
      if (!real.has(n)) stale.push(`SAFE_WHOLE:${n}`);
      else if (real.get(n) !== null) stale.push(`SAFE_WHOLE:${n}（它其实有 action 参数，应登记到 SAFE_ACTIONS）`);
    }
    const checkActions = (label: string, table: Record<string, Record<string, unknown>>) => {
      for (const [n, acts] of Object.entries(table)) {
        const have = real.get(n);
        if (!real.has(n)) {
          stale.push(`${label}:${n}`);
          continue;
        }
        for (const act of Object.keys(acts)) {
          if (!have || !have.includes(act)) stale.push(`${label}:${n}.${act}`);
        }
      }
    };
    checkActions("DENIED_ACTIONS", DENIED_ACTIONS);
    checkActions("SAFE_ACTIONS", SAFE_ACTIONS);
    expect(stale).toEqual([]);
  });

  it("同一个动作不会既在 DENIED 又在 SAFE（判定不能自相矛盾）", () => {
    for (const [n, acts] of Object.entries(DENIED_ACTIONS)) {
      for (const act of Object.keys(acts)) {
        expect(SAFE_ACTIONS[n]?.[act], `${n}.${act}`).toBeUndefined();
      }
    }
    for (const n of DENIED_WHOLE) {
      expect(SAFE_WHOLE[n], n).toBeUndefined();
      expect(SAFE_ACTIONS[n], n).toBeUndefined();
    }
  });

  it("SAFE 条目都写了理由（不是空串 / 一个字）", () => {
    for (const [n, why] of Object.entries(SAFE_WHOLE)) expect(why.length, n).toBeGreaterThanOrEqual(6);
    for (const [n, acts] of Object.entries(SAFE_ACTIONS)) {
      for (const [act, why] of Object.entries(acts)) expect(why.length, `${n}.${act}`).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("判定与真实的拒绝函数一致（groupOpenTurnToolDenied）", () => {
  it("DENIED：整个工具被拒（不管入参）", () => {
    for (const n of DENIED_WHOLE) {
      expect(groupOpenTurnToolDenied(n, {}), n).not.toBeNull();
      expect(groupOpenTurnToolDenied(n, { action: "whatever" }), n).not.toBeNull();
    }
  });

  it("DENIED：登记的每个动作被拒", () => {
    for (const [n, acts] of Object.entries(DENIED_ACTIONS)) {
      for (const [act, extra] of Object.entries(acts)) {
        expect(groupOpenTurnToolDenied(n, { action: act, ...extra }), `${n}.${act}`).not.toBeNull();
      }
    }
  });

  it("SAFE：登记的每个工具 / 动作确实没被拒（标成安全就必须放行；想拒就挪到 DENIED 并加规则）", () => {
    for (const n of Object.keys(SAFE_WHOLE)) {
      expect(groupOpenTurnToolDenied(n, {}), n).toBeNull();
    }
    for (const [n, acts] of Object.entries(SAFE_ACTIONS)) {
      for (const act of Object.keys(acts)) {
        expect(groupOpenTurnToolDenied(n, { action: act }), `${n}.${act}`).toBeNull();
      }
    }
  });
});
