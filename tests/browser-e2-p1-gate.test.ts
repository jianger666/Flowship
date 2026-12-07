/**
 * E2·P1 · A8 页面权限闸（electron-app/browser/permission-gate.mjs）：请求 / 检查处理器的行为。
 * 真 BrowserSession（真 PromptHub / 真活动日志）+ 假 tab / 假 wc（tests/helpers/browser-e2-p1-fakes.ts）。
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  NOTIFICATION_STUB_SOURCE,
  NOTIFY_BINDING_NAME,
  NOTIFY_RATE_PER_MIN,
  PERMISSION_COOLDOWN_MS,
  PERMISSION_PROMPT_TIMEOUT_MS,
  createPermissionGate,
  getPermissionState,
} from "../electron-app/browser/permission-gate.mjs";

import { APP_ORIGIN, FakeTab, firstPrompt, flush, makeEnv, type P1Config } from "./helpers/browser-e2-p1-fakes";
import { readSource } from "./helpers/source-text";

const A = "https://a.example.com";
const B = "https://b.example.com";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const setup = async (cfg: Partial<P1Config> = {}, url = `${A}/page`) => {
  const env = makeEnv(cfg);
  const gate = createPermissionGate({ findOwner: env.findOwner, getConfig: () => env.config, isAppUrl: env.isAppUrl, log: (m: string) => env.logs.push(m) });
  const tab = await env.openTab(url);
  gate.bindTab(tab);
  /** 发一次请求，返回回调 mock */
  const request = (permission: string, details: Record<string, unknown> = { requestingUrl: `${A}/page`, isMainFrame: true }, wc: unknown = tab.wc) => {
    const cb = vi.fn();
    gate.handleRequest(wc, permission, cb, details);
    return cb;
  };
  const check = (permission: string, origin = A, details: Record<string, unknown> = { isMainFrame: true }, wc: unknown = tab.wc) => gate.handleCheck(wc, permission, origin, details);
  return { ...env, gate, tab, request, check };
};

describe("请求处理器：硬规则（不弹提示）", () => {
  it.each(["display-capture", "usb", "hid", "serial", "openExternal", "fullscreen", "keyboardLock", "fileSystem", "unknown"])("%s：直接拒绝，回调恰好一次，不产生提示", async (permission) => {
    const s = await setup();
    const cb = s.request(permission);
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
    expect(s.check(permission)).toBe(false);
  });

  it("clipboard-sanitized-write 放行（请求与检查口径一致）", async () => {
    const s = await setup();
    const cb = s.request("clipboard-sanitized-write");
    expect(cb).toHaveBeenCalledWith(true);
    expect(s.check("clipboard-sanitized-write")).toBe(true);
  });

  it("speaker-selection：顶层 / 同源子框架放行（请求与检查口径一致），不弹提示；跨源子框架（被别的站点嵌着）一律拒绝", async () => {
    const s = await setup();
    // 顶层
    const top = s.request("speaker-selection");
    expect(top).toHaveBeenCalledTimes(1);
    expect(top).toHaveBeenCalledWith(true);
    expect(s.check("speaker-selection")).toBe(true);
    // 同源子框架
    const same = s.request("speaker-selection", { requestingUrl: `${A}/frame`, isMainFrame: false });
    expect(same).toHaveBeenCalledWith(true);
    expect(s.check("speaker-selection", A, { isMainFrame: false })).toBe(true);
    // 跨源子框架：请求 / 检查都拒绝；embeddingOrigin ≠ 请求来源也拒绝
    const cross = s.request("speaker-selection", { requestingUrl: `${B}/frame`, isMainFrame: false });
    expect(cross).toHaveBeenCalledTimes(1);
    expect(cross).toHaveBeenCalledWith(false);
    expect(s.check("speaker-selection", B, { isMainFrame: false })).toBe(false);
    expect(s.check("speaker-selection", A, { isMainFrame: false, embeddingOrigin: B })).toBe(false);
    expect(s.check("speaker-selection", B, { isMainFrame: false, embeddingOrigin: A })).toBe(false);
    await flush();
    expect(s.session.prompts.size()).toBe(0);
  });

  it("speaker-selection：Flowship 自己的 origin 仍什么都不给", async () => {
    const s = await setup({}, `${APP_ORIGIN}/x`);
    expect(s.request("speaker-selection", { requestingUrl: `${APP_ORIGIN}/x`, isMainFrame: true })).toHaveBeenCalledWith(false);
    expect(s.check("speaker-selection", APP_ORIGIN)).toBe(false);
  });

  it("找不到所属 tab（wc 是陌生对象 / null）→ 拒绝；检查处理器同样", async () => {
    const s = await setup();
    for (const wc of [{}, null]) {
      const cb = s.request("clipboard-sanitized-write", { requestingUrl: `${A}/`, isMainFrame: true }, wc);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith(false);
      expect(s.check("clipboard-sanitized-write", A, { isMainFrame: true }, wc)).toBe(false);
    }
    expect(s.session.prompts.size()).toBe(0);
  });

  it("Flowship 自己的 origin：什么都不给，连剪贴板写也拒绝", async () => {
    const s = await setup({}, `${APP_ORIGIN}/x`);
    const cb = s.request("clipboard-sanitized-write", { requestingUrl: `${APP_ORIGIN}/x`, isMainFrame: true });
    expect(cb).toHaveBeenCalledWith(false);
    const cb2 = s.request("geolocation", { requestingUrl: `${APP_ORIGIN}/x`, isMainFrame: true });
    await flush();
    expect(cb2).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
    expect(s.check("geolocation", APP_ORIGIN)).toBe(false);
  });

  it("不透明来源 / 不认识的权限名 → 拒绝且不弹提示", async () => {
    const s = await setup({}, "about:blank");
    const cb = s.request("geolocation", { requestingUrl: "about:blank", isMainFrame: true });
    const cb2 = s.request("brand-new-permission", { requestingUrl: `${A}/`, isMainFrame: true });
    await flush();
    expect(cb).toHaveBeenCalledWith(false);
    expect(cb2).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
  });

  it("处理过程出任何异常都按拒绝回调，且只回调一次", async () => {
    const env = makeEnv();
    const gate = createPermissionGate({
      findOwner: () => {
        throw new Error("boom");
      },
      getConfig: () => env.config,
      isAppUrl: env.isAppUrl,
      log: (m: string) => env.logs.push(m),
    });
    const cb = vi.fn();
    gate.handleRequest({}, "geolocation", cb, { requestingUrl: `${A}/` });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(false);
    expect(gate.handleCheck({}, "geolocation", A, {})).toBe(false);
    expect(env.logs.join("\n")).toContain("已拒绝");
  });

  it("回调本身抛错不外溢（只记日志）", async () => {
    const s = await setup();
    const cb = vi.fn(() => {
      throw new Error("cb boom");
    });
    expect(() => s.gate.handleRequest(s.tab.wc, "clipboard-sanitized-write", cb, { requestingUrl: `${A}/` })).not.toThrow();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(s.logs.join("\n")).toContain("权限回调失败");
  });
});

