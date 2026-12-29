/**
 * 电脑操作（Computer Use）开关读取（server 侧）。
 *
 * 硬性规则（fail-closed）：
 * - 唯一总开关 `computerUseEnabled` 默认关闭（false）
 * - 仅当 config.json 中明确为 `true` 时才视为开启
 * - 读盘失败、缺失、坏值一律视为关闭（false）
 */

import { onSettingsWritten, readSettingsFile } from "../settings-fs";

export const COMPUTER_USE_SETTING_KEY = "computerUseEnabled";

const CACHE_KEY = "__flowshipComputerSettingsV1__";
const WATCH_KEY = "__flowshipComputerSettingsWatchV1__";

interface Holder {
  enabled: boolean;
  loaded: boolean;
  listeners: Set<(enabled: boolean) => void>;
}

const holder = (): Holder => {
  const g = globalThis as unknown as Record<string, Holder | undefined>;
  if (!g[CACHE_KEY]) {
    g[CACHE_KEY] = { enabled: false, loaded: false, listeners: new Set() };
  }
  return g[CACHE_KEY]!;
};

const apply = (next: boolean): void => {
  const h = holder();
  if (h.enabled === next) return;
  h.enabled = next;
  for (const cb of [...h.listeners]) {
    try {
      cb(next);
    } catch {
      /* ignore */
    }
  }
};

export const parseComputerUseEnabled = (raw: Record<string, unknown> | null | undefined): boolean =>
  raw?.[COMPUTER_USE_SETTING_KEY] === true;

/** 同步读缓存；未加载前恒为 false（fail-closed） */
export const getComputerUseEnabledSync = (): boolean => holder().enabled === true;

/** 异步刷新缓存；任何读取错误或缺失都保持/回落 false */
export const refreshComputerUseSettings = async (): Promise<boolean> => {
  const h = holder();
  try {
    const result = await readSettingsFile();
    if (result.status === "ok") {
      h.loaded = true;
      apply(parseComputerUseEnabled(result.settings));
    } else if (result.status === "missing") {
      h.loaded = true;
      apply(false);
    } else if (!h.loaded) {
      apply(false);
    }
  } catch {
    if (!h.loaded) apply(false);
  }
  return getComputerUseEnabledSync();
};

export const onComputerUseSettingChange = (cb: (enabled: boolean) => void): (() => void) => {
  const h = holder();
  h.listeners.add(cb);
  return () => {
    h.listeners.delete(cb);
  };
};

export const watchComputerUseSettings = (): void => {
  const g = globalThis as unknown as Record<string, boolean | undefined>;
  if (g[WATCH_KEY]) return;
  g[WATCH_KEY] = true;
  onSettingsWritten((settings) => {
    holder().loaded = true;
    apply(parseComputerUseEnabled(settings));
  });
};

export const __resetComputerSettingsForTest = (enabled = false): void => {
  const h = holder();
  h.enabled = enabled === true;
  h.loaded = true;
  h.listeners.clear();
};
