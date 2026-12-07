"use strict";
/**
 * 标签页闲置回收（Memory Saver）真机 e2e（真实 Electron 42 + 真实 WebContentsView / 渲染进程 + 真实 CDP）。
 *
 * 单测里的假 tab 证明不了「渲染进程真的被杀、再复活」，这里用真进程验：
 *   - 回收 = 渲染进程在操作系统层面真的没了（process.kill(pid, 0) 失败、app.getAppMetrics 里 Tab 进程变少、内存合计下降），
 *     URL / 标题还在，且不当崩溃（tab.crashed 为假、日志是「渲染进程已回收」而不是「页面进程退出」）；
 *   - 前台标签不回收；刚离开前台 / 刚卸载面板的标签从那一刻起重新计时；面板卸载后激活标签也可回收；
 *   - 唤醒：AI 切换（tabs select）→ 自动 reload（不新增历史、服务端只多收一次 GET）、滚动位置恢复、CDP 自愈（snapshot / evaluate 可用）、
 *     结果里带一次 revived；用户在面板里点开（browser:selectTab）同样唤醒、但不登记给 AI；关闭已回收的标签不复活它；
 *     对已回收的标签直接 navigate：先唤醒再导航；
 *   - 豁免：填了一半的表单（输入框 / 文本域 / 复选框 / 下拉 / contenteditable，真 DOM 探针）、React 式受控输入框（defaultValue 被同步成当前值，
 *     只有页内输入追踪器看得见）/ 吞内容的隐藏编辑器 / iframe 里的输入框、保活站点（host:port）、正在播放的音频、AI 操作在飞、
 *     OAuth 式弹窗与来源页、POST 结果页（收了再 GET 重载会换成另一份内容）；
 *   - 会话里的 AI 动作（覆盖层亮灭）不会把已回收的标签顺手唤醒；
 *   - 预算与批量：aggressive 档后台标签超出预算时按最久未用先收（reason=budget），每轮最多回收 4 个；off 档不回收；坏值回落 balanced；
 *   - 唤醒之后真的崩溃仍按崩溃处理（回收标记没有外泄）。
 *
 * 「闲置」靠把 Date.now 往后拨来造：必须在创建 manager 之前装好（tab / session / 调度器都在构造时按当时的 Date.now 取时钟）；
 * 调度器的定时器不启动（没有接 server 通道），脚本手动调 manager.lifecycleTick()。脚本自己的超时判断一律用真时钟。
 * 音频那一节依赖本机能起音频播放，起不来（没有音频设备 / 自动播放被拦）就跳过，不算失败。
 *
 * 只能经启动器运行（AGENTS.md「跑无头 Electron 脚本必须走启动器」）：
 *   node scripts/browser-e2e/run.mjs scripts/browser-e2e/tab-discard.cjs --timeout 240
 *
 * 临时 userData、窗口 show:false、本地 http fixture（127.0.0.1 随机端口）；不碰 Flowship / FlowshipTest 与 8676/8776/8876。
 */
const { app, BrowserWindow, WebContentsView, session, ipcMain, nativeImage } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "fs-browser-tab-discard-"));
const USERDATA = path.join(TMP, "userdata");
fs.mkdirSync(USERDATA, { recursive: true });
app.setPath("userData", USERDATA);
app.setPath("downloads", path.join(TMP, "downloads"));
app.on("window-all-closed", () => {});

