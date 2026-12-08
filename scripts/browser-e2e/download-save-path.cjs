"use strict";
/**
 * 下载保存位置（真 Electron + 真 Flowship manager；用户拍板 2026-12-08：「改成点击后先选下载位置，确认后再下载」）。
 *
 * 只能经启动器运行（AGENTS.md「跑无头 Electron 脚本必须走启动器」）：
 *   node scripts/browser-e2e/run.mjs scripts/browser-e2e/download-save-path.cjs --timeout 120
 *
 * 生产里选位置的是 main.js 的 dialog.showSaveDialogSync（原生框没法在无头脚本里点），这里经同一个 deps 注入点
 * （pickDownloadSavePath）换成假选择器，钉的是 manager 在真 Electron 里的行为：
 *   ① 选择器拿到建议路径（系统下载目录 + 页面给的文件名），它返回的路径（换目录 + 改名）才是落盘位置、登记表也记它；
 *   ② 选择器返回空（用户在保存框点取消）→ 不落盘、登记表记 cancelled（不是 blocked）、选择器之后不再 setSavePath。
 * 真原生框本身（长相 / 覆盖确认）没法自动化，未验证，见 docs/BROWSER-AUTOMATION.md §25。
 *
 * 临时 userData / 临时下载目录、窗口 show:false、本地 http fixture；不碰 Flowship / FlowshipTest 与 8676/8776/8876。
 * 对应单测：tests/browser-r1-main-process.test.ts（保存位置选择器四条）、tests/electron-browser-wiring.test.ts（main.js 接线）。
 */
const { app, BrowserWindow, WebContentsView, session, ipcMain, nativeImage } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "../..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "fs-download-save-path-"));
const DL = path.join(TMP, "downloads");
fs.mkdirSync(DL, { recursive: true });
app.setPath("userData", path.join(TMP, "userData"));
app.setPath("downloads", DL);
app.on("window-all-closed", () => {});

const live = { server: null, manager: null };
const cleanupTmp = () => {
  try {
    live.manager?.destroy?.();
  } catch {
    /* 已销毁 */
  }
  try {
    live.server?.close();
  } catch {
    /* 已关 */
  }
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  const server = http.createServer((req, res) => {
    if (req.url === "/file.bin") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="server-name.bin"', "content-length": 100 });
      return res.end(Buffer.alloc(100, 65));
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>dl</title><body><a href="/file.bin" download>下载文件</a></body>`);
  });
  live.server = server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const mod = await import(pathToFileURL(path.join(ROOT, "electron-app/browser/index.mjs")).href);
  const appOrigin = await import(pathToFileURL(path.join(ROOT, "electron-app/browser/app-origin.mjs")).href);
  const mainWin = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { sandbox: true, contextIsolation: true } });
  await mainWin.loadURL("about:blank");

  // 假选择器：choose = 换个目录 + 改名后确认；cancel = 用户点了取消
  let mode = "choose";
  const pickCalls = [];
  const chosenPath = path.join(TMP, "chosen-dir", "my-report.bin");
  const manager = mod.createBrowserManager({
    app,
    BrowserWindow,
    WebContentsView,
    session,
    ipcMain,
    nativeImage,
    getMainWindow: () => (mainWin.isDestroyed() ? null : mainWin),
    isAppUrl: appOrigin.createIsAppUrl(() => 0),
    isTrustedIpcSender: () => true,
    log: () => {},
    pickDownloadSavePath: (info) => {
      pickCalls.push(info);
      return mode === "choose" ? chosenPath : "";
    },
  });
  live.manager = manager;
  manager.registerIpc();

  const T = "download-save-path-task";
  const call = (op, args = {}) => withTimeout(manager.dispatch(op, args, { taskId: T }), 20000, `dispatch(${op})`);
  const listDl = async () => (await call("downloads", { action: "list" })).downloads;
  const clickDownload = async () => {
    const snap = await call("snapshot", {});
    const line = String(snap.text).split("\n").find((l) => l.includes("下载文件"));
    const m = /\[ref=(e\d+)\]/.exec(line ?? "");
    if (!m) throw new Error("snapshot 里找不到下载链接");
    await call("click", { ref: m[1] });
  };

  await call("navigate", { url: `${base}/` });

  // ① 选位置确认：落到选定的目录 + 文件名，默认下载目录里没有文件
  await clickDownload();
  await sleep(2500);
  const after1 = await listDl();
  check("A1", "选择器被调用一次、建议路径是系统下载目录 + 页面文件名", pickCalls.length === 1 && pickCalls[0].defaultPath === path.join(DL, "server-name.bin"), pickCalls);
  check("A2", "文件落在选定的位置（换目录 + 改名）、登记 completed 且 path 是选定路径", fs.existsSync(chosenPath) && after1.length === 1 && after1[0].state === "completed" && after1[0].path === chosenPath && after1[0].fileName === "my-report.bin", after1);
  check("A3", "默认下载目录里没有文件", fs.readdirSync(DL).length === 0, fs.readdirSync(DL));

  // ② 保存框取消：不落盘、登记 cancelled
  mode = "cancel";
  await clickDownload();
  await sleep(1500);
  const after2 = await listDl();
  const cancelled = after2.filter((d) => d.state === "cancelled");
  check("B1", "取消后没有新文件落盘（选定目录仍只有上一个文件）", fs.readdirSync(path.join(TMP, "chosen-dir")).length === 1 && fs.readdirSync(DL).length === 0);
  check("B2", "取消进登记表记 cancelled（不是 blocked）、path 为空", cancelled.length === 1 && cancelled[0].path === "" && pickCalls.length === 2, after2);
  check("G1", "没有未捕获异常", uncaught.length === 0, uncaught);
};

withTimeout(main(), 100000, "download-save-path 总流程")
  .then(() => {
    const failed = results.filter((r) => !r.ok);
    console.log(`SMOKE SUMMARY ${results.length - failed.length}/${results.length} passed${failed.length ? ` FAILED: ${failed.map((f) => f.id).join(",")}` : ""}`);
    cleanupTmp();
    app.exit(failed.length ? 1 : 0);
  })
  .catch((e) => {
    console.log("SMOKE FAIL fatal", (e && e.stack) || e);
    cleanupTmp();
    app.exit(3);
  });
