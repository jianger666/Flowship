import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { injectMock } = vi.hoisted(() => ({
  injectMock: vi.fn(),
}));

const VALID_TASK_ID = "t_r37_valid";

vi.mock("@/lib/server/task-fs", () => ({
  getTask: async (id: string) =>
    id === VALID_TASK_ID ? { id, mode: "task" } : null,
  getTaskMeta: async (id: string) =>
    id === VALID_TASK_ID ? { id, mode: "task", runStatus: "idle" } : null,
}));

vi.mock("@/lib/server/keep-alive", () => ({
  keepAliveSettingNow: () => null,
  keepAliveEnabledNow: () => false,
}));

vi.mock("@/lib/server/task-question-inject", () => ({
  handleTaskQuestionInject: injectMock,
}));

vi.mock("@/lib/server/task-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/task-stream")>();
  return {
    ...actual,
    publishTaskStreamEvent: vi.fn(),
    writeEventAndPublish: vi.fn(async () => null),
  };
});

const talkQueue = await import("@/lib/server/task-talk-queue");
const sessionWait = await import("@/lib/server/session-wait");
const loopWait = await import("@/lib/server/loop-wait");
const { GET: loopWaitGet } = await import("@/app/api/tasks/[id]/loop-wait/route");
const dataTransfer = await import("@/lib/server/data-transfer");

const buildZipBuffer = async (
  entries: Array<{ name: string; content: string | Buffer }>,
): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  const archive = new ZipArchive({ zlib: { level: 9 } });
  const done = new Promise<void>((resolve, reject) => {
    archive.on("data", (chunk: Buffer) => chunks.push(chunk));
    archive.on("end", resolve);
    archive.on("error", reject);
  });
  for (const e of entries) {
    archive.append(e.content, { name: e.name });
  }
  await archive.finalize();
  await done;
  return Buffer.concat(chunks);
};

const writeZipFile = async (
  filePath: string,
  entries: Array<{ name: string; content: string | Buffer }>,
): Promise<void> => {
  const buf = await buildZipBuffer(entries);
  await fs.writeFile(filePath, buf);
};

const drainStream = async (body: ReadableStream<Uint8Array> | null): Promise<string> => {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  return out;
};

