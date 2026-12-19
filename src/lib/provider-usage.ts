/**
 * 提供方账号用量 / 配额展示的共享类型与中文格式化工具
 *
 * 当前仅 Antigravity CLI（`agy usage --json`）原生支持账号级剩余配额查询；
 * 后续若有其他提供方支持，只需扩展 `supportsProviderUsage` 与对应服务端拉取逻辑。
 */

import { isAntigravityProvider } from "@/lib/types";

export interface ProviderUsageBucket {
  id: string;
  /** 展示用中文名称（如「每周限额」「5 小时限额」） */
  label: string;
  rawLabel?: string;
  /** 剩余百分比 0..100；无百分比时为 null */
  remainingPercent: number | null;
  /** 可选离散余额文本（如积分数量） */
  remainingAmount?: string;
  /** ISO 重置时间（若返回） */
  resetTime?: string;
  /** 距离重置的剩余秒数（相对 fetchedAt） */
  resetInSeconds?: number;
  disabled?: boolean;
}

export interface ProviderUsageGroup {
  id: string;
  /** 展示用中文分组名（如「Gemini 模型」「Claude 与 GPT 模型」） */
  label: string;
  rawLabel?: string;
  buckets: ProviderUsageBucket[];
}

export interface ProviderUsageSnapshot {
  provider: string;
  fetchedAt: number;
  groups: ProviderUsageGroup[];
  note?: string;
}

/** 当前提供方是否支持在输入框底栏直接查看账号剩余用量 */
export const supportsProviderUsage = (providerId: string): boolean =>
  isAntigravityProvider(providerId);

/** 将常见英文模型分组名映射为自然中文，未知分组保留原文 */
export const translateUsageGroupLabel = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return "模型额度";
  const lower = trimmed.toLowerCase();
  if (/^gemini\s+models?$/.test(lower)) return "Gemini 模型";
  if (/^gemini\s+pro(?:\s+models?)?$/.test(lower)) return "Gemini Pro 模型";
  if (/^gemini\s+flash(?:\s+models?)?$/.test(lower)) return "Gemini Flash 模型";
  if (lower.includes("claude") && lower.includes("gpt")) {
    return "Claude 与 GPT 模型";
  }
  if (/^claude(?:\s+models?)?$/.test(lower)) return "Claude 模型";
  if (/^gpt(?:\s+models?)?$/.test(lower)) return "GPT 模型";
  if (/^ai\s*credits?$/.test(lower)) return "AI 积分";
  return trimmed;
};

/** 将常见英文窗口限额名映射为自然中文，未知标签保留原文 */
export const translateUsageBucketLabel = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return "限额";
  const lower = trimmed.toLowerCase();
  if (/weekly|7\s*d(?:ays?)?/i.test(lower)) return "每周限额";
  if (/5\s*h(?:ours?|r)?|five[- ]?hour/i.test(lower)) return "5 小时限额";
  if (/daily|24\s*h(?:ours?|r)?/i.test(lower)) return "每日限额";
  if (/(?:^|\b)1\s*h(?:our|r)?\b|hourly/i.test(lower)) return "每小时限额";
  if (/monthly|30\s*d(?:ays?)?/i.test(lower)) return "每月限额";
  return trimmed;
};

/**
 * 将配额重置时间格式化为中文倒计时（如「3 天 21 小时后重置」「3 小时 57 分钟后重置」）。
 * 优先按绝对 `resetTime` 与当前时间计算，否则按 `resetInSeconds` 结合 `fetchedAt` 推算。
 */
export const formatResetCountdown = (
  bucket: Pick<ProviderUsageBucket, "resetTime" | "resetInSeconds">,
  fetchedAt?: number,
  nowMs: number = Date.now(),
): string | null => {
  let remainSec: number | null = null;
  if (bucket.resetTime) {
    const targetMs = Date.parse(bucket.resetTime);
    if (Number.isFinite(targetMs)) {
      remainSec = Math.floor((targetMs - nowMs) / 1000);
    }
  }
  if (
    remainSec === null &&
    typeof bucket.resetInSeconds === "number" &&
    Number.isFinite(bucket.resetInSeconds)
  ) {
    const elapsedSec =
      typeof fetchedAt === "number" && Number.isFinite(fetchedAt)
        ? Math.max(0, Math.floor((nowMs - fetchedAt) / 1000))
        : 0;
    remainSec = Math.floor(bucket.resetInSeconds - elapsedSec);
  }
  if (remainSec === null) return null;
  if (remainSec <= 60) return "即将重置";

  const totalMinutes = Math.floor(remainSec / 60);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days} 天 ${hours} 小时后重置` : `${days} 天后重置`;
  }
  if (hours > 0) {
    return minutes > 0
      ? `${hours} 小时 ${minutes} 分钟后重置`
      : `${hours} 小时后重置`;
  }
  return `${minutes} 分钟后重置`;
};
