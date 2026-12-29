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
import { ComputerError } from "./bridge";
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

const computerUseDef: FlowshipToolDef = {
  name: COMPUTER_USE_TOOL_NAME,
  label: "操作这台电脑",
  description: [
    "直接操作用户当前登录的桌面应用（同一套通用桌面控制能力：查应用、切窗口、看控件/截图、点击输入、跨应用传图）。",
    "关键规则：",
    "1. 点击/输入前先 observe（接管交还或解锁后必须重新 observe，禁止盲点旧坐标）。",
    "2. 密码/验证码/支付框禁止自动读取或填充，必须用 action='ask' 请用户手动完成。",
    "3. 截图请用 action='capture'，跨应用传图用 action='attach' 引用当前任务的 captureId。",
    "4. 发送消息或提交前先确认目标应用与会话/对象无误，确认后可直接用 key（如 return / cmd+return）或 click 发送，无需等待二次审批。",
    "5. 收到 PAUSED_BY_USER / SCREEN_LOCKED / AWAITING_UNLOCK_CONFIRM / STOPPED / DESKTOP_LOCKED_BY_OTHER_TASK 时立刻停止继续操作并如实告知用户。",
    "6. 任务完成后调用 action='finish' 释放桌面控制权。",
  ].join("\n"),
  parameters: TBObject({
    action: TBEnum([...COMPUTER_ACTIONS]),
    app: TBOptional(TBString({ description: "目标应用名或 Bundle ID（如 WeChat / Cursor / TextEdit）" })),
    window_id: TBOptional(TBNumber({ description: "可选窗口 ID" })),
    ref: TBOptional(TBString({ description: "observe 返回的控件编号（如 e1）" })),
    x: TBOptional(TBNumber({ description: "屏幕坐标 X（pt）" })),
    y: TBOptional(TBNumber({ description: "屏幕坐标 Y（pt）" })),
    end_x: TBOptional(TBNumber({ description: "drag 终点 X" })),
    end_y: TBOptional(TBNumber({ description: "drag 终点 Y" })),
    button: TBOptional(TBEnum(["left", "right", "double"])),
    delta_x: TBOptional(TBNumber({ description: "横向滚动量" })),
    delta_y: TBOptional(TBNumber({ description: "纵向滚动量（负数为向下）" })),
    text: TBOptional(TBString({ description: "type_text 要输入的文字" })),
    key: TBOptional(TBString({ description: "key 按键名（如 return / escape / tab / v / c / a）" })),
    modifiers: TBOptional(TBArray(TBString({ description: "修饰键：cmd / ctrl / alt / shift" }))),
    capture_id: TBOptional(TBString({ description: "当前任务产生的截图 ID（供 attach 引用）" })),
    step_label: TBOptional(TBString({ description: "在悬浮状态条展示的简短步骤说明" })),
    wait_ms: TBOptional(TBNumber({ description: "wait 毫秒数（100-10000）" })),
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
      x: asNum(args.x),
      y: asNum(args.y),
      endX: asNum(args.end_x),
      endY: asNum(args.end_y),
      button: asStr(args.button) as "left" | "right" | "double" | undefined,
      deltaX: asNum(args.delta_x),
      deltaY: asNum(args.delta_y),
      text: typeof args.text === "string" ? args.text : undefined,
      key: asStr(args.key),
      modifiers: Array.isArray(args.modifiers)
        ? args.modifiers.filter((m): m is string => typeof m === "string")
        : undefined,
      captureId: asStr(args.capture_id),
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

      // 截图成功：将图片作为 image block 传给模型看，并在对话流落一条带缩略图 meta 的 info 事件
      if (action === "capture" && result.capture && typeof result.capture === "object") {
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
      const code = err instanceof ComputerError ? err.code : "INTERNAL_ERROR";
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
