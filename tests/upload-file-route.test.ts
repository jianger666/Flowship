import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POST } from "@/app/api/tasks/[id]/upload-file/route";
import { createTask, setTaskPinArchive } from "@/lib/server/task-fs";

let tmpDir = "";
let prevDataDir: string | undefined;

const makeUploadRequest = (file: File): Request => {
  const form = new FormData();
  form.append("file", file, file.name);
  return new Request("http://localhost/api/tasks/test/upload-file", {
    method: "POST",
    body: form,
  });
};

describe("POST /api/tasks/[id]/upload-file", () => {
  beforeEach(async () => {
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-upload-file-"));
    process.env.FLOWSHIP_DATA_DIR = tmpDir;
  });

  afterEach(async () => {
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("非法 taskId 返回 404 而不是未捕获 500", async () => {
    const req = makeUploadRequest(new File(["hello"], "note.txt", { type: "text/plain" }));
    const res = await POST(req, { params: Promise.resolve({ id: "../evil" }) });
    expect(res.status).toBe(404);
  });

  it("已归档会话返回 409 只读拦截", async () => {
    const task = await createTask({ title: "archived-upload-test", mode: "chat", repoPaths: [] });
    await setTaskPinArchive(task.id, { archived: true });
    const req = makeUploadRequest(new File(["hello"], "note.txt", { type: "text/plain" }));
    const res = await POST(req, { params: Promise.resolve({ id: task.id }) });
    expect(res.status).toBe(409);
  });

  it("超过 20MB 文件返回 413", async () => {
    const task = await createTask({ title: "oversize-upload-test", mode: "chat", repoPaths: [] });
    const huge = new Uint8Array(20 * 1024 * 1024 + 1);
    const req = makeUploadRequest(new File([huge], "big.bin", { type: "application/octet-stream" }));
    const res = await POST(req, { params: Promise.resolve({ id: task.id }) });
    expect(res.status).toBe(413);
  });

  it("正常落盘且同名文件并发上传不会互相覆盖", async () => {
    const task = await createTask({ title: "normal-upload-test", mode: "chat", repoPaths: [] });
    const [r1, r2] = await Promise.all([
      POST(makeUploadRequest(new File(["first"], "same.txt", { type: "text/plain" })), {
        params: Promise.resolve({ id: task.id }),
      }),
      POST(makeUploadRequest(new File(["second"], "same.txt", { type: "text/plain" })), {
        params: Promise.resolve({ id: task.id }),
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const d1 = (await r1.json()) as { absPath: string; filename: string };
    const d2 = (await r2.json()) as { absPath: string; filename: string };
    expect(d1.absPath).not.toBe(d2.absPath);
    const [c1, c2] = await Promise.all([
      fs.readFile(d1.absPath, "utf-8"),
      fs.readFile(d2.absPath, "utf-8"),
    ]);
    expect([c1, c2].sort()).toEqual(["first", "second"]);
  });
});
