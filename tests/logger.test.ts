import { afterEach, describe, expect, it, vi } from "vitest";

import { createLogger, parseLogLevel, shouldLog } from "@/lib/server/logger";

describe("logger", () => {
  const originalLevel = process.env.LOG_LEVEL;

  afterEach(() => {
    if (originalLevel === undefined) {
      delete process.env.LOG_LEVEL;
    } else {
      process.env.LOG_LEVEL = originalLevel;
    }
  });

  it("parseLogLevel 规范化大小写并对非法值回退为 info", () => {
    expect(parseLogLevel("DEBUG")).toBe("debug");
    expect(parseLogLevel(" warn ")).toBe("warn");
    expect(parseLogLevel("ERROR")).toBe("error");
    expect(parseLogLevel("silent")).toBe("silent");
    expect(parseLogLevel("unknown")).toBe("info");
    expect(parseLogLevel(undefined)).toBe("info");
  });

  it("shouldLog 按等级阈值正确过滤", () => {
    expect(shouldLog("debug", "info")).toBe(false);
    expect(shouldLog("info", "info")).toBe(true);
    expect(shouldLog("warn", "error")).toBe(false);
    expect(shouldLog("error", "error")).toBe(true);
    expect(shouldLog("error", "silent")).toBe(false);
  });

  it("createLogger 附带命名空间和结构化字段，并受 LOG_LEVEL 控制", () => {
    process.env.LOG_LEVEL = "warn";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const logger = createLogger("task-runner");
      logger.info("ignored info", { taskId: "t_1" });
      logger.warn("retry scheduled", { taskId: "t_1", attempt: 2 });
      logger.error("fatal error", { reason: "boom" });

      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        "[task-runner] retry scheduled taskId=t_1 attempt=2",
      );
      expect(errSpy).toHaveBeenCalledWith("[task-runner] fatal error reason=boom");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
