/**
 * 第 33 轮（Batch 34 · Electron 安全边界收官审计）回归测试：
 * - P2-1: main.js parseDeepLinkTaskId 对 taskId 做严格字符集白名单校验 (/^[A-Za-z0-9_-]{1,128}$/)
 * - P3-1: main.js will-navigate 移除废弃 app-update:// 伪协议触发 installUpdateNow()
 * - P3-2: main.js inbox:set-badge 将 dataUrl 收紧为 data:image/png;base64, 且长度 <= 64 KiB
 */
import { describe, expect, it, vi } from "vitest";

import {
  isCanonicalAppOrigin,
  isIdeDeepLink,
  isSafeExternalUrl,
  isSafeMailtoUrl,
  isSameAppOrigin,
} from "../electron-app/external-url.mjs";
import { instantiate, mainSrc } from "./helpers/main-slice";

describe("Batch 34 P2-1: parseDeepLinkTaskId 严格白名单校验", () => {
  const parse = instantiate<(url: unknown) => string | null>(
    "parseDeepLinkTaskId",
    { PROTOCOL_SCHEME: "flowship" },
  );

  it.each([
    ["常规 taskId", "flowship://tasks/task_2026-01_ABC", "task_2026-01_ABC"],
    ["空 host 形态", "flowship:///tasks/t-123_xyz", "t-123_xyz"],
    ["恰好 128 字符", `flowship://tasks/${"a".repeat(128)}`, "a".repeat(128)],
  ])("放行合法深链：%s", (_label, url, expected) => {
    expect(parse(url)).toBe(expected);
  });

  it.each([
    ["父目录 ..", "flowship://tasks/.."],
    ["单点 .", "flowship://tasks/."],
    ["URL 编码目录穿越", "flowship://tasks/%2e%2e%2fsettings"],
    ["含点号", "flowship://tasks/task.1"],
    ["含空格编码", "flowship://tasks/task%201"],
    ["含特殊字符", "flowship://tasks/task$1"],
    ["超长 129 字符", `flowship://tasks/${"a".repeat(129)}`],
    ["空路径", "flowship://tasks/"],
    ["非 tasks 路由", "flowship://settings/general"],
    ["非本实例 scheme", "flowship-test://tasks/task_1"],
    ["非字符串输入", null],
  ])("拒绝非法深链：%s", (_label, url) => {
    expect(parse(url)).toBeNull();
  });
});

describe("Batch 34 P3-1: will-navigate 移除废弃 app-update:// 伪协议", () => {
  const start = mainSrc.indexOf('mainWindow.webContents.on("will-navigate"');
  const src = mainSrc.slice(
    start,
    mainSrc.indexOf("\n  });", start) + "\n  });".length,
  );

  it("导航到 app-update://install 时阻止导航且不触发 installUpdateNow", () => {
    let handler: (e: { preventDefault: () => void }, url: string) => void = () =>
      undefined;
    const mainWindow = {
      webContents: {
        on: (_event: string, h: typeof handler) => {
          handler = h;
        },
      },
    };
    const shell = { openExternal: vi.fn(async () => undefined) };
    const log = vi.fn();
    const installUpdateNow = vi.fn();

    new Function(
      "mainWindow",
      "isAppUrl",
      "isCanonicalAppUrl",
      "isSafeExternalUrl",
      "isIdeDeepLink",
      "isSafeMailtoUrl",
      "shell",
      "log",
      "installUpdateNow",
      src,
    )(
      mainWindow,
      (u: string) => isSameAppOrigin(u, { host: "127.0.0.1", port: 8876 }),
      (u: string) => isCanonicalAppOrigin(u, { host: "127.0.0.1", port: 8876 }),
      isSafeExternalUrl,
      isIdeDeepLink,
      isSafeMailtoUrl,
      shell,
      log,
      installUpdateNow,
    );

    const e = { preventDefault: vi.fn() };
    handler(e, "app-update://install");

    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(installUpdateNow).not.toHaveBeenCalled();
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("拒绝非白名单 URL"));
  });
});

describe("Batch 34 P3-2: inbox:set-badge dataUrl 类型与长度收紧", () => {
  const start = mainSrc.indexOf('ipcMain.on("inbox:set-badge"');
  const src = mainSrc.slice(
    start,
    mainSrc.indexOf("\n});", start) + "\n});".length,
  );

  const setup = () => {
    let handler: (e: unknown, payload: unknown) => void = () => undefined;
    const ipcMain = {
      on: (_channel: string, h: typeof handler) => {
        handler = h;
      },
    };
    const setOverlayIcon = vi.fn();
    const mainWindow = { setOverlayIcon };
    const app = { setBadgeCount: vi.fn() };
    const imgObj = { isEmpty: () => false };
    const nativeImage = { createFromDataURL: vi.fn(() => imgObj) };
    const log = vi.fn();
    const isTrustedIpcSender = vi.fn(() => true);

    new Function(
      "ipcMain",
      "isTrustedIpcSender",
      "IS_MAC",
      "app",
      "log",
      "process",
      "mainWindow",
      "nativeImage",
      src,
    )(
      ipcMain,
      isTrustedIpcSender,
      false,
      app,
      log,
      { platform: "win32" },
      mainWindow,
      nativeImage,
    );

    return {
      emit: (payload: unknown) => handler({}, payload),
      setOverlayIcon,
      nativeImage,
    };
  };

  it("合法 PNG base64 且 <= 64 KiB 正常设置 overlay", () => {
    const s = setup();
    const valid = "data:image/png;base64,iVBORw0KGgo=";
    s.emit({ count: 3, dataUrl: valid });

    expect(s.nativeImage.createFromDataURL).toHaveBeenCalledWith(valid);
    expect(s.setOverlayIcon).toHaveBeenCalledWith(expect.anything(), "3 条未读");
  });

  it("恰好 64 KiB 的 PNG base64 放行，超过 64 KiB 清空 overlay 且不调用 createFromDataURL", () => {
    const prefix = "data:image/png;base64,";
    const exactLimit = prefix + "A".repeat(64 * 1024 - prefix.length);
    const overLimit = `${exactLimit}A`;

    const s1 = setup();
    s1.emit({ count: 1, dataUrl: exactLimit });
    expect(s1.nativeImage.createFromDataURL).toHaveBeenCalledTimes(1);

    const s2 = setup();
    s2.emit({ count: 1, dataUrl: overLimit });
    expect(s2.nativeImage.createFromDataURL).not.toHaveBeenCalled();
    expect(s2.setOverlayIcon).toHaveBeenCalledWith(null, "");
  });

  it.each([
    ["SVG dataUrl", "data:image/svg+xml,<svg/>"],
    ["JPEG dataUrl", "data:image/jpeg;base64,/9j/4AAQ"],
    ["非 base64 PNG", "data:image/png,raw"],
  ])("非 data:image/png;base64, 前缀（%s）清空 overlay 且不调用 createFromDataURL", (_label, dataUrl) => {
    const s = setup();
    s.emit({ count: 2, dataUrl });

    expect(s.nativeImage.createFromDataURL).not.toHaveBeenCalled();
    expect(s.setOverlayIcon).toHaveBeenCalledWith(null, "");
  });
});
