import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as localFileBytesGet } from "@/app/api/system/local-file-bytes/route";
import { POST as writeLocalFilePost } from "@/app/api/system/write-local-file/route";
import { readTail } from "@/lib/server/local-file-read";
import { MAX_EDIT_BYTES } from "@/lib/server/local-file-write";
import { serveLocalMedia } from "@/lib/server/local-media";
import { streamResponseToFile } from "../electron-app/dmg-download.mjs";

const BASE = ["http:", "", "localhost"].join("/");

const drainWebStream = async (body: ReadableStream<Uint8Array> | null): Promise<Uint8Array> => {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  return Buffer.concat(chunks, total);
};

describe("Batch 40 fixes (第 39 轮)", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r39-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("[P2-1] streamResponseToFile destroys ws & removes abort listener on locked stream, and ignores Infinity idleTimeoutMs", async () => {
    // 1. 已被锁定的 Web ReadableStream 同步抛错时，必须销毁 ws 并解绑 signal 监听
    const locked = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
      },
    });
    const reader = locked.getReader(); // 锁定它，使 Readable.fromWeb 同步抛错

    let destroyed = false;
    const fakeWs = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
      destroy(err, cb) {
        destroyed = true;
        cb(err);
      },
    });

    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, "removeEventListener");

    await expect(
      streamResponseToFile({
        body: locked,
        dest: path.join(tmpDir, "locked.dmg"),
        createWriteStream: () => fakeWs,
        signal: ac.signal,
        idleTimeoutMs: 5_000,
      }),
    ).rejects.toThrow();

    expect(destroyed).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    reader.releaseLock();
    await locked.cancel().catch(() => {});

    // 2. idleTimeoutMs = Infinity 不应溢出为 1ms 超时
    const receivedChunks: Buffer[] = [];
    const okWs = new Writable({
      write(chunk, _enc, cb) {
        receivedChunks.push(Buffer.from(chunk));
        cb();
      },
    });
    const slowBody = (async function* () {
      await new Promise((r) => setTimeout(r, 30));
      yield new Uint8Array([65, 66, 67]);
    })();

    const bytes = await streamResponseToFile({
      body: slowBody,
      dest: path.join(tmpDir, "ok.dmg"),
      createWriteStream: () => okWs,
      idleTimeoutMs: Infinity,
    });
    expect(bytes).toBe(3);
    expect(Buffer.concat(receivedChunks).toString("utf8")).toBe("ABC");
  });

  it("[P2-2] readTail returns only bytesRead without NUL padding when file was truncated", async () => {
    const logPath = path.join(tmpDir, "rotated.log");
    await fs.writeFile(logPath, "short-line\n", "utf8");

    // 模拟 stat 时 size 很大（例如 1000），但读取时文件已被轮转截断为 11 字节
    const tail = await readTail(logPath, 1000, 64);
    expect(tail.length).toBe(0);
    expect(tail.includes(0)).toBe(false);

    // 部分短读（offset=0 但请求长度大于实际文件长度）：不应填充 \x00
    const partial = await readTail(logPath, 11, 64);
    expect(partial.toString("utf8")).toBe("short-line\n");
    expect(partial.includes(0)).toBe(false);
  });

  it("[P2-3] write-local-file caps chunked body at MAX_BODY_BYTES (413) and rejects expectedMtimeMs=null with 400", async () => {
    // 1. 无 Content-Length 的流式大请求体必须返回 413
    const maxBodyBytes = MAX_EDIT_BYTES * 8;
    const chunkSize = 256 * 1024;
    const totalChunks = Math.ceil((maxBodyBytes + 1024) / chunkSize);
    let sent = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalChunks) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(new Uint8Array(chunkSize).fill(97));
      },
    });

    const chunkedReq = new Request(`${BASE}/api/system/write-local-file`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit);

    const tooLargeRes = await writeLocalFilePost(chunkedReq);
    expect(tooLargeRes.status).toBe(413);
    const tooLargeBody = (await tooLargeRes.json()) as { code?: string };
    expect(tooLargeBody.code).toBe("too_large");

    // 2. expectedMtimeMs 为 null / "" / false 时应返回 400 invalid，而非转成 0 走 409 conflict
    const targetFile = path.join(tmpDir, "note.txt");
    await fs.writeFile(targetFile, "hello", "utf8");

    for (const badMtime of [null, "", false]) {
      const req = new Request(`${BASE}/api/system/write-local-file`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: targetFile,
          content: "updated",
          eol: "lf",
          bom: false,
          expectedMtimeMs: badMtime,
        }),
      });
      const res = await writeLocalFilePost(req);
      expect(res.status).toBe(400);
      const data = (await res.json()) as { code?: string };
      expect(data.code).toBe("invalid");
    }
  });

  it("[P2-4] local-file-bytes sets X-Content-Type-Options: nosniff header", async () => {
    const pdfPath = path.join(tmpDir, "sample.pdf");
    await fs.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n", "utf8");

    const req = new Request(
      `${BASE}/api/system/local-file-bytes?path=${encodeURIComponent(pdfPath)}`,
    );
    const res = await localFileBytesGet(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("[P3-1] local-media removes AbortSignal listener when ReadStream closes normally", async () => {
    const mp4Path = path.join(tmpDir, "clip.mp4");
    await fs.writeFile(mp4Path, Buffer.alloc(1024, 0x42));

    const ac = new AbortController();
    const req = new Request(
      `${BASE}/api/local-media?path=${encodeURIComponent(mp4Path)}`,
      {
        headers: { Range: "bytes=0-127" },
        signal: ac.signal,
      },
    );
    const removeSpy = vi.spyOn(req.signal, "removeEventListener");

    const res = await serveLocalMedia(req);
    expect(res.status).toBe(206);
    const bytes = await drainWebStream(res.body);
    expect(bytes.byteLength).toBe(128);

    // 等待底层 ReadStream 触发 close 事件后检查 removeEventListener
    await new Promise((r) => setTimeout(r, 20));
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
