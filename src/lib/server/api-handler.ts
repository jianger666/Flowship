/**
 * 统一 API 路由顶层异常兜底（withApiErrorHandler）
 *
 * 防止未捕获的同步/异步异常穿透成 Next.js HTML 500 导致前端 res.json() 二次崩溃。
 * 只向客户端返回结构化 `{ error: string }`，绝不暴露 err.stack。
 */

import { NextResponse } from "next/server";

type HttpStatusError = {
  httpStatus?: number;
  status?: number;
  code?: string;
  message?: string;
};

const extractHttpStatus = (err: unknown): number | null => {
  if (!err || typeof err !== "object") return null;
  const e = err as HttpStatusError;
  const candidate =
    typeof e.httpStatus === "number"
      ? e.httpStatus
      : typeof e.status === "number"
        ? e.status
        : null;
  if (
    candidate !== null &&
    Number.isInteger(candidate) &&
    candidate >= 400 &&
    candidate < 600
  ) {
    return candidate;
  }
  return null;
};

export const withApiErrorHandler = <TArgs extends unknown[]>(
  handler: (...args: TArgs) => Promise<Response> | Response,
  routeLabel?: string,
): ((...args: TArgs) => Promise<Response>) => {
  return async (...args: TArgs): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (err) {
      const status = extractHttpStatus(err) ?? 500;
      const message =
        err instanceof Error ? err.message : typeof err === "string" ? err : "";
      const tag = routeLabel ? `[api:${routeLabel}]` : "[api]";
      console.error(`${tag} unhandled error (${status}):`, message || err);

      if (status >= 400 && status < 500) {
        const code =
          err &&
          typeof err === "object" &&
          typeof (err as HttpStatusError).code === "string" &&
          (err as HttpStatusError).code!.length > 0
            ? (err as HttpStatusError).code
            : undefined;
        return NextResponse.json(
          {
            error: message || "request_failed",
            ...(code ? { code } : {}),
          },
          { status },
        );
      }

      return NextResponse.json({ error: "internal_error" }, { status });
    }
  };
};
