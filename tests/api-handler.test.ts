import { describe, expect, it, vi } from "vitest";

import { withApiErrorHandler } from "@/lib/server/api-handler";

describe("withApiErrorHandler", () => {
  it("正常请求透传 handler 返回的 Response", async (_req: Request) => {
    const handler = withApiErrorHandler(
      async (_req: Request) => Response.json({ ok: true, value: 42 }, { status: 201 }),
      "test-route",
    );
    const res = await handler(new Request("http://localhost/api/test"));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, value: 42 });
  });

  it("未捕获 Error 时返回 500 internal_error 且不泄露 stack", async (_req: Request) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handler = withApiErrorHandler(async (_req: Request) => {
        throw new Error("disk read failed");
      }, "boom-route");
      const res = await handler(new Request("http://localhost/api/boom"));
      expect(res.status).toBe(500);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({ error: "internal_error" });
      expect(body).not.toHaveProperty("stack");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("携带 4xx httpStatus 的错误透传状态码与消息", async (_req: Request) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handler = withApiErrorHandler(async (_req: Request) => {
        const err = Object.assign(new Error("invalid_param"), { httpStatus: 400 });
        throw err;
      }, "bad-request");
      const res = await handler(new Request("http://localhost/api/bad"));
      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({ error: "invalid_param" });
    } finally {
      spy.mockRestore();
    }
  });
});
