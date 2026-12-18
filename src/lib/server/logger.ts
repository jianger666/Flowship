/**
 * 服务端轻量结构化日志器（支持 LOG_LEVEL 环境变量分级过滤）。
 *
 * 设计约束：
 * - 底层仍委托给 console.debug / console.log / console.warn / console.error，
 *   保留现有日志收集与单测对 console.* spy 的兼容性。
 * - 支持 `LOG_LEVEL=debug|info|warn|error|silent`（大小写不敏感，默认 info）。
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export const parseLogLevel = (raw?: string | null): LogLevel => {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "silent"
  ) {
    return normalized;
  }
  return "info";
};

export const getCurrentLogLevel = (): LogLevel => parseLogLevel(process.env.LOG_LEVEL);

export const shouldLog = (level: Exclude<LogLevel, "silent">, threshold = getCurrentLogLevel()): boolean =>
  LEVEL_RANK[level] >= LEVEL_RANK[threshold];

export type LogFields = Record<string, unknown>;

const formatFields = (fields?: LogFields): string => {
  if (!fields) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      parts.push(`${k}=${v}`);
    } else {
      try {
        parts.push(`${k}=${JSON.stringify(v)}`);
      } catch {
        parts.push(`${k}=[unserializable]`);
      }
    }
  }
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
};

export interface StructuredLogger {
  debug: (message: string, fields?: LogFields) => void;
  info: (message: string, fields?: LogFields) => void;
  warn: (message: string, fields?: LogFields) => void;
  error: (message: string, fields?: LogFields) => void;
}

export const createLogger = (namespace: string): StructuredLogger => {
  const prefix = `[${namespace}]`;
  const emit = (
    level: Exclude<LogLevel, "silent">,
    sink: (...args: unknown[]) => void,
    message: string,
    fields?: LogFields,
  ) => {
    if (!shouldLog(level)) return;
    sink(`${prefix} ${message}${formatFields(fields)}`);
  };

  return {
    debug: (message, fields) => emit("debug", console.debug, message, fields),
    info: (message, fields) => emit("info", console.log, message, fields),
    warn: (message, fields) => emit("warn", console.warn, message, fields),
    error: (message, fields) => emit("error", console.error, message, fields),
  };
};