describe("Batch 38 fixes (第 37 轮)", () => {
  let tmpRoot = "";
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    talkQueue.__resetTaskTalkQueueForTest();
    loopWait.__resetLoopWaitForTest();
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-r37-"));
    process.env.FLOWSHIP_DATA_DIR = path.join(tmpRoot, "data");
    await fs.mkdir(process.env.FLOWSHIP_DATA_DIR, { recursive: true });
    const g = globalThis as typeof globalThis & {
      __flowshipDataTransferJob?: {
        extracting: boolean;
        uploading: boolean;
        cancelling: boolean;
        extractedBytes: number;
      };
    };
    g.__flowshipDataTransferJob = {
      extracting: false,
      uploading: false,
      cancelling: false,
      extractedBytes: 0,
    };
  });

  afterEach(async () => {
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("[P1-1] pumpTalkQueueForKeepAlive holds drainInFlight lock during replay and releases after putBackToHead", async () => {
    const taskId = "t_r37_keepalive_lock";
    const ac = new AbortController();
    const waitPromise = sessionWait.runWait({
      key: taskId,
      plannedMs: 10_000,
      untilMessage: true,
      keepAliveCapMs: 10_000,
      signal: ac.signal,
    });

    const first = talkQueue.enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "第一条" },
      options: {},
    });
    const second = talkQueue.enqueueTalkMessage(taskId, {
      source: "app",
      rawBody: { text: "第二条" },
      options: {},
    });
    expect(first.ok && second.ok).toBe(true);
    if (!second.ok) return;

    let releaseInject!: () => void;
    const injectStarted = new Promise<void>((resolve) => {
      injectMock.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseInject = r;
        });
        return new Response(JSON.stringify({ ok: false, error: "busy" }), { status: 409 });
      });
    });

    const pump1 = talkQueue.pumpTalkQueueForKeepAlive(taskId);
    await injectStarted;

    // 重放期间：必须占住 drainInFlight 锁，阻止插队与并发重放 / sendNow
    expect(talkQueue.hasTalkQueueAhead(taskId, "app")).toBe(true);
    expect(talkQueue.beginTalkQueueSendNow(taskId, second.itemId)).toEqual({
      ok: false,
      reason: "drain_busy",
    });
    expect(await talkQueue.pumpTalkQueueForKeepAlive(taskId)).toBe("empty");
    expect(injectMock).toHaveBeenCalledTimes(1);

    // 重放失败后放回队首并释放锁
    releaseInject();
    expect(await pump1).toBe("empty");
    expect(talkQueue.listTalkQueue(taskId).map((i) => i.preview)).toEqual(["第一条", "第二条"]);

    // 锁已释放，beginTalkQueueSendNow 可正常获取
    const sendNow = talkQueue.beginTalkQueueSendNow(taskId, second.itemId);
    expect(sendNow.ok).toBe(true);
    if (sendNow.ok) {
      talkQueue.endTalkQueueSendNow(taskId, { putBack: sendNow.item, rest: sendNow.rest });
    }

    ac.abort();
    await waitPromise;
  });

  it("[P1-2] beginImportExtract rejects concurrent calls synchronously and cancelImport blocks concurrent ops", async () => {
    const manifest = JSON.stringify({
      kind: "flowship-data",
      version: 1,
      exportedAt: new Date().toISOString(),
      scopes: ["tasks"],
    });
    const zipBuf = await buildZipBuffer([
      { name: dataTransfer.DATA_PACKAGE_MANIFEST, content: manifest },
      { name: "tasks/t1/meta.json", content: JSON.stringify({ id: "t1" }) },
    ]);

    // 先验证空闲态调用 beginImportExtract 抛错后会正确回滚 extracting=false
    await expect(dataTransfer.beginImportExtract()).rejects.toThrow("还没有可导入的数据包");

    const summary = await dataTransfer.saveImportUpload(Readable.from(zipBuf));
    expect(summary.fileCount).toBe(1);

    // 并发双击 beginImportExtract：仅 1 个成功，另一个同步被拒
    const results = await Promise.allSettled([
      dataTransfer.beginImportExtract(),
      dataTransfer.beginImportExtract(),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain("正在解压");

    // 等待后台解压落盘到 ready
    for (let i = 0; i < 100; i++) {
      const st = await dataTransfer.getImportStatus();
      if (st.phase === "ready" || st.phase === "error") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await dataTransfer.getImportStatus()).phase).toBe("ready");

    // 并发 cancelImport + beginImportExtract + saveImportUpload：后两者被 cancelling 互斥挡住
    const pCancel = dataTransfer.cancelImport();
    await expect(dataTransfer.beginImportExtract()).rejects.toThrow("正在取消导入");
    await expect(dataTransfer.saveImportUpload(Readable.from(zipBuf))).rejects.toThrow(
      "正在取消上一次导入",
    );
    await pCancel;
    expect((await dataTransfer.getImportStatus()).phase).toBe("idle");
  });

  it("[P2-1] exportDataPackage fails promptly and cleans up tmp file on archive read error", async () => {
    // 准备一个不可读文件触发 archive 读盘 EACCES 错误（macOS / Linux 非 root 下稳定触发）
    const tasksDir = path.join(process.env.FLOWSHIP_DATA_DIR!, "tasks", "t_unreadable");
    await fs.mkdir(tasksDir, { recursive: true });
    const badFile = path.join(tasksDir, "secret.txt");
    await fs.writeFile(badFile, "cannot read me");
    await fs.chmod(badFile, 0o000);

    // 把 HOME 指到临时目录，避免污染真实 ~/Downloads
    const fakeHome = path.join(tmpRoot, "home");
    const fakeDownloads = path.join(fakeHome, "Downloads");
    await fs.mkdir(fakeDownloads, { recursive: true });
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    try {
      await expect(dataTransfer.exportDataPackage(["tasks"])).rejects.toThrow();
      const leftovers = await fs.readdir(fakeDownloads);
      expect(leftovers.filter((n) => n.includes(".tmp-"))).toHaveLength(0);
    } finally {
      homedirSpy.mockRestore();
      await fs.chmod(badFile, 0o600).catch(() => {});
    }
  });

  it("[P2-2] validateImportPackage caps manifest size at 1 MiB and ignores file named identically to scope dir", async () => {
    // 1. 超过 1 MiB 的 flowship-data.json 应被流式拦截拒绝
    const oversizedManifest = `{"kind":"flowship-data","version":1,"scopes":[],"pad":"${"a".repeat(
      1024 * 1024 + 128,
    )}"}`;
    const bombZip = path.join(tmpRoot, "bomb.zip");
    await writeZipFile(bombZip, [
      { name: dataTransfer.DATA_PACKAGE_MANIFEST, content: oversizedManifest },
    ]);
    await expect(dataTransfer.validateImportPackage(bombZip)).rejects.toThrow("清单文件过大");

    // 2. 与目录范围同名的普通文件 "tasks" 不应被放行（计入 ignoredCount）
    const conflictZip = path.join(tmpRoot, "dir-conflict.zip");
    await writeZipFile(conflictZip, [
      {
        name: dataTransfer.DATA_PACKAGE_MANIFEST,
        content: JSON.stringify({
          kind: "flowship-data",
          version: 1,
          exportedAt: new Date().toISOString(),
          scopes: ["tasks"],
        }),
      },
      { name: "tasks", content: "i am a plain file masquerading as dir" },
      { name: "tasks/t1/meta.json", content: JSON.stringify({ id: "t1" }) },
    ]);
    const summary = await dataTransfer.validateImportPackage(conflictZip);
    expect(summary.fileCount).toBe(2);
    expect(summary.ignoredCount).toBe(1);
  });

  it("[P3-1] loop-wait returns 404 for invalid id and removes abort listener on normal close", async () => {
    const base = ["http:", "", "localhost"].join("/");
    // 1. 非法 id 应返回 404 JSON 而非 500
    const badReq = new Request(`${base}/api/tasks/bad/loop-wait?token=abc`);
    const badRes = await loopWaitGet(badReq, { params: Promise.resolve({ id: "../etc" }) });
    expect(badRes.status).toBe(404);
    const badBody = (await badRes.json()) as { error?: string };
    expect(badBody.error).toBe("任务不存在");

    // 2. 正常结束流时 close() 应解绑 req.signal 的 abort 监听
    const { token } = loopWait.openLoopWait(VALID_TASK_ID);
    const ac = new AbortController();
    const req = new Request(
      `${base}/api/tasks/${VALID_TASK_ID}/loop-wait?token=${encodeURIComponent(token)}`,
      { signal: ac.signal },
    );
    const removeSpy = vi.spyOn(req.signal, "removeEventListener");
    const res = await loopWaitGet(req, { params: Promise.resolve({ id: VALID_TASK_ID }) });
    expect(res.status).toBe(200);

    // 通过 skip 正常结束等待，走 close() 分支
    sessionWait.interruptWaits(VALID_TASK_ID, "skip");
    const text = await drainStream(res.body);
    expect(text).toContain("[LOOP_END]");
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