describe("请求处理器：询问用户", () => {
  it("麦克风：发 permission 提示（detail=microphone），用户允许才放行；仅这一次时检查处理器不认，本会话一直允许后才认", async () => {
    const s = await setup();
    // 没授予之前：检查处理器不认（不弹提示）
    expect(s.check("media", A, { isMainFrame: true, mediaType: "audio" })).toBe(false);
    expect(s.session.prompts.size()).toBe(0);
    // 请求：弹提示、回调等用户；提示写的就是这次要的（只要音频 = 麦克风）
    const cb = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio"] });
    await flush();
    const p = firstPrompt(s.session, "permission");
    expect(p.detail).toEqual({ permission: "microphone", origin: A });
    expect(cb).not.toHaveBeenCalled();
    s.session.prompts.answer(p.id, { action: "allow" });
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(true);
    expect(s.check("media", A, { isMainFrame: true, mediaType: "audio" })).toBe(false); // 仅这一次
    // 本会话一直允许：之后同 origin 的音频请求不再弹提示，检查处理器（enumerateDevices 取设备名、permissions.query）也认
    const cb2 = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio"] });
    await flush();
    s.session.prompts.answer(firstPrompt(s.session, "permission").id, { action: "allow-session" });
    await flush();
    expect(cb2).toHaveBeenCalledWith(true);
    const cb3 = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio"] });
    await flush();
    expect(cb3).toHaveBeenCalledWith(true);
    expect(s.session.prompts.size()).toBe(0);
    expect(s.check("media", A, { isMainFrame: true, mediaType: "audio" })).toBe(true);
    // 授予按 origin：别的站点仍然拒绝
    expect(s.check("media", B, { isMainFrame: true, mediaType: "audio" })).toBe(false);
  });

  it("R9-02：麦克风与摄像头是两个独立授予——只授予麦克风后，摄像头的请求仍要弹提示、检查处理器也不报摄像头已授予", async () => {
    const s = await setup();
    const audio = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio"] });
    await flush();
    s.session.prompts.answer(firstPrompt(s.session, "permission").id, { action: "allow-session" });
    await flush();
    expect(audio).toHaveBeenCalledWith(true);
    expect(s.check("media", A, { isMainFrame: true, mediaType: "audio" })).toBe(true);
    // 摄像头没被连带：检查（enumerateDevices 的摄像头名字、permissions.query(camera)）不认；unknown（不知道是哪个）也不认——要两个都授予过
    expect(s.check("media", A, { isMainFrame: true, mediaType: "video" })).toBe(false);
    expect(s.check("media", A, { isMainFrame: true, mediaType: "unknown" })).toBe(false);
    expect(s.check("media")).toBe(false);
    // 摄像头请求：重新弹提示，写的是「摄像头」，回调等用户
    const video = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["video"] });
    await flush();
    const p = firstPrompt(s.session, "permission");
    expect(p.detail).toEqual({ permission: "camera", origin: A });
    expect(video).not.toHaveBeenCalled();
    s.session.prompts.answer(p.id, { action: "allow-session" });
    await flush();
    expect(video).toHaveBeenCalledWith(true);
    // 两个都授予后：video / unknown / 不带类型的检查都认
    expect(s.check("media", A, { isMainFrame: true, mediaType: "video" })).toBe(true);
    expect(s.check("media", A, { isMainFrame: true, mediaType: "unknown" })).toBe(true);
    expect(s.check("media")).toBe(true);
    // 反过来：只授予摄像头的站点，麦克风照样要问
    const onlyCam = await setup({}, `${B}/page`);
    const cam = onlyCam.request("media", { requestingUrl: `${B}/page`, isMainFrame: true, mediaTypes: ["video"] });
    await flush();
    onlyCam.session.prompts.answer(firstPrompt(onlyCam.session, "permission").id, { action: "allow-session" });
    await flush();
    expect(cam).toHaveBeenCalledWith(true);
    expect(onlyCam.check("media", B, { isMainFrame: true, mediaType: "audio" })).toBe(false);
  });

  it("R9-02：同时要麦克风和摄像头 → 只弹一条提示（detail=media，合称）；「本会话一直允许」两项各记一条授予；没给 mediaTypes 也按两个都要", async () => {
    const s = await setup();
    const both = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio", "video"] });
    await flush();
    expect(s.session.prompts.size()).toBe(1);
    const p = firstPrompt(s.session, "permission");
    expect(p.detail).toEqual({ permission: "media", origin: A });
    s.session.prompts.answer(p.id, { action: "allow-session" });
    await flush();
    expect(both).toHaveBeenCalledWith(true);
    const grants = getPermissionState(s.session).grants;
    expect(grants.get(A, "microphone")).toMatchObject({ decision: "allow", source: "user" });
    expect(grants.get(A, "camera")).toMatchObject({ decision: "allow", source: "user" });
    expect(grants.get(A, "media")).toBeUndefined(); // 授予表里没有合称这一条
    expect(s.check("media", A, { isMainFrame: true, mediaType: "audio" })).toBe(true);
    expect(s.check("media", A, { isMainFrame: true, mediaType: "video" })).toBe(true);

    // 没给 mediaTypes（认不出类型）= 两个都要
    const other = await setup({}, `${B}/page`);
    const unknownTypes = other.request("media", { requestingUrl: `${B}/page`, isMainFrame: true });
    await flush();
    expect(firstPrompt(other.session, "permission").detail).toEqual({ permission: "media", origin: B });
    other.session.prompts.answer(firstPrompt(other.session, "permission").id, { action: "deny" });
    await flush();
    expect(unknownTypes).toHaveBeenCalledWith(false);
  });

  it("R9-02：只问还没授予的那一项——麦克风已授予、页面又要「麦克风 + 摄像头」时，提示只写摄像头；允许后只新增摄像头的授予", async () => {
    const s = await setup();
    getPermissionState(s.session).grants.allow(A, "microphone", "user");
    const cb = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio", "video"] });
    await flush();
    const p = firstPrompt(s.session, "permission");
    expect(p.detail).toEqual({ permission: "camera", origin: A });
    s.session.prompts.answer(p.id, { action: "allow" }); // 仅这一次：回调放行，但不新增授予
    await flush();
    expect(cb).toHaveBeenCalledWith(true);
    expect(getPermissionState(s.session).grants.get(A, "camera")).toBeUndefined();
    expect(s.check("media", A, { isMainFrame: true, mediaType: "video" })).toBe(false);
  });

  it("R9-02：任何一项被显式拒绝（AI 的 deny）→ 合并请求直接拒绝、不弹提示；只要另一项的请求照常询问", async () => {
    const s = await setup();
    getPermissionState(s.session).grants.deny(A, "camera", "ai");
    const both = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio", "video"] });
    await flush();
    expect(both).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
    const video = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["video"] });
    await flush();
    expect(video).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
    // 麦克风没被拒：照常弹提示
    const audio = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio"] });
    await flush();
    expect(firstPrompt(s.session, "permission").detail).toEqual({ permission: "microphone", origin: A });
    expect(audio).not.toHaveBeenCalled();
  });

  it("media：用户拒绝 / 无人处理 / 跨源子框架 / Flowship 自己的页面 → 都不放行", async () => {
    const s = await setup();
    const denied = s.request("media");
    await flush();
    s.session.prompts.answer(firstPrompt(s.session, "permission").id, { action: "deny" });
    await flush();
    expect(denied).toHaveBeenCalledWith(false);
    // 冷却期内同请求直接拒绝，不再弹；冷却按项记：刚拒绝了「麦克风 + 摄像头」，只要麦克风 / 只要摄像头的请求也不重复弹
    const again = s.request("media");
    const againAudio = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["audio"] });
    const againVideo = s.request("media", { requestingUrl: `${A}/page`, isMainFrame: true, mediaTypes: ["video"] });
    await flush();
    expect(again).toHaveBeenCalledWith(false);
    expect(againAudio).toHaveBeenCalledWith(false);
    expect(againVideo).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(PERMISSION_COOLDOWN_MS + 1000);
    // 无人处理：60 秒后按拒绝，回调恰好一次
    const timeout = s.request("media");
    await flush();
    expect(s.session.prompts.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(PERMISSION_PROMPT_TIMEOUT_MS + 10);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(false);
    // 跨源子框架（被别的站点嵌着）：授予是按顶层站点给的，不让嵌进来的第三方蹭
    for (const origin of [A, B]) {
      getPermissionState(s.session).grants.allow(origin, "microphone", "user");
      getPermissionState(s.session).grants.allow(origin, "camera", "user");
    }
    // 请求：跨源子框架要先核对「顶层是否委托了它」（tab.evalInFrames）；这个假 tab 没有该方法 = 核对不出来 = 拒绝（被委托的情形见 browser-mic-prompt-gate.test.ts）
    const cross = s.request("media", { requestingUrl: `${B}/f`, isMainFrame: false, mediaTypes: ["audio"] });
    await flush();
    expect(cross).toHaveBeenCalledWith(false);
    // 检查：enumerateDevices 形状（带 securityOrigin）的跨源框架检查照旧拒绝——设备名不给第三方框架；
    // 夹在别的站点里的「同源于顶层」框架（origin = 顶层、embeddingOrigin ≠ origin）也拒绝
    // （第二十二轮起 media 的检查在授予之前一律回 false——含 permissions.query 形状的跨源框架检查：回 true 会让 WebRTC 的 ICE 收集拿到真实 IP，见 browser-mic-prompt-gate.test.ts 的 A）
    expect(s.check("media", B, { isMainFrame: false, securityOrigin: B })).toBe(false);
    expect(s.check("media", A, { isMainFrame: false, embeddingOrigin: B })).toBe(false);
    expect(s.check("media", A, { isMainFrame: false })).toBe(true); // 同源子框架照常
    // Flowship 自己的页面：即使有授予记录也什么都不给
    const app = await setup({}, `${APP_ORIGIN}/x`);
    expect(app.request("media", { requestingUrl: `${APP_ORIGIN}/x`, isMainFrame: true })).toHaveBeenCalledWith(false);
    expect(app.check("media", APP_ORIGIN)).toBe(false);
    expect(app.session.prompts.size()).toBe(0);
  });

  it("geolocation：发 permission 提示（detail 只有权限名 / origin），allow = 仅这一次", async () => {
    const s = await setup();
    const cb = s.request("geolocation");
    await flush();
    const p = firstPrompt(s.session, "permission");
    expect(p.detail).toEqual({ permission: "geolocation", origin: A });
    expect(p.host).toBe("a.example.com");
    expect(p.tabId).toBe(s.tab.id);
    expect(cb).not.toHaveBeenCalled();
    expect(s.session.prompts.answer(p.id, { action: "allow" })).toBe(true);
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(true);
    // 仅这一次：下一次请求又要问；检查处理器也不认
    expect(s.check("geolocation")).toBe(false);
    s.request("geolocation");
    await flush();
    expect(s.session.prompts.size()).toBe(1);
  });

  it("allow-session：之后同 origin 同权限不再弹提示，检查处理器也认；别的 origin / 权限仍要问", async () => {
    const s = await setup();
    const cb = s.request("notifications");
    await flush();
    s.session.prompts.answer(firstPrompt(s.session, "permission").id, { action: "allow-session" });
    await flush();
    expect(cb).toHaveBeenCalledWith(true);
    expect(getPermissionState(s.session).grants.get(A, "notifications")).toMatchObject({ decision: "allow", source: "user" });

    const cb2 = s.request("notifications");
    await flush();
    expect(cb2).toHaveBeenCalledWith(true);
    expect(s.session.prompts.size()).toBe(0);
    expect(s.check("notifications")).toBe(true);

    s.request("geolocation");
    await flush();
    expect(s.session.prompts.size()).toBe(1);
    expect(s.check("notifications", B)).toBe(false);
  });

  it("deny：回调 false；冷却期内同请求直接拒绝（不再弹），过了冷却才重新问", async () => {
    const s = await setup();
    const cb = s.request("geolocation");
    await flush();
    s.session.prompts.answer(firstPrompt(s.session, "permission").id, { action: "deny" });
    await flush();
    expect(cb).toHaveBeenCalledWith(false);

    const cb2 = s.request("geolocation");
    await flush();
    expect(cb2).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);

    await vi.advanceTimersByTimeAsync(PERMISSION_COOLDOWN_MS + 1000);
    s.request("geolocation");
    await flush();
    expect(s.session.prompts.size()).toBe(1);
  });

  it("超时（60 秒无人处理）→ 默认拒绝，回调恰好一次", async () => {
    const s = await setup();
    const cb = s.request("geolocation");
    await flush();
    expect(s.session.prompts.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(PERMISSION_PROMPT_TIMEOUT_MS + 10);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
  });

  it("同一 tab + origin + 权限的并发请求合并成一个提示，回答后各自回调一次", async () => {
    const s = await setup();
    const cbs = [s.request("clipboard-read"), s.request("clipboard-read"), s.request("clipboard-read")];
    await flush();
    expect(s.session.prompts.size()).toBe(1);
    s.session.prompts.answer(firstPrompt(s.session, "permission").id, { action: "allow-session" });
    await flush();
    for (const cb of cbs) {
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith(true);
    }
    // 不同权限各有各的提示
    s.request("geolocation");
    s.request("midi");
    await flush();
    expect(s.session.prompts.size()).toBe(2);
  });

  it("主框架导航离开 → 该 tab 上的权限提示作废（回调 false）；同文档导航 / 子框架导航不作废", async () => {
    const s = await setup();
    const cb = s.request("geolocation");
    await flush();
    s.tab.wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    s.tab.wc.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    await flush();
    expect(s.session.prompts.size()).toBe(1);
    expect(cb).not.toHaveBeenCalled();
    s.tab.wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
  });

  it("tab 销毁 → 权限提示作废（回调 false）；会话销毁 → 全部按默认拒绝", async () => {
    const s = await setup();
    const cb = s.request("geolocation");
    await flush();
    s.tab.destroy();
    await flush();
    expect(cb).toHaveBeenCalledWith(false);

    const s2 = await setup();
    const cb2 = s2.request("geolocation");
    await flush();
    s2.session.destroy();
    await flush();
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledWith(false);
  });

  it("跨源子框架（origin ≠ 顶层）一律拒绝、不弹提示；同源子框架正常询问", async () => {
    const s = await setup();
    const cb = s.request("geolocation", { requestingUrl: "https://evil.example.org/frame", isMainFrame: false });
    await flush();
    expect(cb).toHaveBeenCalledWith(false);
    expect(s.session.prompts.size()).toBe(0);
    s.request("geolocation", { requestingUrl: `${A}/frame`, isMainFrame: false });
    await flush();
    expect(s.session.prompts.size()).toBe(1);
    // 检查处理器：授予是按顶层站点给的——同源的框架认；被别的站点嵌着（embeddingOrigin ≠ 请求来源）/ 别的站点嵌在本页里，都不认
    const grants = getPermissionState(s.session).grants;
    grants.allow(A, "geolocation", "user");
    grants.allow(B, "geolocation", "user");
    expect(s.check("geolocation", A, { isMainFrame: true })).toBe(true);
    expect(s.check("geolocation", A, { isMainFrame: false })).toBe(true);
    expect(s.check("geolocation", A, { isMainFrame: false, embeddingOrigin: B })).toBe(false);
    expect(s.check("geolocation", B, { isMainFrame: false, embeddingOrigin: A })).toBe(false);
    // 放行请求同理：B 的框架嵌在顶层 A 里，即使 B 有授予记录也拒绝
    const cb2 = s.request("geolocation", { requestingUrl: `${B}/f`, isMainFrame: false });
    expect(cb2).toHaveBeenCalledWith(false);
  });

  it("提示条挂太多时（上限 8）溢出的请求按拒绝处理，不会卡住回调", async () => {
    const s = await setup();
    const cbs: Array<ReturnType<typeof vi.fn>> = [];
    for (let i = 0; i < 10; i++) cbs.push(s.request("geolocation", { requestingUrl: `https://h${i}.example.com/`, isMainFrame: true }, s.tab.wc));
    await flush();
    // 这些请求的 origin 与顶层 A 不同、又是主框架——策略按「主框架」询问；上限之外的立即被拒
    expect(s.session.prompts.size()).toBeLessThanOrEqual(8);
    const settled = cbs.filter((c) => c.mock.calls.length > 0);
    expect(settled.every((c) => c.mock.calls.length === 1 && c.mock.calls[0][0] === false)).toBe(true);
  });
});

