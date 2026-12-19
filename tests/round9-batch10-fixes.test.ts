import { describe, expect, it } from "vitest";
import { createWriteStream as fsCreateWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { streamResponseToFile } from "../electron-app/dmg-download.mjs";
import { sliceMainFn } from "./helpers/main-slice";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("Round 9 / Batch 10 fixes", () => {
  it("P2-1: 流式读取中途卡死（无 FIN）时 idleTimeoutMs 触发 abort、销毁目的流并联动外层 AbortController，重试可成功", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r9b10-"));
    try {
      const dest1 = path.join(tmpDir, "stalled.dmg");
      const controller = new AbortController();
      let ws: Writable | undefined;
      let idleCbFired = false;
      let sourceCancelled = false;

      // 模拟服务端吐完第一块后永久挂起、不发 FIN
      const stalledBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(64).fill(1));
        },
        cancel() {
          sourceCancelled = true;
        },
      });

      await expect(
        streamResponseToFile({
          body: stalledBody,
          dest: dest1,
          createWriteStream: (d: string) => (ws = fsCreateWriteStream(d)),
          signal: controller.signal,
          idleTimeoutMs: 100,
          onIdleTimeout: (err: Error) => {
            idleCbFired = true;
            controller.abort(err);
          },
        }),
      ).rejects.toThrow(/空闲超时/);

      expect(idleCbFired).toBe(true);
      expect(controller.signal.aborted).toBe(true);
      expect(sourceCancelled).toBe(true);
      expect(ws?.destroyed).toBe(true);

      // 清理半成品后重试可正常完成
      await fs.rm(dest1, { force: true });
      const dest2 = path.join(tmpDir, "retry.dmg");
      const okBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(128).fill(7));
          ctrl.close();
        },
      });
      const got = await streamResponseToFile({
        body: okBody,
        dest: dest2,
        createWriteStream: fsCreateWriteStream,
        idleTimeoutMs: 500,
      });
      expect(got).toBe(128);
      const written = await fs.readFile(dest2);
      expect(written.byteLength).toBe(128);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("P2-1: 慢速但持续有数据的下载每次收到 chunk 都会重置空闲定时器，不会被误杀", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r9b10-slow-"));
    try {
      const dest = path.join(tmpDir, "slow.dmg");
      // 总耗时 ~180ms > idleTimeoutMs(100ms)，但相邻 chunk 间隔 45ms < 100ms
      const slowBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          let count = 0;
          const timer = setInterval(() => {
            count += 1;
            ctrl.enqueue(new Uint8Array(10).fill(count));
            if (count >= 4) {
              clearInterval(timer);
              ctrl.close();
            }
          }, 45);
        },
      });
      const got = await streamResponseToFile({
        body: slowBody,
        dest,
        createWriteStream: fsCreateWriteStream,
        idleTimeoutMs: 100,
      });
      expect(got).toBe(40);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("P2-1: 响应头永久挂起时 AbortController 超时可中断 fetch，外部已 abort 信号不会创建目的流", async () => {
    const controller = new AbortController();
    const hangingFetch = (_url: string, init?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      });

    const timer = setTimeout(() => controller.abort(new Error("dmg 下载响应头超时")), 60);
    try {
      await expect(hangingFetch("https://example.invalid/app.dmg", { signal: controller.signal })).rejects.toThrow(
        /响应头超时/,
      );
    } finally {
      clearTimeout(timer);
    }
    expect(controller.signal.aborted).toBe(true);

    let created = false;
    let cancelled = false;
    const fakeBody = {
      getReader() {
        return {};
      },
      async cancel() {
        cancelled = true;
      },
    };
    await expect(
      streamResponseToFile({
        body: fakeBody as never,
        dest: "/nonexistent/never-created.dmg",
        createWriteStream: () => {
          created = true;
          throw new Error("should not be called");
        },
        signal: controller.signal,
      }),
    ).rejects.toThrow(/响应头超时/);
    expect(created).toBe(false);
    expect(cancelled).toBe(true);
  });

  it("P2-1 & P3-1: main.js 的 dmg 下载与 /api/feishu-bridge/status 均带超时信号", async () => {
    const fn = sliceMainFn("downloadAndStageMacUpdateInner");
    expect(fn).toContain("await fetch(dmgUrl, { signal: dmgController.signal })");
    expect(fn).toContain("idleTimeoutMs:");
    expect(fn).toContain("onIdleTimeout:");

    const mainSrc = await fs.readFile(path.join(ROOT, "electron-app/main.js"), "utf8");
    expect(mainSrc).toMatch(
      /fetch\(`\$\{BASE_URL\}\/api\/feishu-bridge\/status`,\s*\{\s*signal:\s*AbortSignal\.timeout\(5_000\),?\s*\}\)/,
    );
  });

  it("P3-2: task-prompts.ts 不再包含重复的内置 CLI 安装位置注释", async () => {
    const src = await fs.readFile(path.join(ROOT, "src/lib/server/task-prompts.ts"), "utf8");
    const matches = src.match(/内置 CLI 安装位置写进 prompt：/g) ?? [];
    // 重构后 GitLab 指令已收口至 context-blocks.ts（单源），task-prompts.ts 不再重复保留该段注释
    expect(matches.length).toBeLessThanOrEqual(1);
    const blocks = await fs.readFile(path.join(ROOT, "src/lib/server/prompts/context-blocks.ts"), "utf8");
    expect(blocks.match(/内置 meegle\/lark-cli 在/g)?.length ?? 0).toBe(1);
  });

  it("P2-2: _shared.md + _super.md 总字节数收敛至 <= 18 KB", async () => {
    const shared = await fs.readFile(path.join(ROOT, "prompts/_shared.md"));
    const superMd = await fs.readFile(path.join(ROOT, "prompts/_super.md"));
    expect(shared.byteLength + superMd.byteLength).toBeLessThanOrEqual(18 * 1024);
  });
});