const results = [];
const check = (id, name, ok, detail) => {
  results.push({ id, name, ok: !!ok });
  console.log(`SMOKE ${ok ? "PASS" : "FAIL"} ${id} ${name}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};
/** 环境限制（没有音频设备之类）：不算通过也不算失败 */
const skip = (id, name, why) => {
  console.log(`SMOKE SKIP ${id} ${name}（${why}）`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 清临时目录（含 userData）。正常收尾和脚本抛错两条出口都要走它（tests/browser-emulation-fit.test.ts 的 FATAL 出口契约钉着）。
// best-effort：Chromium 退出前可能还在写缓存，偶发 ENOTEMPTY / EBUSY——先销毁剩下的窗口再重试几次，仍清不掉只告警，不改退出码；可重复调用
const cleanupTmp = () => {
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      w.destroy();
    } catch {
      /* 已销毁 */
    }
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    console.warn("SMOKE WARN 临时目录没清掉（不影响结果）：", err && err.message ? err.message : err);
  }
};

// 真时钟：下面会把 Date.now 拨快，脚本自己的超时 / 耗时判断必须绕开它
const realNow = Date.now.bind(Date);

/** 轮询直到 fn 返回真值（或超时返回最后一次的值）；用真时钟计时 */
const waitFor = async (fn, ms = 5000, step = 100) => {
  const end = realNow() + ms;
  let last;
  for (;;) {
    try {
      last = await fn();
    } catch (e) {
      last = undefined;
    }
    if (last) return last;
    if (realNow() >= end) return last;
    await sleep(step);
  }
};

/** 1 秒的静音 WAV（8kHz / 16bit / 单声道）：音频那一节的素材，不依赖任何外部文件 */
const silentWav = () => {
  const rate = 8000;
  const samples = rate;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
};
const WAV = silentWav();

/** fixture：每个请求记一行 `METHOD /path?query`（hits），页面都带 no-store，免得 reload 走缓存让「服务端只多一次 GET」的核对失真 */
const makeServer = (hits) =>
  http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    hits.push(`${req.method} ${u.pathname}${u.search}`);
    res.setHeader("cache-control", "no-store");
    const html = (title, body) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`);
    };
    switch (u.pathname) {
      case "/page": {
        const n = u.searchParams.get("n") || "0";
        return html(`P${n}`, `<h1>page ${n}</h1><div style="height:6000px">tall</div>`);
      }
      case "/dirty":
        return html(
          "D",
          `<input id="i" type="text" value=""><textarea id="t"></textarea><input id="c" type="checkbox">` +
            `<select id="s"><option value="a" selected>a</option><option value="b">b</option></select><div id="e" contenteditable="true"></div>`,
        );
      case "/controlled":
        // React 式受控输入框：每次输入后把 defaultValue 同步成当前值（react-dom 的 updateInput → setDefaultValue），「值 ≠ 默认值」永远看不出
        return html(
          "CTL",
          `<input id="i" type="text"><textarea id="t"></textarea>` +
            `<script>for (const id of ['i', 't']) { const el = document.getElementById(id); el.addEventListener('input', () => { el.defaultValue = el.value; }); }</script>`,
        );
      case "/editor":
        // Monaco / CodeMirror 5 式的隐藏 textarea：内容被编辑器自己的模型拿走，输入框每次输入后立刻被清空
        return html(
          "EDITOR",
          `<textarea id="t"></textarea>` +
            `<script>const t = document.getElementById('t'); window.__model = ''; t.addEventListener('input', () => { window.__model += t.value; t.value = ''; });</script>`,
        );
      case "/framed":
        return html("FRAMED", `<iframe id="f" src="/controlled" style="width:400px;height:200px"></iframe>`);
      case "/form":
        return html("FORM", `<form method="POST" action="/submit"><input type="hidden" name="k" value="v"><button type="submit">go</button></form>`);
      case "/submit":
        // 读空请求体再回：POST 与 GET 回不同的标题，脚本据此分辨唤醒走的是 reload 重新提交、还是 GET 兜底
        req.on("data", () => {});
        req.on("end", () => html(req.method === "POST" ? "POSTED" : "GOT", `<h1>${req.method} result</h1>`));
        return;
      case "/opener":
        return html("OPENER", `<button id="go" aria-label="open popup" onclick="window.__pop = window.open('/popup', 'oauthwin')">open popup</button>`);
      case "/popup":
        return html("POPUP", "<h1>popup</h1>");
      case "/slow":
        // 慢响应：让 AI 的 navigate 在飞一阵子（会话处于「AI 操作中」）
        setTimeout(() => html("SLOW", "<h1>slow</h1>"), 2500);
        return;
      case "/audio":
        return html("AUDIO", `<audio id="a" src="/silence.wav" loop></audio><script>document.getElementById('a').play().catch(function () {});</script>`);
      case "/silence.wav":
        res.setHeader("content-type", "audio/wav");
        return res.end(WAV);
      default:
        res.statusCode = 404;
        return res.end();
    }
  });

