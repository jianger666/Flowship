"use strict";
/**
 * CDP「新文档脚本」（`Page.addScriptToEvaluateOnNewDocument`）的编号 / 执行顺序 / detach → attach / 渲染进程崩溃行为（真 Electron + 真 CDP；评审 r58 P3-3、r59 P3-1）。
 *
 * 只能经启动器运行（AGENTS.md「跑无头 Electron 脚本必须走启动器」）：
 *   node scripts/browser-e2e/run.mjs scripts/browser-e2e/cdp-script-ids.cjs --timeout 120
 *
 * 为什么有它：`tab.mjs` 的 `debuggerEpoch`（代数）与 `permission-gate.mjs` 里 `{ id, epoch }` 的登记 / 比对（评审 r57 / r58；docs/BROWSER-AUTOMATION.md §22.7）建立在几条 Chromium 内部行为上——
 * 它们没有文档，CDP 也没有「列出已注册的新文档脚本」的接口，只能让每份脚本往页面里写个标记来间接观测。
 * 这是 Chromium 内部行为，可能随 Electron 升级变化：本脚本把它们钉成断言（升级 Electron 前后各跑一遍；红了先怀疑版本差异、回头复核 §22.7 的设计前提，而不是先怀疑 tab.mjs / permission-gate.mjs）。
 * 升级 Electron 时的提醒入口：tests/browser-mic-prompt-gate.test.ts 末尾的「Electron 版本钉子」（R23-8）会变红，它报错信息里的复验清单（HOW_TO_REVERIFY）列着本脚本——有契约钉着（评审 r60 P3-1）。
 * 此前这组实验只是放在 /tmp 的一次性脚本（评审 r59 P3-1：文档只写了方法，复核得照着重写）——现在入库。
 *
 * 钉住的事实（每组都带取样器的正向对照：能观测到「执行了」，说「没执行」才有意义）。三组实验各自从一个全新的 attach 会话开始（freshSession：detach → attach → Page.enable），互不依赖：
 *   ① 同一会话里连续注册 12 个脚本：编号是 "1".."12"（十进制字符串、从 1 起、逐个 +1），按注册顺序执行（跨过 9 → 10 也不是字典序）；全部摘除后不再执行；
 *   ② detach → 重新 attach：旧会话的注册不再执行；新会话的编号**重新从 "1" 数**（与旧会话的第一个编号相同）；
 *      拿旧编号去 `Page.removeScriptToEvaluateOnNewDocument` 会 resolve、不报错，却把新会话里**同编号**的脚本摘掉了——代数比对（`epoch`）要防的就是这个；
 *   ③ 渲染进程崩溃 + 重载、debugger 没掉线（`isAttached()` 仍为真）：已注册的脚本照常执行，之后再注册的编号接着数、不重数——这种情况不能当成新会话。
 *
 * 证据范围：**证据只在 macOS、Electron 42.4.0 / Chromium 148.0.7778.254 上取得**。这几条是 Chromium 层的行为、不依赖操作系统，所以脚本**不加 `process.platform` 硬守卫**（别的平台 / 版本上跑也能跑），
 * 但没在别处验证过——脚本一启动就打一行 `SMOKE INFO platform=… arch=… electron=… chrome=…`，对不上上面这组版本就别把结果当成证据（红了先怀疑版本差异）。
 *
 * 直接走 `webContents.debugger`（不经 Flowship 的 tab / manager）：这里要观测的是 Chromium 本身，不是我们的封装。
 * 等待与卡住的调用一律带总超时（卡住就报错进 FATAL 分支，仍会清理临时目录）；正常收尾 / 抛错两条退出路径共用同一个 cleanupTmp（关 fixture 服务、销毁窗口、清临时 userData）。
 * 临时 userData、窗口 show:false、本地 http fixture（127.0.0.1 随机端口）；不碰 Flowship / FlowshipTest 与 8676/8776/8876。
 */
