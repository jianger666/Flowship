/**
 * 电脑操作（Computer Use）统一工具：`computer_use`
 *
 * 注册门控（fail-closed）：
 * - 只有存在 taskId、非只读（!readOnly）且设置开关 `computerUseEnabled === true` 时才暴露给模型。
 * - 同时在 `flowship-tools.ts` 咽喉处对非属主群轮与过期会话做硬拒。
 */

import { promises as fs } from "node:fs";
import {
  Array as TBArray,
  Boolean as TBBoolean,
  Enum as TBEnum,
  Number as TBNumber,
  Object as TBObject,
  Optional as TBOptional,
  String as TBString,
} from "typebox/type";

import type {
  FlowshipToolContent,
  FlowshipToolContext,
  FlowshipToolDef,
  FlowshipToolResult,
} from "../flowship-tools";
import { writeEventAndPublish } from "../task-stream";
import { getComputerErrorCode } from "./bridge";
import { executeComputerAction, type ExecuteComputerInput } from "./controller";
import { getComputerUseEnabledSync } from "./settings";
import { resolveOwnedCaptureFile } from "./store";
import type { ComputerAction } from "./types";

export const COMPUTER_USE_TOOL_NAME = "computer_use";

const COMPUTER_ACTIONS: readonly ComputerAction[] = [
  "status",
  "find_app",
  "windows",
  "open_app",
  "focus",
  "observe",
  "capture",
  "attach",
  "invoke",
  "click",
  "scroll",
  "drag",
  "type_text",
  "key",
  "wait",
  "ask",
  "finish",
] as const;

const MAX_INLINE_IMAGE_BYTES = 1_500_000;

const asStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v : undefined;

const asNum = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};

const asBool = (v: unknown): boolean | undefined => {
  if (typeof v === "boolean") return v;
  return undefined;
};