describe("授予的生命周期", () => {
  it("AI 授予（source:ai）只在 pagePermissions 开着时生效；关掉后回到询问", async () => {
    const s = await setup({ pagePermissions: true });
    getPermissionState(s.session).grants.allow(A, "geolocation", "ai");
    const cb = s.request("geolocation");
    expect(cb).toHaveBeenCalledWith(true);
    expect(s.check("geolocation")).toBe(true);
    s.config.pagePermissions = false;
    const cb2 = s.request("geolocation");
    await flush();
    expect(cb2).not.toHaveBeenCalled();
    expect(s.session.prompts.size()).toBe(1);
    expect(s.check("geolocation")).toBe(false);
  });

  it("清除浏览数据 / 会话销毁：授予与冷却清空", async () => {
    const s = await setup();
    const state = getPermissionState(s.session);
    state.grants.allow(A, "notifications", "user");
    state.cooldown.set("k", Date.now() + 99_999);
    state.onBrowsingDataCleared();
    expect(state.grants.size).toBe(0);
    expect(state.cooldown.size).toBe(0);
    state.grants.allow(A, "midi", "user");
    s.session.destroy();
    expect(state.grants.size).toBe(0);
  });
});

describe("定位模拟自动授权（修「定位模拟基本无效」）", () => {
  const geo = { geolocation: { latitude: 31.2, longitude: 121.5 } };

  it("emulate 设了位置：当前 origin 免提示放行（请求 + 检查）；别的 origin 不放行；回到原 origin 又放行", async () => {
    const s = await setup();
    expect(s.check("geolocation")).toBe(false); // 没模拟：不放行
    await s.tab.applyEmulation(geo);
    const cb = s.request("geolocation");
    await flush();
    expect(cb).toHaveBeenCalledWith(true);
    expect(s.session.prompts.size()).toBe(0);
    expect(s.check("geolocation")).toBe(true);
    // 导航到别的 origin：不再放行（要问）
    s.tab.url = `${B}/`;
    expect(s.check("geolocation", B)).toBe(false);
    const cb2 = s.request("geolocation", { requestingUrl: `${B}/`, isMainFrame: true });
    await flush();
    expect(cb2).not.toHaveBeenCalled();
    expect(s.session.prompts.size()).toBe(1);
    // 回到被模拟的 origin：又放行
    s.tab.url = `${A}/other`;
    expect(s.check("geolocation", A)).toBe(true);
  });

  it("只对 geolocation 生效；通知等仍要问", async () => {
    const s = await setup();
    await s.tab.applyEmulation(geo);
    s.request("notifications");
    await flush();
    expect(s.session.prompts.size()).toBe(1);
  });

  it("模拟里改别的项（UA / 视口）不重绑 origin；reset 之后不再放行", async () => {
    const s = await setup();
    await s.tab.applyEmulation(geo);
    s.tab.url = `${B}/`;
    await s.tab.applyEmulation({ userAgent: "x" }); // 不动定位：绑定仍是 A
    expect(s.check("geolocation", B)).toBe(false);
    s.tab.url = `${A}/`;
    expect(s.check("geolocation", A)).toBe(true);
    await s.tab.applyEmulation({ reset: true });
    expect(s.check("geolocation", A)).toBe(false);
  });

  it("在空白页上设置位置：等第一次导航提交后绑定到那个 origin", async () => {
    const s = await setup({}, "about:blank");
    await s.tab.applyEmulation(geo);
    expect(s.gate.emulatedGeolocationOrigins(s.tab)).toEqual([]);
    s.tab.url = "https://c.example.com/";
    s.tab.wc.emit("did-navigate", {}, "https://c.example.com/");
    expect(s.gate.emulatedGeolocationOrigins(s.tab)).toEqual(["https://c.example.com"]);
    expect(s.check("geolocation", "https://c.example.com")).toBe(true);
    // 之后再导航不会改绑
    s.tab.url = `${B}/`;
    s.tab.wc.emit("did-navigate", {}, `${B}/`);
    expect(s.gate.emulatedGeolocationOrigins(s.tab)).toEqual(["https://c.example.com"]);
  });

  it("模拟只属于设置它的那个 tab：别的 tab 同 origin 仍要问", async () => {
    const s = await setup();
    const tab2 = await s.openTab(`${A}/second`);
    s.gate.bindTab(tab2);
    await s.tab.applyEmulation(geo);
    const cb = vi.fn();
    s.gate.handleRequest(tab2.wc, "geolocation", cb, { requestingUrl: `${A}/second`, isMainFrame: true });
    await flush();
    expect(cb).not.toHaveBeenCalled();
    expect(s.session.prompts.size()).toBe(1);
  });
});

