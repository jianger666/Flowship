/**
 * 下载守卫「点击之后才异步发起的下载」的纯逻辑（用户反馈：Flowship 里无法下载文件）。
 *
 * 根因（真 Electron 实测，scripts/browser-e2e/download-late.cjs）：Chromium 的手势只有 5 秒左右的有效期，而站点常见写法是
 * 点击 → 先请求接口 / fetch 整份文件 → 再 a.click() / location.href / window.open / 表单提交 / iframe：点击 6 秒后才发起的下载
 * `item.hasUserGesture()` 已是 false，被 R1-10 的「无手势」闸静默拦掉，用户只看到「点了没反应」。
 *
 * 这里钉住纯函数部分：
 *  - createDownloadInputGrant：每次真实按下换一个下载额度（窗口 / 封顶 / 过期 / 重置）；
 *  - isDownloadActivationInput：只认鼠标按下 / 触摸 / Enter / 空格，在表单里打字不给页面换额度；
 *  - 没有「按 MIME / URL 给无输入的下载开口子」的规则（曾有 isPdfViewerSave，评审 r63 P1 证明它能被零点击绕过，已删；回归见下面的 describe、
 *    manager 层 tests/browser-r1-main-process.test.ts 的「评审 r63 P1」用例和真机 download-late.cjs 的 D5 / D6）；
 *  - decideDownload 的 trustedInput：只补「无手势」这一道闸，大小 / 并发 / 频率照常。
 * BrowserTab / manager 层的接线见 tests/browser-r1-main-process.test.ts 的「下载额度」两个 describe。
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  DOWNLOAD_INPUT_GRACE_MS,
  MAX_ACTIVE_DOWNLOADS,
  MAX_DOWNLOADS_PER_WINDOW,
  MAX_DOWNLOAD_BYTES,
  MAX_DOWNLOAD_INPUT_CREDITS,
  NO_GESTURE_REASON,
  createDownloadInputGrant,
  decideDownload,
  isDownloadActivationInput,
} from "../electron-app/browser/download-policy.mjs";
import * as downloadPolicy from "../electron-app/browser/download-policy.mjs";
import { readSource } from "./helpers/source-text";

describe("createDownloadInputGrant：每次真实按下换一个下载额度", () => {
  const make = () => {
    const clock = { t: 5_000_000 };
    const grant = createDownloadInputGrant({ now: () => clock.t });
    return { clock, grant };
  };

  it("没有任何输入：拿不到额度", () => {
    const { grant } = make();
    expect(grant.credits).toBe(0);
    expect(grant.take()).toBe(false);
  });

  it("一次按下 = 一个额度：用掉就没了（一次点击最多换一个下载）", () => {
    const { grant } = make();
    grant.noteInput();
    expect(grant.credits).toBe(1);
    expect(grant.take()).toBe(true);
    expect(grant.take()).toBe(false);
  });

  it("连点几次攒几个，封顶 MAX_DOWNLOAD_INPUT_CREDITS（同毫秒的多次按下也各算一次）", () => {
    const { grant } = make();
    grant.noteInput();
    grant.noteInput();
    expect([grant.take(), grant.take(), grant.take()]).toEqual([true, true, false]);
    for (let i = 0; i < 20; i++) grant.noteInput();
    expect(grant.credits).toBe(MAX_DOWNLOAD_INPUT_CREDITS);
    const got = Array.from({ length: MAX_DOWNLOAD_INPUT_CREDITS + 2 }, () => grant.take());
    expect(got.filter(Boolean)).toHaveLength(MAX_DOWNLOAD_INPUT_CREDITS);
  });

  it(`窗口 ${DOWNLOAD_INPUT_GRACE_MS / 1000} 秒：恰为窗口仍放行，多 1 毫秒就过期，且过期额度同时清零`, () => {
    const a = make();
    a.grant.noteInput();
    a.clock.t += DOWNLOAD_INPUT_GRACE_MS;
    expect(a.grant.take()).toBe(true);

    const b = make();
    b.grant.noteInput();
    b.grant.noteInput();
    b.clock.t += DOWNLOAD_INPUT_GRACE_MS + 1;
    expect(b.grant.take()).toBe(false);
    expect(b.grant.credits).toBe(0);
  });

  it("过期的旧额度不与新点击叠加：窗口外再点一次，只有这一次的额度", () => {
    const { clock, grant } = make();
    grant.noteInput();
    grant.noteInput();
    clock.t += DOWNLOAD_INPUT_GRACE_MS + 1;
    grant.noteInput();
    expect(grant.credits).toBe(1);
    expect(grant.take()).toBe(true);
    expect(grant.take()).toBe(false);
  });

  it("新的按下刷新窗口：窗口内连续点击，额度的有效期从最近一次算", () => {
    const { clock, grant } = make();
    grant.noteInput();
    clock.t += DOWNLOAD_INPUT_GRACE_MS - 1000;
    grant.noteInput();
    clock.t += DOWNLOAD_INPUT_GRACE_MS - 1000; // 距第一次已超窗口，距第二次未超
    expect(grant.take()).toBe(true);
    expect(grant.take()).toBe(true);
    expect(grant.take()).toBe(false);
  });

  it("reset（跨文档导航）：清空额度与窗口", () => {
    const { grant } = make();
    grant.noteInput();
    grant.noteInput();
    grant.reset();
    expect(grant.credits).toBe(0);
    expect(grant.take()).toBe(false);
    grant.noteInput(); // 重置之后重新计数
    expect(grant.take()).toBe(true);
  });
});

describe("isDownloadActivationInput：只认「点了下载按钮」这类激活", () => {
  it("鼠标按下 / 触摸开始算", () => {
    expect(isDownloadActivationInput({ type: "mouseDown" })).toBe(true);
    expect(isDownloadActivationInput({ type: "touchStart" })).toBe(true);
  });

  it("抬起 / 移动 / 滚轮 / 触摸结束不算", () => {
    for (const type of ["mouseUp", "mouseMove", "mouseWheel", "mouseEnter", "mouseLeave", "touchEnd", "touchMove", "keyUp", "char", "contextMenu"]) {
      expect(isDownloadActivationInput({ type }), type).toBe(false);
    }
  });

  it("键盘只认 Enter / 空格（激活按钮）：打字、方向键、Tab、Escape 都不给额度", () => {
    for (const keyCode of ["Enter", "enter", "Return", "Space", " "]) {
      expect(isDownloadActivationInput({ type: "keyDown", keyCode }), keyCode).toBe(true);
      expect(isDownloadActivationInput({ type: "rawKeyDown", keyCode }), `raw ${keyCode}`).toBe(true);
    }
    for (const keyCode of ["a", "A", "1", "ArrowDown", "Tab", "Escape", "Backspace", "Shift", ""]) {
      expect(isDownloadActivationInput({ type: "keyDown", keyCode }), keyCode).toBe(false);
    }
    expect(isDownloadActivationInput({ type: "keyDown" })).toBe(false); // 没有 keyCode
    expect(isDownloadActivationInput({ type: "keyDown", keyCode: 13 })).toBe(false); // 非字符串
  });

  it("垃圾载荷不抛错、一律 false", () => {
    for (const bad of [null, undefined, 0, "mouseDown", [], {}, { type: 1 }]) {
      expect(isDownloadActivationInput(bad as never)).toBe(false);
    }
  });
});

describe("没有「按 MIME / URL 给无输入的下载开口子」的规则（评审 r63 P1）", () => {
  // 曾经的 isPdfViewerSave：MIME 是 application/pdf 且下载 URL == tab 当前文档就放行。它假设「同一个 URL 每次回的内容一样」，恶意服务器按请求次数区分
  // （第二次回 application/pdf + attachment，或 PDF 主文档带 Refresh 头）就能零点击静默落盘，真 Electron 里复现过（见 download-policy.mjs 的说明）。
  const base = { hasUserGesture: false, totalBytes: 100, activeCount: 0, recentCount: 0 };

  it("决策函数只认「手势 / 浏览器自己发起的导航 / 真实输入额度」：给它塞 PDF 的 MIME / URL 信息也不会放行", () => {
    const pdfInfo = { mimeType: "application/pdf", urlChain: ["https://example.com/a.pdf"], tabUrl: "https://example.com/a.pdf" };
    expect(decideDownload({ ...base, ...pdfInfo } as never)).toMatchObject({ allow: false, code: "no-gesture" });
    expect(decideDownload({ ...base, ...pdfInfo, trustedInput: false } as never)).toMatchObject({ allow: false, code: "no-gesture" });
    expect(decideDownload({ ...base, trustedInput: true })).toEqual({ allow: true }); // 查看器工具栏的下载靠额度（子 frame 的 click 补记）
  });

  it("download-policy 没有导出任何 PDF 专用的放行函数；index.mjs 的 trustedInput 只来自额度", () => {
    expect(Object.keys(downloadPolicy).filter((k) => /pdf/i.test(k))).toEqual([]);
    const src = readSource("electron-app/browser/index.mjs");
    expect(src).not.toMatch(/isPdfViewerSave|pdfViewerSave/);
    expect(src).toMatch(/trustedInput: inputGrant,/);
  });
});

describe("decideDownload 的 trustedInput：只补「无手势」这一道闸", () => {
  const base = { hasUserGesture: false, totalBytes: 100, activeCount: 0, recentCount: 0 };

  it("无手势 + 没额度：拦（原因里写明窗口秒数与「再点一次」）；有额度：放行", () => {
    const blocked = decideDownload(base);
    expect(blocked).toMatchObject({ allow: false, code: "no-gesture", reason: NO_GESTURE_REASON });
    expect(NO_GESTURE_REASON).toContain(`${DOWNLOAD_INPUT_GRACE_MS / 1000} 秒`);
    expect(NO_GESTURE_REASON).toContain("再点一次");
    expect(NO_GESTURE_REASON).toContain("用户操作");
    expect(decideDownload({ ...base, trustedInput: false })).toMatchObject({ allow: false, code: "no-gesture" });
    expect(decideDownload({ ...base, trustedInput: true })).toEqual({ allow: true });
  });

  it("大小 / 并发 / 频率三道闸对有额度的下载照常生效", () => {
    const t = { ...base, trustedInput: true };
    expect(decideDownload({ ...t, totalBytes: MAX_DOWNLOAD_BYTES + 1 })).toMatchObject({ allow: false, code: "too-large" });
    expect(decideDownload({ ...t, activeCount: MAX_ACTIVE_DOWNLOADS })).toMatchObject({ allow: false, code: "too-many-active" });
    expect(decideDownload({ ...t, recentCount: MAX_DOWNLOADS_PER_WINDOW })).toMatchObject({ allow: false, code: "too-frequent" });
  });

  it("有额度比「导航令牌过期」优先：点击授权了就不再提示令牌过期；有手势 / 手势未知的下载不受影响", () => {
    expect(decideDownload({ ...base, navExpired: true })).toMatchObject({ allow: false, code: "nav-expired" });
    expect(decideDownload({ ...base, navExpired: true, trustedInput: true })).toEqual({ allow: true });
    expect(decideDownload({ ...base, hasUserGesture: true })).toEqual({ allow: true });
    expect(decideDownload({ ...base, hasUserGesture: undefined })).toEqual({ allow: true });
    expect(decideDownload({ ...base, hasUserGesture: true, trustedInput: true })).toEqual({ allow: true });
  });
});

describe("真机脚本 download-late.cjs 的契约：断言一条不少、文档与脚本头写的运行命令一致", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const rel = "scripts/browser-e2e/download-late.cjs";
  const timeoutOf = (text: string) => text.match(/download-late\.cjs --timeout (\d+)/)?.[1];

  it("断言 id 的清单与顺序：悄悄删一条断言（保绿）会在这里红；新增一条要同步改这份清单和文档 §25.3", () => {
    // S0 / S0g 对照（同步点击 → 有手势）；D = 仍拦（D5 / D6 = 评审 r63 P1 的伪装成 PDF 的零点击自我下载）；L = 点击后才发起、靠额度放行；
    // P1 = PDF 查看器（出现两次：找到按钮的分支 + 找不到按钮的分支，后者是 check(false)，见下一条）；G = 日志 / 无未捕获异常
    const ids = [...readSource(rel).matchAll(/\b(?:check|expectAllowed|expectBlocked)\("([\w-]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["S0", "S0g", "D1", "L1", "L2", "L3", "D2", "L4", "D3", "L5", "D4", "D5", "D6", "P1", "P1", "G1", "G2"]);
  });

  it("D5 / D6 必须确认「第二次请求真的发生过」才算数：否则攻击没发起时「被拦」没有证明力", () => {
    const src = readSource(rel);
    expect(src).toMatch(/expectBlocked\("D5"[^\n]*attempted: \(hits\.get\("\/cloak\?d5"\) \?\? 0\) >= 2/);
    expect(src).toMatch(/expectBlocked\("D6"[^\n]*attempted: \(hits\.get\("\/rf\.pdf\?d6"\) \?\? 0\) >= 2/);
    expect(src).toMatch(/r\.files === 0 && r\.blocked\.length >= 1 && reason\.includes\("再点一次"\) && attempted/); // expectBlocked 真的用了 attempted
  });

  it("PDF 查看器里找不到「下载」按钮不能静默跳过：这条是 Electron 升级后查看器下载路径 / 无障碍名变了的哨兵，应当红", () => {
    const src = readSource(rel);
    expect(src).not.toMatch(/info\([^)]*P1/);
    // 「没找到按钮」的分支是一条恒为 false 的 check，而不是 info + 跳过
    expect(src).toMatch(/check\("P1", "[^"]*没找到[^"]*", false, /);
  });

  it("脚本头与文档写的是同一条运行命令（--timeout 一致），脚本自己的总超时小于启动器的 --timeout", () => {
    const raw = fs.readFileSync(path.join(root, rel), "utf-8"); // 脚本头的运行命令在注释里，要读原文
    const doc = fs.readFileSync(path.join(root, "docs/BROWSER-AUTOMATION.md"), "utf-8");
    expect(timeoutOf(raw), "脚本头写了运行命令").toBeDefined();
    expect(timeoutOf(doc), "文档 §25.3 写了同一条运行命令").toBe(timeoutOf(raw));
    const ownLimitMs = Number(readSource(rel).match(/withTimeout\(main\(\), (\d+)/)?.[1]);
    expect(Number.isFinite(ownLimitMs), "main 被 withTimeout 包着").toBe(true);
    // 脚本先自己超时（打出 SMOKE FAIL fatal + 清理临时目录），启动器的硬超时只是兜底
    expect(ownLimitMs / 1000).toBeLessThan(Number(timeoutOf(raw)));
  });
});