const computerUseDef: FlowshipToolDef = {
  name: COMPUTER_USE_TOOL_NAME,
  label: "操作这台电脑",
  description: [
    "直接操作用户当前登录的桌面应用（找应用、唤起窗口、看控件/截图、点击输入、跨应用传图）。",
    "高效操作策略（减少往返、尽量 3~5 步完成）：",
    "1. 直接用 open_app(app, capture_after: true) 一步唤起/显示目标窗口并看画面（不必先调 status / find_app）。",
    "2. 截图默认 1x 逻辑像素（与窗口尺寸 1:1 对应），返回 windowBounds；优先直接传窗口相对坐标 rx/ry（即截图中的像素位置），无需换算屏幕偏移或 2x 缩放。",
    "3. 善用组合参数减少步数：type_text 可同时传 rx/ry（先点输入框再输入）、clear_first、press_enter（输入后直接回车发送）、wait_ms、capture_after: true（操作后顺手回传截图核对）。",
    "4. capture 本身会刷新观测与窗口边界，对微信等控件树稀疏的应用无需每步重复调用 observe。",
    "安全红线：",
    "- 点击/输入前须先有有效 capture 或 observe；接管交还或解锁后须重新查看窗口。",
    "- 密码/验证码/支付框禁止自动读取或填充，必须用 action='ask' 请用户手动完成。",
    "- 发送消息前核对当前会话与收件人无误后可直接发送，无需二次弹窗确认。",
    "- 收到 PAUSED_BY_USER 时立刻停手并结束本轮，告知用户已暂停交由其操作，操作完成后直接回复「继续」即可接着做；收到 SCREEN_LOCKED / AWAITING_UNLOCK_CONFIRM / STOPPED / DESKTOP_LOCKED_BY_OTHER_TASK 时立刻停手并如实告知。",
    "- 全部完成后调用 action='finish' 释放控制权。",
  ].join("\n"),
  parameters: TBObject({
    action: TBEnum([...COMPUTER_ACTIONS]),
    app: TBOptional(TBString({ description: "目标应用名或 Bundle ID（如 WeChat / Cursor / TextEdit）" })),
    window_id: TBOptional(TBNumber({ description: "可选窗口 ID" })),
    ref: TBOptional(TBString({ description: "observe 返回的控件编号（如 el_1）" })),
    rx: TBOptional(TBNumber({ description: "推荐：目标窗口内相对坐标 X（1x 截图上的像素 X，自动加 windowBounds.x）" })),
    ry: TBOptional(TBNumber({ description: "推荐：目标窗口内相对坐标 Y（1x 截图上的像素 Y，自动加 windowBounds.y）" })),
    x: TBOptional(TBNumber({ description: "屏幕全局坐标 X（pt）" })),
    y: TBOptional(TBNumber({ description: "屏幕全局坐标 Y（pt）" })),
    end_rx: TBOptional(TBNumber({ description: "drag 终点窗口相对 X" })),
    end_ry: TBOptional(TBNumber({ description: "drag 终点窗口相对 Y" })),
    end_x: TBOptional(TBNumber({ description: "drag 终点屏幕 X" })),
    end_y: TBOptional(TBNumber({ description: "drag 终点屏幕 Y" })),
    button: TBOptional(TBEnum(["left", "right", "double"])),
    delta_x: TBOptional(TBNumber({ description: "横向滚动量" })),
    delta_y: TBOptional(TBNumber({ description: "纵向滚动量（负数为向下）" })),
    text: TBOptional(TBString({ description: "type_text 要输入的文字" })),
    clear_first: TBOptional(TBBoolean({ description: "type_text 输入前是否先全选清空" })),
    press_enter: TBOptional(TBBoolean({ description: "type_text 输入完成后是否立刻按回车发送/提交" })),
    key: TBOptional(TBString({ description: "key 按键名（如 return / escape / tab / v / c / a）" })),
    modifiers: TBOptional(TBArray(TBString({ description: "修饰键：cmd / ctrl / alt / shift" }))),
    capture_id: TBOptional(TBString({ description: "当前任务产生的截图 ID（供 attach 引用）" })),
    capture_after: TBOptional(TBBoolean({ description: "推荐：执行 open_app/focus/click/type_text/key 后顺手等待并截取当前窗口回传，省去一次往返" })),
    step_label: TBOptional(TBString({ description: "在悬浮状态条展示的简短步骤说明" })),
    wait_ms: TBOptional(TBNumber({ description: "wait 毫秒数（100-10000），或 capture_after 截图前等待毫秒数" })),
    question: TBOptional(TBString({ description: "ask 请用户配合完成的说明" })),
    summary: TBOptional(TBString({ description: "finish 结束摘要" })),
  }),
  handler: async (
    args: Record<string, unknown>,
    callerToken: string | undefined,
    ctx?: FlowshipToolContext,
  ): Promise<FlowshipToolResult> => {
    const taskId = ctx?.taskId;
    if (!taskId) {
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, code: "INTERNAL_ERROR", error: "缺少任务上下文，无法操作电脑" }) }],
        isError: true,
      };
    }

    const action = asStr(args.action) as ComputerAction | undefined;
    if (!action || !(COMPUTER_ACTIONS as readonly string[]).includes(action)) {
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, code: "INTERNAL_ERROR", error: `无效的 action：${String(args.action)}` }) }],
        isError: true,
      };
    }

    const input: ExecuteComputerInput = {
      action,
      app: asStr(args.app),
      windowId: asNum(args.window_id),
      ref: asStr(args.ref),
      rx: asNum(args.rx),
      ry: asNum(args.ry),
      x: asNum(args.x),
      y: asNum(args.y),
      endRx: asNum(args.end_rx),
      endRy: asNum(args.end_ry),
      endX: asNum(args.end_x),
      endY: asNum(args.end_y),
      button: asStr(args.button) as "left" | "right" | "double" | undefined,
      deltaX: asNum(args.delta_x),
      deltaY: asNum(args.delta_y),
      text: typeof args.text === "string" ? args.text : undefined,
      clearFirst: asBool(args.clear_first),
      pressEnter: asBool(args.press_enter),
      key: asStr(args.key),
      modifiers: Array.isArray(args.modifiers)
        ? args.modifiers.filter((m): m is string => typeof m === "string")
        : undefined,
      captureId: asStr(args.capture_id),
      captureAfter: asBool(args.capture_after),
      stepLabel: asStr(args.step_label),
      waitMs: asNum(args.wait_ms),
      question: asStr(args.question),
      summary: asStr(args.summary),
    };

    try {
      const result = await executeComputerAction(input, {
        taskId,
        runId: callerToken || "default",
      });

      const content: FlowshipToolContent = [
        { type: "text", text: JSON.stringify({ ok: true, ...result }) },
      ];

      // 只要本次返回包含截图（独立 capture 或 capture_after: true），就把图片块给模型看并在对话流落缩略图事件
      if (result.capture && typeof result.capture === "object") {
        const cap = result.capture as {
          captureId?: string;
          url?: string;
          appName?: string;
          windowTitle?: string;
          width?: number;
          height?: number;
        };
        if (cap.captureId) {
          const owned = await resolveOwnedCaptureFile(taskId, cap.captureId);
          if (owned) {
            const buf = await fs.readFile(owned.filePath).catch(() => null);
            if (buf && buf.byteLength > 0 && buf.byteLength <= MAX_INLINE_IMAGE_BYTES) {
              content.push({
                type: "image",
                data: buf.toString("base64"),
                mimeType: "image/png",
              });
            }
          }
          await writeEventAndPublish(taskId, {
            kind: "info",
            text: `已截取 ${cap.appName || "桌面"}${cap.windowTitle ? ` · ${cap.windowTitle}` : ""} 画面`,
            meta: {
              subkind: "computer_capture",
              captureId: cap.captureId,
              url: cap.url,
              appName: cap.appName || "",
              windowTitle: cap.windowTitle || "",
              width: cap.width || 0,
              height: cap.height || 0,
            },
          }).catch(() => {});
        }
      }

      return { content };
    } catch (err) {
      const code = getComputerErrorCode(err);
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, code, error: message }) }],
        isError: true,
      };
    }
  },
};

export const getComputerTools = (opts: {
  taskId?: string;
  readOnly?: boolean;
}): FlowshipToolDef[] => {
  if (!opts.taskId || opts.readOnly) return [];
  if (!getComputerUseEnabledSync()) return [];
  return [computerUseDef];
};

export const __getComputerUseToolDefForTest = (): FlowshipToolDef => computerUseDef;
