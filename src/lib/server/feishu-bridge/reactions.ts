/**
 * 飞书注入结果 emoji 回执（决策 #16）
 *
 * - sent → Get（用户指定 GET；实测键名大小写敏感，GET 非法）
 * - queued → Get（T8 用户拍板：不要 Typing 敲键盘动画、两态统一 Get）
 * - failed → CrossMark（❌）
 * - skipped → 不点
 *
 * reaction 失败静默降级（锦上添花、不影响注入）。
 * 点完不记（queued/sent 两态同表情，不需要事后撤 / 升级）。
 */

import {
  addInjectResultListener,
  type InjectResultPayload,
} from "./router";
import { addReaction } from "./lark-api";

/** 实测可用的 emoji_type（2026-07-18 lark-cli 试点） */
export const EMOJI_SENT = "Get";
export const EMOJI_QUEUED = "Get";
export const EMOJI_FAILED = "CrossMark";

const REG_KEY = "__flowshipFeishuReactionReceiptsV1__";

type ReactionsGlobal = {
  registered: boolean;
  unsubInject: (() => void) | null;
};

const getReg = (): ReactionsGlobal => {
  const g = globalThis as unknown as Record<string, ReactionsGlobal | undefined>;
  if (!g[REG_KEY]) {
    g[REG_KEY] = { registered: false, unsubInject: null };
  }
  return g[REG_KEY]!;
};

const emojiForKind = (kind: InjectResultPayload["kind"]): string | null => {
  if (kind === "sent") return EMOJI_SENT;
  if (kind === "queued") return EMOJI_QUEUED;
  if (kind === "failed") return EMOJI_FAILED;
  return null;
};

const handleInjectResult = async (
  payload: InjectResultPayload,
): Promise<void> => {
  const emoji = emojiForKind(payload.kind);
  if (!emoji || !payload.messageId) return;
  try {
    await addReaction(payload.messageId, emoji);
  } catch (err) {
    // 回执失败不影响注入主路径
    console.warn(
      "[feishu-bridge/reactions] 点表情失败:",
      err instanceof Error ? err.message : err,
    );
  }
};

/** 挂上 inject 监听（globalThis 幂等）；启动链由主线调 */
export const ensureReactionReceiptsRegistered = (): void => {
  const reg = getReg();
  if (reg.registered) return;
  reg.unsubInject = addInjectResultListener((p) => {
    void handleInjectResult(p);
  });
  reg.registered = true;
};

/** 单测重置 */
export const __resetReactionsForTest = (): void => {
  const reg = getReg();
  reg.unsubInject?.();
  reg.unsubInject = null;
  reg.registered = false;
};
