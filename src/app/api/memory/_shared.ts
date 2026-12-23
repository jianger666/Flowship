import { NextResponse } from "next/server";

export const MEMORY_NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
} as const;

export function memoryJson(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, {
    status,
    headers: MEMORY_NO_STORE_HEADERS,
  });
}

export function memoryError(message: string, status = 400, code?: string): NextResponse {
  return NextResponse.json(
    { ok: false, error: message, ...(code ? { code } : {}) },
    { status, headers: MEMORY_NO_STORE_HEADERS },
  );
}