describe("通知：不弹系统通知（代理 + fail closed）", () => {
  it("请求通知并被允许：先装代理（binding + 新文档脚本 + 当前文档）再回调 true；之后检查处理器才报已授予", async () => {
    const s = await setup();
    getPermissionState(s.session).grants.allow(A, "notifications", "user");
    expect(s.check("notifications")).toBe(false); // 代理没装好：不报已授予（否则页面读到 granted 直接弹真通知）
    const cb = s.request("notifications");
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(true);
    const methods = s.tab.sent.map((x) => x.method);
    expect(methods).toEqual(["Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"]);
    expect(s.tab.sent[0].params).toEqual({ name: NOTIFY_BINDING_NAME });
    expect(s.tab.sent[1].params.source).toBe(NOTIFICATION_STUB_SOURCE);
    expect(s.tab.sent[2].params.expression).toBe(NOTIFICATION_STUB_SOURCE);
    expect(s.check("notifications")).toBe(true);
    // 已装好：再来一次不重复安装
    s.request("notifications");
    await flush();
    expect(s.tab.sent).toHaveLength(3);
  });

  /** 装好通知代理（首次安装），回「会话重放钩子」——debugger 重连 / 回收后唤醒重建会话时重放安装的入口（只主会话）。`ctl` 可让 add 失败 / remove 失败 / binding 失败 */
  const installedNotifStub = async () => {
    const s = await setup();
    const ctl = { seq: 0, addFails: false, removeFails: false, bindingFails: false };
    s.tab.sendImpl = async (method) => {
      if (method === "Runtime.addBinding" && ctl.bindingFails) throw new Error("cdp down");
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        if (ctl.addFails) throw new Error("cdp down");
        return { identifier: `notif-${++ctl.seq}` };
      }
      if (method === "Page.removeScriptToEvaluateOnNewDocument" && ctl.removeFails) throw new Error("No script with given id found");
      return {};
    };
    getPermissionState(s.session).grants.allow(A, "notifications", "user");
    s.request("notifications");
    await flush();
    expect(s.check("notifications")).toBe(true);
    // 首次安装：没有旧编号可摘，序列与以前一样
    expect(s.tab.sent.map((x) => x.method)).toEqual(["Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"]);
    const [hook] = [...s.tab.sessionHooks];
    expect(hook).toBeDefined();
    const replay = async () => {
      s.tab.sent.length = 0;
      await hook!(null);
      return s.tab.sent.map((x) => x.method);
    };
    /** 本次重放里被摘的编号（没发 remove 就是 undefined） */
    const removedId = () => s.tab.sent.find((x) => x.method === "Page.removeScriptToEvaluateOnNewDocument")?.params.identifier;
    return { s, ctl, replay, removedId };
  };

  it("重放安装（会话重建时钩子再走一遍）：先注册新的、成功后再摘上一次注册的，存活的注册始终只有一份；摘除失败也照常装（评审 r56 P3-5）", async () => {
    const { ctl, replay, removedId } = await installedNotifStub();
    expect(await replay()).toEqual([
      "Runtime.addBinding",
      "Page.addScriptToEvaluateOnNewDocument",
      "Page.removeScriptToEvaluateOnNewDocument",
      "Runtime.evaluate",
    ]);
    expect(removedId()).toBe("notif-1");
    // 再重放一次：摘的是上一次登记的 notif-2，不是第一份——存活的注册始终只有一份
    await replay();
    expect(removedId()).toBe("notif-2");

    // 摘除失败：不影响安装，新编号照常登记，下一次摘的就是它
    ctl.removeFails = true;
    expect(await replay()).toEqual([
      "Runtime.addBinding",
      "Page.addScriptToEvaluateOnNewDocument",
      "Page.removeScriptToEvaluateOnNewDocument",
      "Runtime.evaluate",
    ]);
    ctl.removeFails = false;
    await replay();
    expect(removedId()).toBe("notif-4");
  });

  it("重放时新注册失败（CDP 抛错）：旧注册原样留着、不摘（不能让新文档裸奔）；下次重放成功再摘旧的（评审 r57 P3-5）", async () => {
    const { s, ctl, replay, removedId } = await installedNotifStub();
    ctl.addFails = true;
    s.tab.sent.length = 0;
    await expect(replay()).rejects.toThrow("cdp down"); // 钩子的失败由 tab 记日志；门闸此刻仍报已授予，所以旧桩必须留着
    expect(s.tab.sent.map((x) => x.method)).toEqual(["Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument"]); // 没有 remove、也没有补装当前文档
    expect(s.check("notifications")).toBe(true);
    // 恢复后的重放：摘的还是第一次登记的 notif-1（失败那次没有动记录）
    ctl.addFails = false;
    await replay();
    expect(removedId()).toBe("notif-1");
  });

  it("debugger 重新 attach（调试会话代数变了）：旧编号作废，重放时不拿它去摘（新会话里编号重新数，可能撞上别的脚本）；之后同一代内重放摘的是新编号（评审 r57 P3-4）", async () => {
    const { s, replay, removedId } = await installedNotifStub();
    s.tab.debuggerEpoch += 1; // 模拟 debugger 真掉线后重新 attach：旧会话里注册的脚本已随会话消失
    expect(await replay()).toEqual(["Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"]);
    expect(removedId()).toBeUndefined();
    // 新会话里登记的 notif-2 属于新一代：再重放就摘它
    await replay();
    expect(removedId()).toBe("notif-2");
  });

  it("debugger 重新 attach 之后重放，新注册失败：旧注册已随旧会话消失、新文档没有桩 → 闸门别再报已授予；下一次请求通知重新装好才恢复（评审 r58 P3-1）", async () => {
    const { s, ctl, replay } = await installedNotifStub();
    s.tab.debuggerEpoch += 1; // 模拟 debugger 真掉线后重新 attach：旧会话里的桩与 binding 都没了
    ctl.addFails = true;
    await expect(replay()).rejects.toThrow("cdp down");
    expect(s.check("notifications")).toBe(false); // 没有桩就不能报 granted，否则页面 `new Notification` 会弹真的系统通知
    // 未就绪期间会话钩子不再重放（它只在代理就绪时才跑，免得和重装抢）
    expect(await replay()).toEqual([]);
    // 下一次请求通知：重新装（这回装得上），回调 true、闸门恢复；旧代的旧编号不摘
    ctl.addFails = false;
    s.tab.sent.length = 0;
    const cb = s.request("notifications");
    await flush();
    expect(cb).toHaveBeenCalledWith(true);
    expect(s.check("notifications")).toBe(true);
    expect(s.tab.sent.map((x) => x.method)).toEqual(["Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"]);
  });

  it("重放时失败发生在 binding 这一步：同一代内保持已授予（旧桩与 binding 还在），换代之后同样不再报已授予（评审 r58 P3-1）", async () => {
    const { s, ctl, replay } = await installedNotifStub();
    ctl.bindingFails = true;
    await expect(replay()).rejects.toThrow("cdp down");
    expect(s.check("notifications")).toBe(true); // 同一代内：旧桩还在，照样拦通知
    s.tab.debuggerEpoch += 1;
    await expect(replay()).rejects.toThrow("cdp down");
    expect(s.check("notifications")).toBe(false); // 换代后失败：旧的都没了
  });

  it("源码契约：权限闸读的代数字段就是 tab 写的那个——改名要两边一起改，否则闸会静默按 0 算、其余测试照绿（评审 r58 P3-4）", () => {
    const gate = readSource("electron-app/browser/permission-gate.mjs");
    const tab = readSource("electron-app/browser/tab.mjs");
    const field = gate.match(/typeof tab\.(\w+) === "number" \? tab\.\1 : 0/)?.[1];
    expect(field, "permission-gate 的 epochOf 应当读 tab 上的一个数字字段").toBe("debuggerEpoch");
    // tab：构造时归零，全文件只有「真的新 attach」那一处 +1
    expect(tab).toMatch(new RegExp(`this\\.${field} = 0;`));
    expect(tab.match(new RegExp(`this\\.${field} \\+= 1;`, "g"))?.length).toBe(1);
    // 闸：两类登记（查询桩 / 通知桩）都把代数记进去，摘旧前比对
    expect(gate.match(/\{ id: added\.identifier, epoch \}/g)?.length).toBe(2);
    expect(gate.match(/old\.epoch === epoch/g)?.length).toBe(2);
  });

  it("代数设计依赖的 Chromium 行为由真机脚本 cdp-script-ids.cjs 钉住：断言一条不少、文档与脚本头写的 --timeout 一致（评审 r59 P3-1）", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const rel = "scripts/browser-e2e/cdp-script-ids.cjs";
    const raw = fs.readFileSync(path.join(root, rel), "utf-8"); // 脚本头的运行命令在注释里，要读原文
    // 断言 id 的清单与顺序：悄悄删一条断言（保绿）会在这里红；新增一条要同步改这份清单和文档
    const ids = [...readSource(rel).matchAll(/\bcheck\("([\w-]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual([
      "ids-form",
      "exec-order",
      "remove-all",
      "a-runs",
      "detach-drops-old",
      "ids-restart",
      "b-runs",
      "stale-remove-resolves",
      "stale-remove-collides",
      "crash-attached",
      "crash-keeps-script",
      "crash-ids-continue",
      "crash-both-run",
      "no-uncaught",
    ]);
    // 文档 §22.7 引用这个脚本并写了运行命令；脚本头与文档的 --timeout 不能一个 120 一个 300（同 capture-emulation-race 的先例，第九轮评审 P3-7）
    const doc = fs.readFileSync(path.join(root, "docs/BROWSER-AUTOMATION.md"), "utf-8");
    const timeoutOf = (text: string) => text.match(/cdp-script-ids\.cjs --timeout (\d+)/)?.[1];
    expect(timeoutOf(raw), "脚本头写了运行命令").toBeDefined();
    expect(timeoutOf(doc), "文档写了同一条运行命令").toBe(timeoutOf(raw));
  });

  it("代理装不上（CDP 失败）→ 不授予：请求回调 false，检查也是 false", async () => {
    const s = await setup();
    s.tab.sendImpl = async (method) => {
      if (method === "Runtime.addBinding") throw new Error("cdp down");
      return {};
    };
    getPermissionState(s.session).grants.allow(A, "notifications", "user");
    const cb = s.request("notifications");
    await flush();
    expect(cb).toHaveBeenCalledWith(false);
    expect(s.check("notifications")).toBe(false);
    expect(s.logs.join("\n")).toContain("通知代理安装失败");
  });

  it("子框架请求通知一律拒绝（代理只装在主框架）", async () => {
    const s = await setup();
    getPermissionState(s.session).grants.allow(A, "notifications", "user");
    const cb = s.request("notifications", { requestingUrl: `${A}/frame`, isMainFrame: false });
    await flush();
    expect(cb).toHaveBeenCalledWith(false);
    expect(s.tab.sent).toHaveLength(0);
    expect(s.check("notifications", A, { isMainFrame: false })).toBe(false);
  });

  it("页面发出的通知只进活动记录：剥格式字符、限长；binding 名不对 / 载荷畸形的忽略", async () => {
    const s = await setup();
    getPermissionState(s.session).grants.allow(A, "notifications", "user");
    s.request("notifications");
    await flush();
    const entries = () => s.session.activityLog.list().filter((e: { kind: string }) => e.kind === "notification");
    s.tab.emitCdp("Runtime.bindingCalled", { name: NOTIFY_BINDING_NAME, payload: JSON.stringify({ t: "你好\u202E\u200B世界", b: "正文".repeat(200) }) });
    s.tab.emitCdp("Runtime.bindingCalled", { name: "__other", payload: JSON.stringify({ t: "x", b: "y" }) });
    s.tab.emitCdp("Runtime.bindingCalled", { name: NOTIFY_BINDING_NAME, payload: "not json" });
    s.tab.emitCdp("Runtime.consoleAPICalled", { name: NOTIFY_BINDING_NAME, payload: "{}" });
    expect(entries()).toHaveLength(1);
    const e = entries()[0] as { actor: string; summary: string };
    expect(e.actor).toBe("system");
    expect(e.summary).toContain("你好世界");
    expect(e.summary).not.toMatch(/[\u202E\u200B]/);
    expect(e.summary.length).toBeLessThan(400);
  });

  it(`通知记录限速：每分钟最多 ${NOTIFY_RATE_PER_MIN} 条，超出只记一条「过于频繁」；过了窗口恢复`, async () => {
    const s = await setup();
    getPermissionState(s.session).grants.allow(A, "notifications", "user");
    s.request("notifications");
    await flush();
    const fire = () => s.tab.emitCdp("Runtime.bindingCalled", { name: NOTIFY_BINDING_NAME, payload: JSON.stringify({ t: "n", b: "" }) });
    for (let i = 0; i < NOTIFY_RATE_PER_MIN + 5; i++) fire();
    const notes = () => s.session.activityLog.list().filter((e: { kind: string }) => e.kind === "notification") as Array<{ summary: string }>;
    expect(notes()).toHaveLength(NOTIFY_RATE_PER_MIN + 1);
    expect(notes().filter((n) => n.summary.includes("过于频繁"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(61_000);
    fire();
    expect(notes()).toHaveLength(NOTIFY_RATE_PER_MIN + 2);
  });

  it("prepareGrant：只给就在该 origin 上的 tab 预装代理（仅 notifications）", async () => {
    const s = await setup();
    const other = await s.openTab(`${B}/`);
    s.gate.bindTab(other);
    expect(await s.gate.prepareGrant(s.session, A, "geolocation")).toBe(0);
    expect(await s.gate.prepareGrant(s.session, A, "notifications")).toBe(1);
    expect(s.tab.sent.length).toBeGreaterThan(0);
    expect((other as FakeTab).sent).toHaveLength(0);
  });
});

describe("通知代理源码（在 vm 里跑真代码）", () => {
  // 这组需要真定时器（show 事件靠 setTimeout 异步触发）；外层的 beforeEach 装了假定时器，这里覆盖回来
  beforeEach(() => {
    vi.useRealTimers();
  });

  const run = (permission: string) => {
    const sent: string[] = [];
    let constructed = 0;
    // 真浏览器里 Notification.prototype 继承 EventTarget.prototype；假实例的原型被设成它，这里保持一致
    class Notif extends EventTarget {
      static permission = permission;
      static maxActions = 2;
      static requestPermission = () => Promise.resolve(permission);
      constructor(
        public title: string,
        public options?: unknown,
      ) {
        super();
        constructed += 1;
      }
    }
    const ctx = vm.createContext({ EventTarget, Event, setTimeout, Notification: Notif, __flowshipNotify: (s: string) => sent.push(s) });
    vm.runInContext(NOTIFICATION_STUB_SOURCE, ctx);
    return { ctx, sent, constructed: () => constructed, Notif };
  };

  it("已授予：构造出假实例、不触发原生构造，标题 / 正文通过 binding 上报；binding 被取走（页面拿不到）", async () => {
    const r = run("granted");
    expect(vm.runInContext("typeof __flowshipNotify", r.ctx)).toBe("undefined");
    const fake = vm.runInContext("globalThis.n = new Notification('标题', { body: '正文', data: 7 }); n", r.ctx) as { title: string; body: string; data: number };
    expect(r.constructed()).toBe(0);
    expect(r.sent).toHaveLength(1);
    expect(JSON.parse(r.sent[0])).toEqual({ t: "标题", b: "正文" });
    expect(fake.title).toBe("标题");
    expect(fake.body).toBe("正文");
    expect(fake.data).toBe(7);
    // 静态成员照常可用
    expect(vm.runInContext("Notification.permission", r.ctx)).toBe("granted");
    expect(vm.runInContext("Notification.maxActions", r.ctx)).toBe(2);
    // show 事件会异步触发（有 onshow 的页面逻辑能继续）
    const shown = await new Promise<boolean>((resolve) => {
      (vm.runInContext("n", r.ctx) as { onshow: unknown }).onshow = () => resolve(true);
      setTimeout(() => resolve(false), 200);
    });
    expect(shown).toBe(true);
  });

  it("未授予：保持原生行为（交给引擎自己拒绝），不上报", () => {
    const r = run("denied");
    vm.runInContext("new Notification('x')", r.ctx);
    expect(r.constructed()).toBe(1);
    expect(r.sent).toHaveLength(0);
  });

  it("同一文档装两次是空操作；标题 / 正文在页面侧就被截断", () => {
    const r = run("granted");
    vm.runInContext(NOTIFICATION_STUB_SOURCE, r.ctx);
    vm.runInContext(`new Notification('${"T".repeat(1000)}', { body: '${"B".repeat(1000)}' })`, r.ctx);
    expect(r.sent).toHaveLength(1);
    const d = JSON.parse(r.sent[0]) as { t: string; b: string };
    expect(d.t.length).toBeLessThanOrEqual(200);
    expect(d.b.length).toBeLessThanOrEqual(300);
  });

  it("没有 binding / 没有 Notification 时静默不装（不抛错）", () => {
    const ctx = vm.createContext({ EventTarget, Event, setTimeout });
    expect(() => vm.runInContext(NOTIFICATION_STUB_SOURCE, ctx)).not.toThrow();
  });
});