const main = async () => {
  await app.whenReady();

  const errors = [];
  process.on("uncaughtException", (e) => errors.push(String((e && e.stack) || e)));
  process.on("unhandledRejection", (e) => errors.push(String((e && e.stack) || e)));

  // 假时钟：必须在创建 manager 之前装好
  let skewMs = 0;
  Date.now = () => realNow() + skewMs;
  const skewMin = (m) => {
    skewMs += m * 60_000;
  };

  const hits = [];
  const hitCount = (line) => hits.filter((h) => h === line).length;
  const srv1 = makeServer(hits);
  const srv2 = makeServer(hits);
  await new Promise((r) => srv1.listen(0, "127.0.0.1", r));
  await new Promise((r) => srv2.listen(0, "127.0.0.1", r));
  const port1 = srv1.address().port;
  const port2 = srv2.address().port;
  const base = `http://127.0.0.1:${port1}`;
  const base2 = `http://127.0.0.1:${port2}`;

  const mod = await import(pathToFileURL(path.resolve(__dirname, "../../electron-app/browser/index.mjs")).href);

  const mainWin = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { sandbox: true } });
  await mainWin.loadURL("about:blank");

  // 包一层真 ipcMain：留一份处理函数，脚本里像渲染进程那样调 browser:attach / browser:selectTab / browser:detach
  const ipcHandlers = new Map();
  const ipcSpy = {
    handle: (n, f) => {
      ipcHandlers.set(n, f);
      return ipcMain.handle(n, f);
    },
    on: (...a) => ipcMain.on(...a),
    removeHandler: (...a) => {
      ipcHandlers.delete(a[0]);
      return ipcMain.removeHandler(...a);
    },
    removeListener: (...a) => ipcMain.removeListener(...a),
  };
  const ipcCall = (n, ...a) => ipcHandlers.get(n)({ senderFrame: { url: "x" } }, ...a);

  const logs = [];
  const manager = mod.createBrowserManager({
    app,
    BrowserWindow,
    WebContentsView,
    session,
    ipcMain: ipcSpy,
    nativeImage,
    getMainWindow: () => (mainWin.isDestroyed() ? null : mainWin),
    isAppUrl: (u) => /:9\//.test(u), // 假的「应用端口」9：fixture 的随机端口不会被拦
    isTrustedIpcSender: () => true,
    log: (m) => {
      logs.push(String(m));
      console.log("  [log]", m);
    },
  });
  manager.onConfig({ evaluateEnabled: true, maxTabs: 30, tabSaver: "balanced", tabSaverKeepAlive: [] });
  manager.registerIpc();

  const BOUNDS = { x: 0, y: 0, width: 800, height: 500 };

  /** 一个任务（= 一个浏览器会话）的操作句柄；`tab(id)` 只观察、不算使用（不会 touch / 唤醒） */
  const task = (taskId) => {
    const call = (op, args = {}) => manager.dispatch(op, args, { taskId });
    const sess = () => manager.getSession(taskId);
    const list = async () => (await call("tabs", { action: "list" })).tabs;
    return {
      taskId,
      call,
      sess,
      list,
      info: async (id) => (await list()).find((t) => t.id === id),
      tab: (id) => sess().getTab(id, { touch: false }),
      ev: async (expr, tabId) => (await call("evaluate", { expression: expr, ...(tabId ? { tabId } : {}) })).value,
      open: async (url) => (await call("tabs", { action: "new", url })).activeTabId,
      attach: () => ipcCall("browser:attach", taskId, BOUNDS),
      end: () => call("close_session"),
      key: (id) => `${taskId}:${id}`,
    };
  };

  const tick = () => manager.lifecycleTick();
  const keysOf = (r) => (r.discarded || []).map((d) => d.key).sort();
  const sameSet = (got, want) => JSON.stringify([...got].sort()) === JSON.stringify([...want].sort());

  const tabProcs = () => app.getAppMetrics().filter((m) => m.type === "Tab");
  const tabMemMB = () => Math.round(tabProcs().reduce((n, m) => n + ((m.memory && m.memory.workingSetSize) || 0), 0) / 1024);
  const alive = (pid) => {
    if (!(pid > 0)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return !!e && e.code === "EPERM";
    }
  };
  const pidOf = (tab) => tab.wc.getOSProcessId();
  /**
   * 标签彻底恢复：不再是回收态，且没有任何一项豁免（waking / discarding / cdp-not-ready / loading / crashed 都算）、标题对。
   * 只看 discarded 为假不够：唤醒一开始（同步前缀）就把它清掉了，那时 reload 还没发、旧进程的退出事件也可能还没到。
   */
  const revived = (tab, title) => waitFor(() => tab.discarded === false && tab.discardBlockers().length === 0 && tab.wc.getTitle() === title, 10_000);

  // ───────── ① 回收：前台豁免 + 真杀渲染进程 + 不当崩溃 ─────────
  const a = task("e2e-sv-1");
  await a.call("navigate", { url: `${base}/page?n=1` });
  await a.open(`${base}/page?n=2`);
  await a.open(`${base}/page?n=3`);
  const [A1, A2, A3] = (await a.list()).map((t) => t.id);
  await a.attach();
  check(
    "s1-setup",
    "三个标签各自起了独立渲染进程，面板挂着、激活的是第三个",
    !!A3 && new Set([A1, A2, A3].map((id) => pidOf(a.tab(id)))).size === 3 && (await a.info(A3)).isActive === true && a.sess().attached === true,
    { A1, A2, A3 },
  );
  const scrollSet = await a.tab(A1).wc.executeJavaScript("window.scrollTo(0, 1500), window.scrollY");
  check("s1-scroll-set", "第一个标签先滚到 1500（后面验证唤醒后滚动位置恢复）", scrollSet === 1500, { scrollSet });
  const pidA1 = pidOf(a.tab(A1));
  const pidA2 = pidOf(a.tab(A2));
  const pidA3 = pidOf(a.tab(A3));
  const histA1 = a.tab(A1).wc.navigationHistory.getAllEntries().length;
  const getsA1 = hitCount("GET /page?n=1");
  const procsBefore = tabProcs().length;
  const memBefore = tabMemMB();

  skewMin(20);
  const r1 = await tick();
  check("s1-plan", "闲置 20 分钟后一轮检查：收掉后台的前两个（reason=idle），前台第三个不动", sameSet(keysOf(r1), [a.key(A1), a.key(A2)]) && r1.discarded.every((d) => d.reason === "idle"), r1);
  const gone = await waitFor(() => !alive(pidA1) && !alive(pidA2), 6000);
  check("s1-os-process-gone", "两个被回收标签的渲染进程在操作系统层面真的没了；前台标签的进程还活着", !!gone && alive(pidA3), { pidA1, pidA2, pidA3 });
  await waitFor(() => tabProcs().length === procsBefore - 2, 5000);
  const procsAfter = tabProcs().length;
  const memAfter = tabMemMB();
  check(
    "s1-metrics",
    `app.getAppMetrics：Tab 进程 ${procsBefore} → ${procsAfter}（少 2 个），渲染内存合计 ${memBefore}MB → ${memAfter}MB（至少少 30MB）`,
    procsAfter === procsBefore - 2 && memBefore - memAfter >= 30,
    { procsBefore, procsAfter, memBefore, memAfter },
  );
  const list1 = await a.list();
  const i1 = list1.find((t) => t.id === A1);
  const i2 = list1.find((t) => t.id === A2);
  const i3 = list1.find((t) => t.id === A3);
  check(
    "s1-flags",
    "tabs list：被回收的带 discarded:true、URL 与标题还在；前台的不带",
    i1.discarded === true && i2.discarded === true && i3.discarded === undefined && i1.url.endsWith("/page?n=1") && i1.title === "P1" && i2.title === "P2" && i3.isActive === true,
    { i1: [i1.discarded, i1.title], i2: [i2.discarded, i2.title], i3: [i3.discarded, i3.isActive] },
  );
  const uiState = await ipcCall("browser:getState", a.taskId);
  const uiA1 = uiState && Array.isArray(uiState.tabs) ? uiState.tabs.find((t) => t.id === A1) : null;
  const uiA3 = uiState && Array.isArray(uiState.tabs) ? uiState.tabs.find((t) => t.id === A3) : null;
  check(
    "s1-ui-state",
    "面板拿到的状态（browser:getState）里被回收的标签带 discarded:true、前台的不带——标签条的月亮徽章就靠它",
    !!uiA1 && uiA1.discarded === true && !!uiA3 && uiA3.discarded === undefined,
    { a1: uiA1 && uiA1.discarded, a3: uiA3 && uiA3.discarded },
  );
  check(
    "s1-not-crash",
    "回收不当崩溃：tab.crashed 为假；日志是「渲染进程已回收（闲置）」而不是「页面进程退出」",
    a.tab(A1).crashed === false &&
      logs.some((l) => l.includes(`[browser:${A1}] 渲染进程已回收（闲置）`)) &&
      !logs.some((l) => l.includes(`[browser:${A1}] 页面进程退出`)) &&
      !logs.some((l) => l.includes(`[browser:${A2}] 页面进程退出`)),
    { crashed: a.tab(A1).crashed },
  );

  // ───────── ② AI 唤醒：reload / 滚动恢复 / CDP 自愈 / revived 只给一次 ─────────
  const wakeAt = realNow();
  const sel = await a.call("tabs", { action: "select", tabId: A1 });
  const probe = String(await a.ev("document.readyState + '|' + document.title + '|' + Math.round(window.scrollY)", A1));
  const wakeMs = realNow() - wakeAt;
  const [readyState, wokeTitle, wokeScroll] = probe.split("|");
  check("s2-revived", "AI 切到已回收的标签：结果带 revived（只含这一个标签）", Array.isArray(sel.revived) && sel.revived.length === 1 && sel.revived[0].tabId === A1, sel.revived);
  check("s2-page-back", `唤醒后页面回来了（readyState=complete、标题 P1），选中到可用共 ${wakeMs}ms（没有卡到 10 秒超时）`, readyState === "complete" && wokeTitle === "P1" && wakeMs < 5000, { probe, wakeMs });
  check("s2-scroll", `滚动位置恢复到 ${scrollSet}（reload 本身不恢复，由我们补）`, Math.abs(Number(wokeScroll) - scrollSet) <= 2, { wokeScroll });
  check("s2-history", "reload 不新增历史记录", a.tab(A1).wc.navigationHistory.getAllEntries().length === histA1, { histA1 });
  check("s2-one-get", "服务端只多收到一次该页面的 GET（一次 reload）", hitCount("GET /page?n=1") === getsA1 + 1, { before: getsA1, after: hitCount("GET /page?n=1") });
  const pidA1b = pidOf(a.tab(A1));
  check("s2-new-process", "复活后是新的渲染进程（pid 变了且活着），Tab 进程数 +1", pidA1b > 0 && pidA1b !== pidA1 && alive(pidA1b) && tabProcs().length === procsAfter + 1, { pidA1, pidA1b });
  const snap = await a.call("snapshot", { tabId: A1 });
  check("s2-cdp-heal", "CDP 自愈：唤醒后 snapshot 读得到页面内容", /page 1/.test(String(snap.text)), { head: String(snap.text).slice(0, 80) });
  const next = await a.call("tabs", { action: "list" });
  check("s2-revived-once", "revived 只给一次：下一条结果不再带", next.revived === undefined, { revived: next.revived });
  check(
    "s2-flags-cleared",
    "唤醒后该标签不再带 discarded；没碰过的另一个仍是 discarded",
    (await a.info(A1)).discarded === undefined && (await a.info(A2)).discarded === true,
  );

  // ───────── ③ 用户唤醒：同样复活但不登记给 AI；刚离开前台的重新计时 ─────────
  await ipcCall("browser:selectTab", a.taskId, A2);
  const woke2 = await revived(a.tab(A2), "P2");
  check("s3-user-wake", "用户在面板里点开已回收的标签：自动重新加载、成为激活标签", !!woke2 && (await a.info(A2)).isActive === true, { title: a.tab(A2).wc.getTitle() });
  check(
    "s3-user-wake-cdp",
    "用户唤醒后 CDP 会话已重建（cdpReady 为真、没有 cdp-not-ready 豁免），不必等 AI 操作来帮它自愈——否则这个标签从此再也回收不了",
    a.tab(A2).cdpReady === true && !a.tab(A2).discardBlockers().includes("cdp-not-ready"),
    { cdpReady: a.tab(A2).cdpReady, blockers: a.tab(A2).discardBlockers() },
  );
  check(
    "s3-no-note",
    "用户点开的唤醒不登记给 AI：revivedNotes 为空、下一条 AI 结果不带 revived",
    a.sess().revivedNotes.length === 0 && (await a.call("tabs", { action: "list" })).revived === undefined,
    { notes: a.sess().revivedNotes.length },
  );
  check("s3-left-front-touch", "刚离开前台的标签（A1）从离开那一刻重新计时", Date.now() - a.tab(A1).lastUsedAt < 10_000, { idleMs: Date.now() - a.tab(A1).lastUsedAt });

  // ───────── ④ 刚用过的不收；关已回收标签不复活；面板卸载 / 挂回 ─────────
  const rFresh = await tick();
  check("s4-fresh-kept", "刚用过 / 刚离开前台的标签（A1、A3）这一轮不被收", rFresh.discarded.length === 0, rFresh);
  skewMin(20);
  const nBeforeLeave = tabProcs().length;
  const r4 = await tick();
  check("s4-leave-front", "再闲置 20 分钟：离开前台的 A1、A3 被收，前台的 A2 不动", sameSet(keysOf(r4), [a.key(A1), a.key(A3)]) && (await a.info(A2)).discarded === undefined, r4);
  await waitFor(() => tabProcs().length === nBeforeLeave - 2, 5000);
  const nBeforeClose = tabProcs().length;
  const getsA3 = hitCount("GET /page?n=3");
  await a.call("tabs", { action: "close", tabId: A3 });
  await sleep(500);
  check(
    "s4-close-no-wake",
    "关闭已回收的标签不复活它：没有新渲染进程、服务端没收到该页面的新请求，标签已摘掉",
    tabProcs().length === nBeforeClose && hitCount("GET /page?n=3") === getsA3 && !(await a.list()).some((t) => t.id === A3),
    { procs: tabProcs().length, nBeforeClose },
  );
  await ipcCall("browser:detach", a.taskId);
  const rDet0 = await tick();
  check("s4-detach-touch", "面板卸载那一刻起重新计时：刚卸载时激活标签不被收", a.sess().attached === false && rDet0.discarded.length === 0, rDet0);
  skewMin(20);
  const blockersBeforeDet = a.sess().lifecycleSnapshot().filter((s) => s.tabId === A2).map((s) => s.blockers);
  const rDet = await tick();
  check(
    "s4-detach-discard",
    "面板卸载后再闲置：激活标签也会被收（没人在看了）——它是用户点开唤醒的，没有 AI 操作帮它重建 CDP，也得能被再次回收",
    sameSet(keysOf(rDet), [a.key(A2)]),
    { rDet, blockersBeforeDet },
  );
  await a.attach();
  const woke2b = await revived(a.tab(A2), "P2");
  check("s4-attach-wakes", "面板重新挂上：被回收的激活标签立刻复活", !!woke2b && alive(pidOf(a.tab(A2))), { title: a.tab(A2).wc.getTitle() });

  // ───────── ⑤ 唤醒之后真的崩溃，仍按崩溃处理 ─────────
  const victim = a.tab(A2);
  victim.wc.forcefullyCrashRenderer();
  const crashed = await waitFor(() => victim.crashed === true, 6000);
  check("s5-real-crash", "唤醒之后真的崩溃仍按崩溃处理（tab.crashed 为真、日志是「页面进程退出」）：回收标记没有外泄", !!crashed && logs.some((l) => l.includes(`[browser:${A2}] 页面进程退出`)), { crashed: victim.crashed });
  await a.end();

  // ───────── ⑥ 豁免：填了一半的表单（真 DOM 探针）+ 每轮最多收 4 个 ─────────
  const b = task("e2e-sv-2");
  await b.call("navigate", { url: `${base}/page?n=10` });
  const VARIANTS = ["input", "textarea", "checkbox", "select", "editable"];
  const MAKE_DIRTY = {
    input: "document.getElementById('i').value = 'draft'",
    textarea: "document.getElementById('t').value = 'draft'",
    checkbox: "document.getElementById('c').checked = true",
    select: "document.getElementById('s').value = 'b'",
    editable: "document.getElementById('e').textContent = 'draft'",
  };
  const REVERT = {
    input: "document.getElementById('i').value = ''",
    textarea: "document.getElementById('t').value = ''",
    checkbox: "document.getElementById('c').checked = false",
    select: "document.getElementById('s').value = 'a'",
    editable: "document.getElementById('e').textContent = ''",
  };
  const bControl = (await b.list())[0].id;
  const bVar = {};
  for (const v of VARIANTS) bVar[v] = await b.open(`${base}/dirty?v=${v}`);
  await b.open(`${base}/page?n=11`);
  await b.attach();
  for (const v of VARIANTS) await b.tab(bVar[v]).wc.executeJavaScript(MAKE_DIRTY[v]);
  skewMin(20);
  const r6 = await tick();
  check(
    "s6-dirty-kept",
    "五种填了一半的表单（输入框 / 文本域 / 复选框 / 下拉 / contenteditable）都不被收，只收了没动过的对照标签",
    sameSet(keysOf(r6), [b.key(bControl)]) && VARIANTS.every((v) => b.tab(bVar[v]).discarded === false),
    { discarded: keysOf(r6), kept: VARIANTS.filter((v) => b.tab(bVar[v]).discarded === false) },
  );
  for (const v of VARIANTS) await b.tab(bVar[v]).wc.executeJavaScript(REVERT[v]);
  // 被探针拒绝过的标签有 5 分钟冷却（评审 r51 P2-4：不让同几个有草稿的标签每 30 秒占一次探测名额）：还原后立刻再检查，它们不会被碰
  const rCool = await tick();
  check("s6-cooldown", "还原之后立刻再检查：刚被拒绝过的五个标签在冷却中，不被碰", rCool.discarded.length === 0 && VARIANTS.every((v) => b.tab(bVar[v]).discarded === false), { discarded: keysOf(rCool) });
  skewMin(6);
  const r7 = await tick();
  const r8 = await tick();
  check(
    "s6-cap-4",
    "还原之后五个都被收；一轮最多 4 个（4 + 1 分两轮）",
    r7.discarded.length === 4 && r8.discarded.length === 1 && sameSet([...keysOf(r7), ...keysOf(r8)], VARIANTS.map((v) => b.key(bVar[v]))),
    { first: r7.discarded.length, second: r8.discarded.length },
  );
  await b.end();

  // ───────── ⑦ 豁免：保活站点（host:port） ─────────
  const c = task("e2e-sv-3");
  await c.call("navigate", { url: `${base2}/page?n=20` }); // 保活站点（端口 port2）
  const cKeep = (await c.list())[0].id;
  const cOther = await c.open(`${base}/page?n=21`);
  await c.open(`${base}/page?n=22`);
  await c.attach();
  manager.onConfig({ tabSaverKeepAlive: [`127.0.0.1:${port2}`] });
  skewMin(20);
  const r9 = await tick();
  check("s7-keepalive", "保活清单里的站点（127.0.0.1:端口）不被收，同主机别的端口照收", sameSet(keysOf(r9), [c.key(cOther)]) && c.tab(cKeep).discarded === false, r9);
  manager.onConfig({ tabSaverKeepAlive: [] });
  const r10 = await tick();
  check("s7-keepalive-cleared", "清空保活清单后，下一轮就收掉它", sameSet(keysOf(r10), [c.key(cKeep)]), r10);
  await c.end();

  // ───────── ⑧ POST 结果页：不收（收了再 GET 重载拿到的是另一份内容，评审 r51 P2-3），也绝不重新提交 ─────────
  const d = task("e2e-sv-4");
  await d.call("navigate", { url: `${base}/form` });
  const dPost = (await d.list())[0].id;
  await d.tab(dPost).wc.executeJavaScript("document.forms[0].submit()");
  const posted = await waitFor(() => d.tab(dPost).wc.getTitle() === "POSTED" && !d.tab(dPost).wc.isLoading(), 8000);
  await d.open(`${base}/page?n=40`);
  await d.attach();
  skewMin(20);
  const r11 = await tick();
  const dSnap = d.sess().lifecycleSnapshot().find((x) => x.tabId === dPost);
  check("s8-post-exempt", "POST 结果页不被回收（non-get 豁免），闲置 20 分钟也不动", !!posted && r11.discarded.length === 0 && d.tab(dPost).discarded === false && !!dSnap && dSnap.blockers.includes("non-get"), { posted: !!posted, r11, blockers: dSnap && dSnap.blockers });
  const afterTitle = String(await d.ev("document.title + '|' + location.pathname", dPost));
  check("s8-post-intact", "结果页内容原样（标题仍是 POSTED），服务端 POST 次数始终是 1、没有对它发过 GET", afterTitle === "POSTED|/submit" && hitCount("POST /submit") === 1 && hitCount("GET /submit") === 0, { afterTitle, posts: hitCount("POST /submit"), gets: hitCount("GET /submit") });
  await d.end();

  // ───────── ⑨ 预算：aggressive 档后台标签超出预算 → 最久未用先收；批量 4 个一轮 ─────────
  manager.onConfig({ tabSaver: "aggressive" });
  const e = task("e2e-sv-5");
  await e.call("navigate", { url: `${base}/page?n=50` });
  for (let i = 1; i <= 7; i += 1) await e.open(`${base}/page?n=${50 + i}`);
  const eIds = (await e.list()).map((t) => t.id);
  await e.attach();
  skewMin(3); // 比 capIdleMs（2 分钟）久、比 idleMs（5 分钟）短：只有「预算」会触发
  const r12 = await tick();
  check(
    "s9-budget",
    "后台 7 个 > 预算 5：只收超出的 2 个，是最久没用的前两个，reason=budget",
    sameSet(keysOf(r12), [e.key(eIds[0]), e.key(eIds[1])]) && r12.discarded.every((x) => x.reason === "budget"),
    r12,
  );
  skewMin(3); // 累计 6 分钟，超过 idleMs
  const r13 = await tick();
  const r14 = await tick();
  check(
    "s9-idle-batches",
    "超过闲置阈值后剩下的 5 个后台标签 4 + 1 分两轮收完（reason=idle），前台那个始终不动",
    r13.discarded.length === 4 && r14.discarded.length === 1 && [...r13.discarded, ...r14.discarded].every((x) => x.reason === "idle") && (await e.info(eIds[7])).discarded === undefined,
    { first: r13.discarded.length, second: r14.discarded.length },
  );
  await e.end();
  manager.onConfig({ tabSaver: "balanced" });

  // ───────── ⑩ off 档 / 坏值回落 / 对已回收标签直接 navigate ─────────
  const f = task("e2e-sv-6");
  await f.call("navigate", { url: `${base}/page?n=60` });
  const fOld = (await f.list())[0].id;
  await f.open(`${base}/page?n=61`);
  await f.attach();
  skewMin(20);
  manager.onConfig({ tabSaver: "off" });
  const rOff = await tick();
  check("s10-off", "off 档：调度器直接跳过，闲置再久也不收", rOff.skipped === "off" && rOff.discarded.length === 0 && f.tab(fOld).discarded === false, rOff);
  manager.onConfig({ tabSaver: "turbo" }); // 坏值
  const rBad = await tick();
  check("s10-bad-value", "坏值回落默认 balanced：照常回收", sameSet(keysOf(rBad), [f.key(fOld)]), rBad);
  await f.call("navigate", { url: `${base}/page?n=62`, tabId: fOld });
  const navTitle = String(await f.ev("document.title", fOld));
  check("s10-navigate-discarded", "对已回收的标签直接 navigate：先唤醒再导航，最终落在新地址", navTitle === "P62" && (await f.info(fOld)).discarded === undefined, { navTitle });
  await f.end();

  // ───────── ⑪ 豁免：OAuth 式弹窗与来源页 ─────────
  const g = task("e2e-sv-7");
  await g.call("navigate", { url: `${base}/opener` });
  const gOpener = (await g.list())[0].id;
  const refOf = (text, name) => {
    for (const line of String(text).split("\n")) {
      if (line.includes(name)) {
        const m = /\[ref=(e\d+)\]/.exec(line);
        if (m) return m[1];
      }
    }
    return null;
  };
  const gSnap = await g.call("snapshot", { tabId: gOpener });
  const gRef = refOf(gSnap.text, "open popup");
  if (gRef) await g.call("click", { ref: gRef, tabId: gOpener });
  const adopted = await waitFor(async () => (await g.list()).length === 2, 6000);
  const gPop = adopted ? (await g.list()).find((t) => t.id !== gOpener).id : null;
  await g.open(`${base}/page?n=71`);
  await g.attach();
  skewMin(20);
  const gSnaps = g.sess().lifecycleSnapshot();
  const blockersOf = (id) => (gSnaps.find((s) => s.tabId === id) || { blockers: [] }).blockers;
  const r15 = await tick();
  check(
    "s11-popup-kept",
    "弹窗与它的来源页（共用渲染进程）都不被收：来源页 has-popup、弹窗 popup",
    !!gPop && r15.discarded.length === 0 && blockersOf(gOpener).includes("has-popup") && blockersOf(gPop).includes("popup"),
    { opener: blockersOf(gOpener), popup: gPop ? blockersOf(gPop) : null, sharedPid: gPop ? pidOf(g.tab(gOpener)) === pidOf(g.tab(gPop)) : null },
  );
  if (gPop) await g.call("tabs", { action: "close", tabId: gPop });
  const r16 = await tick();
  check("s11-popup-closed", "弹窗关掉后，来源页恢复可回收", sameSet(keysOf(r16), [g.key(gOpener)]), r16);
  await g.end();

  // ───────── ⑫ 豁免：AI 操作在飞 ─────────
  const h = task("e2e-sv-8");
  await h.call("navigate", { url: `${base}/page?n=80` });
  const hOld = (await h.list())[0].id;
  const hFront = await h.open(`${base}/page?n=81`);
  skewMin(20);
  // navigate 是动作类 op（会话进入「AI 操作中」，activeOps > 0）：让前台标签慢慢加载，期间整个会话——包括闲置了 20 分钟的 hOld——都不能收。
  // （wait_for timeMs 之类只读 op 不算动作：不进「AI 操作中」，所以不能拿它当「在飞」的样本）
  const slowNav = h.call("navigate", { url: `${base}/slow`, tabId: hFront });
  const inFlight = await waitFor(() => h.sess().activeOps > 0, 3000);
  const rBusy = await tick();
  check("s12-busy", "AI 动作在飞时整个会话都不收（hOld 闲置 20 分钟也不动）", !!inFlight && rBusy.discarded.length === 0 && h.tab(hOld).discarded === false, { inFlight: !!inFlight, rBusy });
  await slowNav;
  const rAfterBusy = await tick();
  check("s12-after-busy", "动作结束后的下一轮就收（刚用过的 hFront 不收）", sameSet(keysOf(rAfterBusy), [h.key(hOld)]), rAfterBusy);
  await h.end();

  // ───────── ⑬ 豁免：正在播放的音频（本机起不来音频就跳过） ─────────
  const m = task("e2e-sv-9");
  await m.call("navigate", { url: `${base}/audio` });
  const mTab = (await m.list())[0].id;
  await m.open(`${base}/page?n=90`);
  await m.attach();
  const playing = await waitFor(() => m.tab(mTab).mediaPlaying === true, 5000);
  if (!playing) {
    skip("s13-media", "正在播放的标签不被收 / 暂停后恢复可回收", "本机没起来音频播放（没有音频设备或自动播放被拦）");
  } else {
    skewMin(20);
    const r17 = await tick();
    check("s13-media-kept", "正在播放音频的标签不被收（media）", r17.discarded.length === 0 && m.sess().lifecycleSnapshot().find((s) => s.tabId === mTab).blockers.includes("media"), r17);
    await m.tab(mTab).wc.executeJavaScript("document.getElementById('a').pause()");
    const stopped = await waitFor(() => m.tab(mTab).mediaPlaying === false, 5000);
    const r18 = await tick();
    check("s13-media-paused", "暂停之后的下一轮就收", !!stopped && sameSet(keysOf(r18), [m.key(mTab)]), r18);
  }
  await m.end();

  // ───────── ⑭ 评审 r51 P1：框架同步了 defaultValue 的受控输入框 / 吞内容的隐藏编辑器 / iframe 里的输入框 ─────────
  const k = task("e2e-sv-14");
  await k.call("navigate", { url: `${base}/page?n=140` });
  const kPlain = (await k.list())[0].id; // 没敲过字的对照
  const kCtl = await k.open(`${base}/controlled`);
  const kEditor = await k.open(`${base}/editor`);
  const kFramed = await k.open(`${base}/framed`);
  await k.open(`${base}/page?n=141`);
  await k.attach();
  // 真实的 trusted 输入：先聚焦，再让浏览器自己插入文字（CDP Input.insertText 产生的 input 事件 isTrusted 为真，与用户在面板里打字同类）
  const typeInto = async (tabId, targetExpr, text) => {
    const t = k.tab(tabId);
    await t.wc.executeJavaScript(`${targetExpr}.focus()`);
    await t.send("Input.insertText", { text });
  };
  const IFRAME_INPUT = "document.getElementById('f').contentDocument.getElementById('i')";
  await waitFor(() => k.tab(kFramed).wc.executeJavaScript(`!!${IFRAME_INPUT}`), 5000);
  await typeInto(kCtl, "document.getElementById('i')", "写了一半的评论");
  await typeInto(kEditor, "document.getElementById('t')", "const x = 1");
  await typeInto(kFramed, IFRAME_INPUT, "iframe 里的草稿");
  const premise = [
    await k.tab(kCtl).wc.executeJavaScript("(() => { const e = document.getElementById('i'); return e.value.length > 0 && e.value === e.defaultValue; })()"),
    await k.tab(kEditor).wc.executeJavaScript("(() => { const t = document.getElementById('t'); return t.value === '' && window.__model.length > 0; })()"),
    await k.tab(kFramed).wc.executeJavaScript(`(() => { const e = ${IFRAME_INPUT}; return e.value.length > 0 && e.value === e.defaultValue; })()`),
  ];
  check("s14-premise", "前提成立：受控框与 iframe 里的框「值 = 默认值」（旧探针判成干净）、编辑器的输入框一直是空的（内容在它自己的模型里）", premise.every((x) => x === true), premise);
  skewMin(20);
  const r19 = await tick();
  check(
    "s14-kept",
    "页内追踪器记得用户敲过：受控框 / 隐藏编辑器 / iframe 里的框三个标签都不被收，只收了没敲过字的对照标签",
    sameSet(keysOf(r19), [k.key(kPlain)]) && [kCtl, kEditor, kFramed].every((id) => k.tab(id).discarded === false),
    { discarded: keysOf(r19), kept: [kCtl, kEditor, kFramed].filter((id) => k.tab(id).discarded === false) },
  );
  // 清空 / 摘掉之后不再算草稿（追踪器看的是「现在还有没有内容」）
  // （受控框的清空要连 defaultValue 一起：框架在下一次渲染里会把它同步成新值；只改 value 会让第一道探针看到「值 ≠ 默认值」）
  await k.tab(kCtl).wc.executeJavaScript("(() => { const e = document.getElementById('i'); e.value = ''; e.defaultValue = ''; })()");
  await k.tab(kEditor).wc.executeJavaScript("document.getElementById('t').remove()");
  await k.tab(kFramed).wc.executeJavaScript(`(() => { const e = ${IFRAME_INPUT}; e.value = ''; e.defaultValue = ''; })()`);
  skewMin(6); // 过了 5 分钟冷却
  const r20 = await tick();
  check("s14-cleared", "清空 / 摘掉之后（过了冷却）三个都被收", sameSet(keysOf(r20), [k.key(kCtl), k.key(kEditor), k.key(kFramed)]), { discarded: keysOf(r20) });
  await k.end();

  // ───────── ⑮ 评审 r51 P2-1：会话里的 AI 动作（覆盖层亮灭）不能把已回收的标签顺手唤醒 ─────────
  const q = task("e2e-sv-15");
  await q.call("navigate", { url: `${base}/page?n=150` });
  const qOld1 = (await q.list())[0].id;
  const qOld2 = await q.open(`${base}/page?n=151`);
  const qFront = await q.open(`${base}/page?n=152`);
  await q.attach();
  skewMin(20);
  const r21 = await tick();
  check("s15-setup", "前提：两个后台标签被回收", sameSet(keysOf(r21), [q.key(qOld1), q.key(qOld2)]), { discarded: keysOf(r21) });
  const qGets = [hitCount("GET /page?n=150"), hitCount("GET /page?n=151")];
  // navigate 是动作类 op：会话进入「AI 操作中」，#lockAll 对每个标签亮 / 灭覆盖层；宽限期（8 秒）到期又来一轮
  await q.call("navigate", { url: `${base}/page?n=153`, tabId: qFront });
  await sleep(9500);
  check(
    "s15-not-woken",
    "AI 动作 + 宽限期到期之后，已回收的两个标签仍是回收态、没有 reload（服务端没多收任何 GET）",
    q.tab(qOld1).discarded === true && q.tab(qOld2).discarded === true && hitCount("GET /page?n=150") === qGets[0] && hitCount("GET /page?n=151") === qGets[1],
    { discarded: [q.tab(qOld1).discarded, q.tab(qOld2).discarded], gets: [hitCount("GET /page?n=150"), hitCount("GET /page?n=151")], before: qGets },
  );
  await q.end();

  check("no-uncaught", "全程没有未捕获的异常 / 未处理的 rejection", errors.length === 0, errors.slice(0, 3));

  manager.destroy();
  for (const s of [srv1, srv2]) {
    s.closeAllConnections?.();
    s.close();
  }
};

main()
  .then(() => {
    const failed = results.filter((r) => !r.ok);
    console.log(`SMOKE SUMMARY ${results.length - failed.length}/${results.length} passed${failed.length ? ` FAILED: ${failed.map((f) => f.id).join(",")}` : ""}`);
    cleanupTmp(); // 清不掉只告警（不让「全部通过」被清理失败变成 FATAL exit 1）
    app.exit(failed.length ? 1 : 0);
  })
  .catch((e) => {
    console.error("SMOKE ERROR", (e && e.stack) || e);
    const failed = results.filter((r) => !r.ok);
    console.log(`SMOKE SUMMARY ${results.length - failed.length}/${results.length} passed（脚本中途异常）${failed.length ? ` FAILED: ${failed.map((f) => f.id).join(",")}` : ""}`);
    cleanupTmp(); // 错误已先打出；清理只告警，退出码仍是 1
    app.exit(1);
  });