const { app, BrowserWindow } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "fs-cdp-script-ids-"));
app.setPath("userData", path.join(TMP, "userData"));
app.on("window-all-closed", () => {});

/** 收尾登记表：fixture 服务一建好就登记，正常收尾 / 抛错两条路径共用下面的 cleanupTmp 释放 */
const live = { server: null };
// 清临时目录（best-effort：Chromium 退出前可能还在写缓存，偶发 ENOTEMPTY / EBUSY——重试几次，仍清不掉只告警，不改退出码、不吞原始错误；可重复调用）
const cleanupTmp = () => {
  try {
    live.server?.close();
  } catch {
    /* 已关 */
  }
  // 先销毁剩下的窗口（Chromium 还抱着 userData 时清目录容易 ENOTEMPTY），再清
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

const results = [];
const check = (id, name, ok, detail) => {
  results.push({ id, name, ok: !!ok });
  console.log(`SMOKE ${ok ? "PASS" : "FAIL"} ${id} ${name}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};

/** 给一个 promise 加总超时：超时抛错（脚本进 FATAL 分支，仍清理临时目录） */
const withTimeout = (p, ms, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms} 毫秒）`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};

const uncaught = [];
process.on("uncaughtException", (e) => {
  uncaught.push(String((e && e.message) || e));
  console.log("  [uncaughtException]", (e && e.stack) || e);
});

const main = async () => {
  await app.whenReady();
  console.log(`SMOKE INFO platform=${process.platform} arch=${process.arch} electron=${process.versions.electron} chrome=${process.versions.chrome}（证据仅取自 macOS / Electron 42.4.0 / Chromium 148.0.7778.254）`);

  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<!doctype html><title>cdp-script-ids</title><body>hi</body>");
  });
  live.server = server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const win = new BrowserWindow({ show: false });
  const wc = win.webContents;
  const load = () => withTimeout(wc.loadURL(url), 15000, "loadURL");
  /** 在页面里取一个表达式的值（JSON 往返；undefined 当 null） */
  const val = async (expr) => JSON.parse(await withTimeout(wc.executeJavaScript(`JSON.stringify((${expr}) ?? null)`), 15000, `executeJavaScript(${expr})`));
  const send = (method, params) => withTimeout(wc.debugger.sendCommand(method, params), 15000, `sendCommand(${method})`);
  const add = async (source) => (await send("Page.addScriptToEvaluateOnNewDocument", { source })).identifier;
  const remove = (identifier) => send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  /** 开一个全新的 attach 会话：已 attach 就先 detach，再 attach，并打开 Page 域 */
  const freshSession = async () => {
    if (wc.debugger.isAttached()) wc.debugger.detach();
    wc.debugger.attach("1.3");
    await send("Page.enable");
  };

  await load(); // 先有一个真页面，之后每次 load() 才是「新文档」

  // ── ① 编号形态与执行顺序（12 个脚本，跨过 9 → 10）──
  await freshSession();
  const ids1 = [];
  for (let i = 1; i <= 12; i += 1) ids1.push(await add(`(window.__o = window.__o || []).push(${i});`));
  await load();
  const order1 = await val("window.__o");
  const want1 = Array.from({ length: 12 }, (_, i) => i + 1);
  check("ids-form", '同一会话连续注册 12 个脚本：编号是 "1".."12"（十进制字符串、从 1 起、逐个 +1）', JSON.stringify(ids1) === JSON.stringify(want1.map(String)), ids1);
  check("exec-order", "加载新文档后按注册顺序执行：[1..12]（跨过 9 → 10 也不是字典序）", JSON.stringify(order1) === JSON.stringify(want1), order1);
  for (const id of ids1) await remove(id);
  await load();
  const afterRemoveAll = await val("window.__o");
  check("remove-all", "取样器对照：全部摘除之后再加载新文档，标记没有了（摘除真的生效——后面「被误摘」的观测才有意义）", afterRemoveAll === null, afterRemoveAll);

  // ── ② detach → 重新 attach：旧注册还在不在、编号是否重数、旧编号会不会摘到新脚本 ──
  await freshSession();
  const idA = await add("window.__a = 'A';");
  await load();
  const aBefore = await val("window.__a");
  check("a-runs", "前提：旧会话里注册的脚本，在新文档里执行", aBefore === "A", { idA, a: aBefore });
  wc.debugger.detach();
  const detached = !wc.debugger.isAttached();
  wc.debugger.attach("1.3");
  await send("Page.enable");
  await load();
  const aAfter = await val("window.__a");
  check("detach-drops-old", "detach → 重新 attach 之后：旧会话的注册不再执行（新会话里什么都没注册）", detached && aAfter === null, { detached, a: aAfter });
  const idB = await add("window.__b = 'B';");
  check("ids-restart", "新会话里注册的第一个脚本，编号与旧会话的第一个编号相同（重新从头数——旧编号会撞上新脚本）", idB === idA, { idA, idB });
  await load();
  const bBefore = await val("window.__b");
  check("b-runs", "前提：新会话里注册的脚本，在新文档里执行", bBefore === "B", { idB, b: bBefore });
  let staleRemove = "resolved";
  try {
    await remove(idA);
  } catch (e) {
    staleRemove = `rejected: ${(e && e.message) || e}`;
  }
  check("stale-remove-resolves", "拿旧会话的编号去摘除：resolve、不报错——失败也不会提醒调用方出了问题", staleRemove === "resolved", staleRemove);
  await load();
  const bAfter = await val("window.__b");
  check("stale-remove-collides", "……并且把新会话里同编号的脚本误摘了（`debuggerEpoch` 代数比对要防的就是这个）", bAfter === null, { b: bAfter });

  // ── ③ 渲染进程崩溃 + 重载，debugger 没掉线：注册还在不在、编号是否接着数 ──
  await freshSession();
  const idC = await add("window.__c = 'C';");
  await load();
  const cBefore = await val("window.__c");
  const crashed = new Promise((resolve) => wc.once("render-process-gone", (_e, d) => resolve((d && d.reason) || "gone")));
  wc.forcefullyCrashRenderer();
  const goneReason = await withTimeout(crashed, 10000, "render-process-gone");
  const attachedAfterCrash = wc.debugger.isAttached();
  await load();
  const cAfter = await val("window.__c");
  const idD = await add("window.__d = 'D';");
  await load();
  const cReloaded = await val("window.__c");
  const dReloaded = await val("window.__d");
  check("crash-attached", "渲染进程崩溃之后 debugger 没掉线（isAttached() 仍为真）——这种情况不是新会话", cBefore === "C" && attachedAfterCrash, { goneReason, c: cBefore, attachedAfterCrash });
  check("crash-keeps-script", "崩溃 + 重载之后，已注册的脚本照常执行", cAfter === "C", { c: cAfter });
  check("crash-ids-continue", "崩溃之后再注册：编号接着数、不重数", idD === String(Number(idC) + 1), { idC, idD });
  check("crash-both-run", "新旧两个脚本都在重载后的新文档里执行", cReloaded === "C" && dReloaded === "D", { c: cReloaded, d: dReloaded });

  check("no-uncaught", "没有主进程 uncaughtException", uncaught.length === 0, uncaught.slice(0, 3));
};

main()
  .then(() => {
    const failed = results.filter((r) => !r.ok);
    console.log(`SMOKE SUMMARY ${results.length - failed.length}/${results.length} passed${failed.length ? ` FAILED: ${failed.map((f) => f.id).join(",")}` : ""}`);
    cleanupTmp(); // 清不掉只告警，不让「全部通过」被清理失败变成 FATAL
    app.exit(failed.length ? 1 : 0);
  })
  .catch((e) => {
    console.log("SMOKE FAIL fatal", (e && e.stack) || e);
    cleanupTmp(); // 错误已先打出；清理只告警，退出码仍是 3
    app.exit(3);
  });
