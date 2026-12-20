/**
 * 真实 hook 行为级回归测试（#6）：
 * 回车等待附件读取期间再次粘贴图片或超长文本时，新附件必须与当前提交批次隔离：
 * - 无论新附件先完成还是后完成，都不会被误发进当前消息
 * - 当前消息 reset({ batch }) 不会把新附件清掉（内存态与持久化快照均保留）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), message: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/components/slash-skills", () => ({
  useSlashSkills: () => ({
    open: false,
    query: "",
    items: [],
    activeIndex: 0,
    references: [],
    reset: vi.fn(),
    onChange: vi.fn(),
    onKeyDown: vi.fn(),
    select: vi.fn(),
  }),
}));

vi.mock("@/lib/native-picker", () => ({
  pickNativePaths: vi.fn(async () => []),
}));

vi.mock("@/hooks/use-settings", () => ({
  useSubmitShortcut: () => "mod-enter" as const,
}));

vi.mock("@/hooks/use-shell-platform", () => ({
  useShellPlatform: () => "mac" as const,
}));

import { useConversationComposer } from "@/hooks/use-conversation-composer";
import { useRichInput } from "@/hooks/use-rich-input";
import { pickNativePaths } from "@/lib/native-picker";
import { runOptimisticSubmit } from "@/lib/optimistic-submit";
import {
  PICK_UNTRUSTED_END_NOTICE,
  PICK_UNTRUSTED_NOTICE,
} from "@/lib/pick-blocks";
import { restoreDraftMerged } from "@/lib/talk-draft-merge";
import type { Task } from "@/lib/types";
import {
  clearAttachmentSnapshot,
  loadAttachmentSnapshot,
  loadDraft,
  loadDraftPicks,
  saveDraft,
  saveDraftPicks,
} from "@/lib/view-memory";

import { createHookHarness } from "./helpers/react-hook-stub";

type PendingReader = {
  file: File;
  resolve: (dataUrl: string) => void;
  reject: (err: Error) => void;
};

const settle = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 0));
};

const makePasteEvent = (file: File) => ({
  clipboardData: {
    items: [
      {
        kind: "file",
        type: file.type,
        getAsFile: () => file,
      },
    ],
  } as unknown as DataTransfer,
  preventDefault: vi.fn(),
});

describe("#6 真实 useRichInput / useImageAttach / usePathAttach 附件批次隔离", () => {
  const realFileReader = globalThis.FileReader;
  const realFetch = globalThis.fetch;
  let pendingReaders: PendingReader[] = [];

  beforeEach(() => {
    pendingReaders = [];
    clearAttachmentSnapshot("reply", "task-batch-1");
    clearAttachmentSnapshot("reply", "task-batch-2");
    clearAttachmentSnapshot("reply", "task-batch-3");
    clearAttachmentSnapshot("reply", "task-batch-4");

    class ControlledFileReader {
      result: string | null = null;
      error: Error | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;

      readAsDataURL(file: File) {
        pendingReaders.push({
          file,
          resolve: (dataUrl: string) => {
            this.result = dataUrl;
            this.onload?.();
          },
          reject: (err: Error) => {
            this.error = err;
            this.onerror?.();
          },
        });
      }
    }
    (globalThis as unknown as { FileReader: unknown }).FileReader = ControlledFileReader;
  });

  afterEach(() => {
    (globalThis as unknown as { FileReader: unknown }).FileReader = realFileReader;
    globalThis.fetch = realFetch;
  });

  it("场景 1：回车后新粘贴的图片 B 先于旧图片 A 读完，A 发出时不含 B，且 reset({ batch }) 后 B 仍保留在草稿与快照中", async () => {
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-1",
          draft: { scope: "reply", id: "task-batch-1" },
          enablePaths: true,
        }),
      );

    let rich = render();
    const fileA = new File(["img-a"], "a.png", { type: "image/png" });
    const fileB = new File(["img-b"], "b.png", { type: "image/png" });

    // 1) 回车前粘贴图片 A（仍在读取中）
    rich.attach.onPaste(makePasteEvent(fileA));
    expect(pendingReaders).toHaveLength(1);
    expect(rich.hasPendingAttachments()).toBe(true);

    // 2) 用户按回车：同步冻结提交批次，并开始等待当前批次就绪
    const batch = rich.beginSubmitBatch();
    const waitPromise = rich.waitForPendingAttachments(batch);

    // 3) 等待期间用户又粘贴了图片 B，且 B 先于 A 读完
    rich.attach.onPaste(makePasteEvent(fileB));
    expect(pendingReaders).toHaveLength(2);
    pendingReaders[1].resolve("data:image/png;base64,QkJC");
    await settle();

    // 4) 图片 A 随后读完
    pendingReaders[0].resolve("data:image/png;base64,QUFB");
    const ready = await waitPromise;
    expect(ready).toBe(true);

    // 5) 取当前批次 payload：只能包含图片 A，不得混入图片 B
    rich = render();
    const snap = rich.payload({ value: "发第一条", batch });
    expect(snap.images?.map((i) => i.filename)).toEqual(["a.png"]);
    expect(snap.images?.map((i) => i.data)).toEqual(["QUFB"]);

    // 6) 提交成功后按批次 reset：只清 A，B 留在 UI 与持久化快照中
    rich.reset({ batch });
    rich = render();
    expect(rich.attach.images.map((i) => i.file.name)).toEqual(["b.png"]);
    expect(loadAttachmentSnapshot("reply", "task-batch-1")?.images.map((i) => i.filename)).toEqual([
      "b.png",
    ]);
  });

  it("场景 2：旧图片 A 先于新图片 B 读完，提交不阻塞于 B，reset({ batch }) 后迟到的 B 仍正常合并并保留", async () => {
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-2",
          draft: { scope: "reply", id: "task-batch-2" },
          enablePaths: true,
        }),
      );

    let rich = render();
    const fileA = new File(["img-a"], "a.png", { type: "image/png" });
    const fileB = new File(["img-b"], "b.png", { type: "image/png" });

    rich.attach.onPaste(makePasteEvent(fileA));
    const batch = rich.beginSubmitBatch();
    const waitPromise = rich.waitForPendingAttachments(batch);

    // 回车后粘贴图片 B（尚未读完）
    rich.attach.onPaste(makePasteEvent(fileB));
    expect(pendingReaders).toHaveLength(2);

    // 图片 A 先读完：waitForPendingAttachments(batch) 必须立刻完成，不等 B
    pendingReaders[0].resolve("data:image/png;base64,QUFB");
    const ready = await waitPromise;
    expect(ready).toBe(true);

    rich = render();
    const snap = rich.payload({ value: "第一条", batch });
    expect(snap.images?.map((i) => i.filename)).toEqual(["a.png"]);

    // 先 reset({ batch }) 清掉第一条，再让图片 B 读完
    rich.reset({ batch });
    rich = render();
    expect(rich.attach.images).toHaveLength(0);

    pendingReaders[1].resolve("data:image/png;base64,QkJC");
    await settle();

    // 迟到的图片 B 属于新批次，不得被 reset({ batch }) 丢弃
    rich = render();
    expect(rich.attach.images.map((i) => i.file.name)).toEqual(["b.png"]);
    expect(loadAttachmentSnapshot("reply", "task-batch-2")?.images.map((i) => i.filename)).toEqual([
      "b.png",
    ]);
  });

  it("场景 3：回车后再次粘贴与上一条完全相同的图片，不会被旧批次误去重丢弃", async () => {
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-3",
          draft: { scope: "reply", id: "task-batch-3" },
          enablePaths: true,
        }),
      );

    let rich = render();
    const file1 = new File(["same"], "same-1.png", { type: "image/png" });
    const file2 = new File(["same"], "same-2.png", { type: "image/png" });

    rich.attach.onPaste(makePasteEvent(file1));
    const batch = rich.beginSubmitBatch();
    const waitPromise = rich.waitForPendingAttachments(batch);

    rich.attach.onPaste(makePasteEvent(file2));
    pendingReaders[1].resolve("data:image/png;base64,U0FNRQ==");
    await settle();
    pendingReaders[0].resolve("data:image/png;base64,U0FNRQ==");
    expect(await waitPromise).toBe(true);

    rich = render();
    expect(rich.payload({ value: "m1", batch }).images?.map((i) => i.filename)).toEqual([
      "same-1.png",
    ]);

    rich.reset({ batch });
    rich = render();
    expect(rich.attach.images.map((i) => i.file.name)).toEqual(["same-2.png"]);
  });

  it("场景 4：回车等待超长文本转附件期间再次粘贴超长文本，两条路径按批次完全隔离", async () => {
    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-4",
          draft: { scope: "reply", id: "task-batch-4" },
          enablePaths: true,
        }),
      );

    let rich = render();
    void rich.pathAttach.addPastedText("task-batch-4", "long-text-A");
    expect(rich.hasPendingAttachments()).toBe(true);

    const batch = rich.beginSubmitBatch();
    const waitPromise = rich.waitForPendingAttachments(batch);

    // 等待期间再粘贴第二段超长文本，且第二段先返回
    void rich.pathAttach.addPastedText("task-batch-4", "long-text-B");
    expect(resolvers).toHaveLength(2);
    resolvers[1]("/tmp/pasted-b.txt");
    await settle();

    // 第一段返回
    resolvers[0]("/tmp/pasted-a.txt");
    expect(await waitPromise).toBe(true);

    rich = render();
    const snap = rich.payload({ value: "带长文本A", batch });
    expect(snap.attachments).toEqual(["/tmp/pasted-a.txt"]);

    rich.reset({ batch });
    rich = render();
    expect(rich.pathAttach.paths).toEqual(["/tmp/pasted-b.txt"]);
    expect(loadAttachmentSnapshot("reply", "task-batch-4")?.paths).toEqual([
      "/tmp/pasted-b.txt",
    ]);
  });

  it("场景 5：批次 0 读图失败中止且等待期间批次 1 贴入超上限/同图，下次合并发送仍严格去重并守住 maxImages 上限", async () => {
    clearAttachmentSnapshot("reply", "task-batch-5");
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-5",
          draft: { scope: "reply", id: "task-batch-5" },
          maxImages: 2,
          enablePaths: true,
        }),
      );

    let rich = render();
    // 批次 0：1 张成功图 + 1 张读取失败的坏图
    rich.attach.onPaste(makePasteEvent(new File(["img1"], "1.png", { type: "image/png" })));
    pendingReaders[0].resolve("data:image/png;base64,SU1HMQ==");
    await settle();

    rich.attach.onPaste(makePasteEvent(new File(["bad"], "bad.png", { type: "image/png" })));
    const batch = rich.beginSubmitBatch();
    const waitPromise = rich.waitForPendingAttachments(batch);

    // 等待期间批次 1 贴入同图（SU1HMQ==）+ 2 张新图
    rich.attach.onPaste(makePasteEvent(new File(["img1-dup"], "1-dup.png", { type: "image/png" })));
    rich.attach.onPaste(makePasteEvent(new File(["img2"], "2.png", { type: "image/png" })));
    pendingReaders[2].resolve("data:image/png;base64,SU1HMQ==");
    pendingReaders[3].resolve("data:image/png;base64,SU1HMg==");
    await settle();

    // 批次 0 坏图读取失败 → 中止发送（不调 reset）
    pendingReaders[1].reject(new Error("read error"));
    expect(await waitPromise).toBe(false);

    // 后续用户再次提交（不传 batch）：必须去重且不超过 maxImages=2
    rich = render();
    const snap = rich.payload({ value: "重发" });
    expect(snap.images?.length).toBeLessThanOrEqual(2);
    expect(snap.images?.map((i) => i.data)).toEqual(["SU1HMQ==", "SU1HMg=="]);
  });

  it("场景 6：同一路径在批次 0 已存在、等待期间批次 1 再次附加该路径时，批次 0 不漏发且 reset({ batch }) 后仍为批次 1 保留", async () => {
    clearAttachmentSnapshot("reply", "task-batch-6");
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-6",
          draft: { scope: "reply", id: "task-batch-6" },
          enablePaths: true,
        }),
      );

    let rich = render();
    expect(rich.pathAttach.addAbsPath("/tmp/shared.txt")).toBe(true);

    const batch = rich.beginSubmitBatch();
    // 批次 1 再次附加同一路径
    expect(rich.pathAttach.addAbsPath("/tmp/shared.txt")).toBe(true);

    // 批次 0 发送时必须仍包含 /tmp/shared.txt
    rich = render();
    expect(rich.payload({ value: "m0", batch }).attachments).toEqual(["/tmp/shared.txt"]);

    // 批次 0 reset 后，批次 1 仍保留 /tmp/shared.txt
    rich.reset({ batch });
    rich = render();
    expect(rich.pathAttach.paths).toEqual(["/tmp/shared.txt"]);
  });

  it("场景 7（#6 第三轮 P1）：批次 0 读取失败后草稿并存 3 张不同图（maxImages=2）→ 预检拦停且按 consumedImageData reset 时保留未发出的第 3 张图与快照", async () => {
    clearAttachmentSnapshot("reply", "task-batch-7");
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-7",
          draft: { scope: "reply", id: "task-batch-7" },
          maxImages: 2,
          enablePaths: true,
        }),
      );

    let rich = render();
    // 批次 0：图 A + 坏图
    rich.attach.onPaste(makePasteEvent(new File(["imgA"], "a.png", { type: "image/png" })));
    rich.attach.onPaste(makePasteEvent(new File(["bad"], "bad.png", { type: "image/png" })));
    const batch0 = rich.beginSubmitBatch();
    const wait0 = rich.waitForPendingAttachments(batch0);

    pendingReaders[0].resolve("data:image/png;base64,SU1HQQ==");

    // 等待期间批次 1 贴入两张不同图 B、C
    rich = render();
    rich.attach.onPaste(makePasteEvent(new File(["imgB"], "b.png", { type: "image/png" })));
    rich.attach.onPaste(makePasteEvent(new File(["imgC"], "c.png", { type: "image/png" })));
    pendingReaders[2].resolve("data:image/png;base64,SU1HQg==");
    pendingReaders[3].resolve("data:image/png;base64,SU1HQw==");
    await settle();

    // 批次 0 坏图失败 → 中止发送
    pendingReaders[1].reject(new Error("read failed"));
    expect(await wait0).toBe(false);

    // 此时草稿并存 A、B、C（3 张 > maxImages=2）
    rich = render();
    expect(rich.attach.getUniqueCount()).toBe(3);
    const check = rich.validateAttachmentLimits();
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.message).toContain("3");
      expect(check.message).toContain("2");
    }

    // 即便直接调用方跳过预检并按 payload 发送前两张、随后按 consumedImageData 清理，未发出的第 3 张 C 仍完整保留在 UI 和快照中
    const snap = rich.payload({ value: "重发" });
    expect(snap.images?.map((i) => i.data)).toEqual(["SU1HQQ==", "SU1HQg=="]);
    rich.reset({
      consumedImageData: new Set((snap.images ?? []).map((i) => i.data)),
    });
    rich = render();
    expect(rich.attach.images.map((i) => i.data)).toEqual(["SU1HQw=="]);
    expect(
      loadAttachmentSnapshot("reply", "task-batch-7")?.images.map((i) => i.data),
    ).toEqual(["SU1HQw=="]);
  });

  it("场景 8（#6 第三轮 P1）：跨批次失败后草稿并存 11 条不同路径（超 MAX_PATHS=10）→ 预检拦停且按 consumedPaths reset 时保留未发出的第 11 条路径与快照", async () => {
    clearAttachmentSnapshot("reply", "task-batch-8");
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-8",
          draft: { scope: "reply", id: "task-batch-8" },
          enablePaths: true,
        }),
      );

    let rich = render();
    // 批次 0 加 6 条路径
    for (let i = 1; i <= 6; i++) {
      expect(rich.pathAttach.addAbsPath(`/tmp/p0_${i}.txt`)).toBe(true);
    }
    // 冻结批次 0（模拟发送前等待失败中止）
    rich.beginSubmitBatch();
    // 批次 1 加 5 条新路径（跨批次共 11 条 > MAX_PATHS=10）
    rich = render();
    for (let i = 1; i <= 5; i++) {
      expect(rich.pathAttach.addAbsPath(`/tmp/p1_${i}.txt`)).toBe(true);
    }

    rich = render();
    expect(rich.pathAttach.getUniqueCount()).toBe(11);
    const check = rich.validateAttachmentLimits();
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.message).toContain("11");
      expect(check.message).toContain("10");
    }

    // 即便直接调用方按 payload 取前 10 条并传 consumedPaths reset，第 11 条仍保留在 UI 和快照中
    const snap = rich.payload({ value: "重发路径" });
    expect(snap.attachments?.length).toBe(10);
    rich.reset({
      consumedPaths: new Set(snap.attachments ?? []),
    });
    rich = render();
    expect(rich.pathAttach.paths).toEqual(["/tmp/p1_5.txt"]);
    expect(loadAttachmentSnapshot("reply", "task-batch-8")?.paths).toEqual([
      "/tmp/p1_5.txt",
    ]);
  });

  it("场景 9（#6 第四轮 P1）：发送 2 张图（A、B）期间新贴第 3 张 C，POST 返回 4xx 被拒后恢复草稿→ UI、快照、重进任务均保留 A/B/C 且再次提交被预检拦停", async () => {
    clearAttachmentSnapshot("reply", "task-batch-9");
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-9",
          draft: { scope: "reply", id: "task-batch-9" },
          maxImages: 2,
          enablePaths: true,
        }),
      );

    let rich = render();
    rich.attach.onPaste(makePasteEvent(new File(["imgA"], "a.png", { type: "image/png" })));
    rich.attach.onPaste(makePasteEvent(new File(["imgB"], "b.png", { type: "image/png" })));
    pendingReaders[0].resolve("data:image/png;base64,SU1HQQ==");
    pendingReaders[1].resolve("data:image/png;base64,SU1HQg==");
    await settle();

    rich = render();
    expect(rich.validateAttachmentLimits().ok).toBe(true);
    const snap = rich.payload({ value: "发送两张图" });
    expect(snap.images?.map((i) => i.data)).toEqual(["SU1HQQ==", "SU1HQg=="]);

    let rejectBy4xx!: (accepted: boolean) => void;
    const submitPromise = runOptimisticSubmit<boolean>({
      payload: snap,
      reset: () => {
        rich.reset();
      },
      restore: (p) => {
        rich = render();
        restoreDraftMerged(p, {
          setValue: (updater) => rich.setValue(updater),
          currentPaths: () => rich.pathAttach.paths,
          currentImages: () => rich.attach.images,
          replacePaths: (paths) => rich.pathAttach.replaceAll(paths),
          replaceImages: (imgs) => rich.attach.replaceAll(imgs),
        });
      },
      send: () =>
        new Promise<boolean>((resolve) => {
          rejectBy4xx = resolve;
        }),
      isFailure: (accepted) => accepted === false,
    });

    // POST 飞行期间：乐观清空已完成，用户新贴入第 3 张图 C 并完成读取
    rich = render();
    expect(rich.attach.images.length).toBe(0);
    rich.attach.onPaste(makePasteEvent(new File(["imgC"], "c.png", { type: "image/png" })));
    pendingReaders[2].resolve("data:image/png;base64,SU1HQw==");
    await settle();
    rich = render();
    expect(rich.attach.images.map((i) => i.data)).toEqual(["SU1HQw=="]);

    // 延迟 4xx 业务拒绝返回 false → 触发 restoreDraftMerged
    rejectBy4xx(false);
    const outcome = await submitPromise;
    expect(outcome.ok).toBe(false);

    // 1) 当前 UI 保留 A、B、C 全部 3 张（C 未被截断丢弃）
    rich = render();
    expect(rich.attach.images.map((i) => i.data)).toEqual(["SU1HQQ==", "SU1HQg==", "SU1HQw=="]);
    // 2) 持久化快照同样保留 A、B、C
    expect(
      loadAttachmentSnapshot("reply", "task-batch-9")?.images.map((i) => i.data),
    ).toEqual(["SU1HQQ==", "SU1HQg==", "SU1HQw=="]);

    // 3) 模拟切走再重新进入任务（restore 从快照恢复）→ 仍完整保留 A、B、C
    rich.restore();
    rich = render();
    expect(rich.attach.images.map((i) => i.data)).toEqual(["SU1HQQ==", "SU1HQg==", "SU1HQw=="]);

    // 4) 再次尝试提交时被前置上限校验拦停，不静默截断
    const recheck = rich.validateAttachmentLimits();
    expect(recheck.ok).toBe(false);
  });

  it("场景 10（#6 第四轮 P1）：发送 10 条路径期间新增第 11 条，4xx 被拒后 UI/快照/重进任务均保留全部 11 条且再次提交被拦停", async () => {
    clearAttachmentSnapshot("reply", "task-batch-10");
    const harness = createHookHarness({ memoCallbacks: true });
    const render = () =>
      harness.render(() =>
        useRichInput({
          taskId: "task-batch-10",
          draft: { scope: "reply", id: "task-batch-10" },
          enablePaths: true,
        }),
      );

    let rich = render();
    const initial10 = Array.from({ length: 10 }, (_, idx) => `/tmp/old_${idx + 1}.txt`);
    for (const p of initial10) {
      expect(rich.pathAttach.addAbsPath(p)).toBe(true);
    }
    rich = render();
    const snap = rich.payload({ value: "十个文件" });
    expect(snap.attachments).toEqual(initial10);

    let rejectBy4xx!: (accepted: boolean) => void;
    const submitPromise = runOptimisticSubmit<boolean>({
      payload: snap,
      reset: () => rich.reset(),
      restore: (p) => {
        rich = render();
        restoreDraftMerged(p, {
          setValue: (updater) => rich.setValue(updater),
          currentPaths: () => rich.pathAttach.paths,
          currentImages: () => rich.attach.images,
          replacePaths: (paths) => rich.pathAttach.replaceAll(paths),
          replaceImages: (imgs) => rich.attach.replaceAll(imgs),
        });
      },
      send: () =>
        new Promise<boolean>((resolve) => {
          rejectBy4xx = resolve;
        }),
      isFailure: (accepted) => accepted === false,
    });

    // POST 飞行期间新增第 11 条路径
    rich = render();
    expect(rich.pathAttach.addAbsPath("/tmp/new_11.txt")).toBe(true);

    rejectBy4xx(false);
    expect((await submitPromise).ok).toBe(false);

    const expected11 = [...initial10, "/tmp/new_11.txt"];
    rich = render();
    expect(rich.pathAttach.paths).toEqual(expected11);
    expect(loadAttachmentSnapshot("reply", "task-batch-10")?.paths).toEqual(expected11);

    rich.restore();
    rich = render();
    expect(rich.pathAttach.paths).toEqual(expected11);
    expect(rich.validateAttachmentLimits().ok).toBe(false);
  });

  it("场景 11（#6 第五轮 P1）：发送期间切换会话再切回（旧实例 A1 卸载、新实例 A2 挂载并输入新草稿），旧请求 4xx 被拒后 A2 实时 UI、持久化存储与再次重挂 A3 均保留新旧正文/图片/路径/页面元素", async () => {
    const taskId = "task-r5-p1-remount";
    const store = new Map<string, string>();
    const mockSessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    };
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    (globalThis as unknown as { window: unknown }).window = {
      sessionStorage: mockSessionStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getSelection: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: null,
      body: {},
    };

    try {
      clearAttachmentSnapshot("reply", taskId);
      saveDraft("reply", taskId, "");
      saveDraftPicks("reply", taskId, []);

      const fakeTask = {
        id: taskId,
        mode: "chat",
        runStatus: "idle",
        repoStatus: "developing",
        events: [],
        actions: [],
        currentActionId: null,
      } as unknown as Task;

      let rejectA1!: (accepted: boolean) => void;
      const sendA1 = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            rejectA1 = resolve;
          }),
      );

      // 1) 挂载实例 A1，输入旧正文 + 旧图片 + 旧路径 + 旧页面元素，发起提交（保持飞行中）
      const h1 = createHookHarness({ memoCallbacks: true });
      const renderA1 = () =>
        h1.render(() =>
          useConversationComposer({
            kind: "chat",
            task: fakeTask,
            channel: {
              send: sendA1,
              submitting: false,
              stop: vi.fn(async () => {}),
              stopping: false,
            },
            isRunning: false,
            backgroundSubagentCount: 0,
            autoFocus: false,
            rootRef: { current: null },
          }),
        );

      const pickOld = `${PICK_UNTRUSTED_NOTICE}\n引用页面元素（旧页面 · https://a.test）：\n- 文本：旧按钮\n${PICK_UNTRUSTED_END_NOTICE}`;
      const pickNew = `${PICK_UNTRUSTED_NOTICE}\n引用页面元素（新页面 · https://b.test）：\n- 文本：新按钮\n${PICK_UNTRUSTED_END_NOTICE}`;

      let a1 = renderA1();
      h1.flushEffects();
      a1.rich.setValue("旧正文");
      a1.rich.attach.onPaste(makePasteEvent(new File(["old"], "old.png", { type: "image/png" })));
      pendingReaders[0].resolve("data:image/png;base64,T0xE");
      await settle();
      a1.rich.pathAttach.addAbsPath("/tmp/old.txt");
      a1.rich.pickAttach.addPick(pickOld);
      a1 = renderA1();
      h1.flushEffects();

      // 触发提交：乐观清空 A1 和存储，sendA1 处于飞行中
      a1.composerProps.onSubmit();
      await settle();
      expect(sendA1).toHaveBeenCalledTimes(1);

      // 2) 切到别的会话（A1 卸载）
      h1.unmount();

      // 3) 再切回原会话（挂载全新实例 A2）并输入新正文 + 新图片 + 新路径 + 新页面元素
      const h2 = createHookHarness({ memoCallbacks: true });
      const renderA2 = () =>
        h2.render(() =>
          useConversationComposer({
            kind: "chat",
            task: fakeTask,
            channel: {
              send: vi.fn(async () => true),
              submitting: false,
              stop: vi.fn(async () => {}),
              stopping: false,
            },
            isRunning: false,
            backgroundSubagentCount: 0,
            autoFocus: false,
            rootRef: { current: null },
          }),
        );

      let a2 = renderA2();
      h2.flushEffects();
      a2.rich.setValue("新正文");
      a2.rich.attach.onPaste(makePasteEvent(new File(["new"], "new.png", { type: "image/png" })));
      pendingReaders[1].resolve("data:image/png;base64,TkVX");
      await settle();
      a2.rich.pathAttach.addAbsPath("/tmp/new.txt");
      a2.rich.pickAttach.addPick(pickNew);
      a2 = renderA2();
      h2.flushEffects();

      // 4) A1 的旧请求返回 4xx 拒绝（false）
      rejectA1(false);
      await settle();

      // 断言 1：A2 实时 UI 完整合并了旧草稿与新草稿
      a2 = renderA2();
      expect(a2.rich.value).toBe("旧正文\n新正文");
      expect(a2.rich.attach.images.map((i) => i.data)).toEqual(["T0xE", "TkVX"]);
      expect(a2.rich.pathAttach.paths).toEqual(["/tmp/old.txt", "/tmp/new.txt"]);
      expect(a2.rich.pickAttach.picks).toEqual([pickOld, pickNew]);

      // 断言 2：持久化存储同样包含完整合并结果（未被 A1 陈旧 ref 覆盖）
      expect(loadDraft("reply", taskId)).toBe("旧正文\n新正文");
      expect(loadAttachmentSnapshot("reply", taskId)?.images.map((i) => i.data)).toEqual([
        "T0xE",
        "TkVX",
      ]);
      expect(loadAttachmentSnapshot("reply", taskId)?.paths).toEqual([
        "/tmp/old.txt",
        "/tmp/new.txt",
      ]);
      expect(loadDraftPicks("reply", taskId)).toEqual([pickOld, pickNew]);

      // 断言 3：卸载 A2 后再次切回挂载全新实例 A3，新旧内容依旧全部完好
      h2.unmount();
      const h3 = createHookHarness({ memoCallbacks: true });
      const a3 = h3.render(() =>
        useConversationComposer({
          kind: "chat",
          task: fakeTask,
          channel: {
            send: vi.fn(async () => true),
            submitting: false,
            stop: vi.fn(async () => {}),
            stopping: false,
          },
          isRunning: false,
          backgroundSubagentCount: 0,
          autoFocus: false,
          rootRef: { current: null },
        }),
      );
      h3.flushEffects();
      expect(a3.rich.value).toBe("旧正文\n新正文");
      expect(a3.rich.attach.images.map((i) => i.data)).toEqual(["T0xE", "TkVX"]);
      expect(a3.rich.pathAttach.paths).toEqual(["/tmp/old.txt", "/tmp/new.txt"]);
      expect(a3.rich.pickAttach.picks).toEqual([pickOld, pickNew]);
      h3.unmount();
    } finally {
      clearAttachmentSnapshot("reply", taskId);
      (globalThis as unknown as { window: unknown }).window = origWindow;
      (globalThis as unknown as { document: unknown }).document = origDocument;
    }
  });

  it("场景 12（#6 第五轮 P1）：发送期间切离会话且停留在其他页面（无活跃实例挂载）时旧请求 4xx 被拒，直接与持久化草稿合并，后续切回挂载完整恢复", async () => {
    const taskId = "task-r5-p1-unmounted";
    const store = new Map<string, string>();
    const mockSessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    };
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    (globalThis as unknown as { window: unknown }).window = {
      sessionStorage: mockSessionStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getSelection: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: null,
      body: {},
    };

    try {
      clearAttachmentSnapshot("reply", taskId);
      saveDraft("reply", taskId, "");
      saveDraftPicks("reply", taskId, []);

      const fakeTask = {
        id: taskId,
        mode: "chat",
        runStatus: "idle",
        repoStatus: "developing",
        events: [],
        actions: [],
        currentActionId: null,
      } as unknown as Task;

      let rejectA1!: (accepted: boolean) => void;
      const sendA1 = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            rejectA1 = resolve;
          }),
      );

      const h1 = createHookHarness({ memoCallbacks: true });
      const renderA1 = () =>
        h1.render(() =>
          useConversationComposer({
            kind: "chat",
            task: fakeTask,
            channel: {
              send: sendA1,
              submitting: false,
              stop: vi.fn(async () => {}),
              stopping: false,
            },
            isRunning: false,
            backgroundSubagentCount: 0,
            autoFocus: false,
            rootRef: { current: null },
          }),
        );

      let a1 = renderA1();
      h1.flushEffects();
      a1.rich.setValue("离屏旧消息");
      a1.rich.attach.onPaste(makePasteEvent(new File(["old2"], "old2.png", { type: "image/png" })));
      pendingReaders[0].resolve("data:image/png;base64,T0xEMg==");
      await settle();
      a1.rich.pathAttach.addAbsPath("/tmp/old2.txt");
      a1 = renderA1();
      h1.flushEffects();

      a1.composerProps.onSubmit();
      await settle();
      h1.unmount();

      // 模拟用户曾短暂切回写了新草稿，随后又切去其他页面（当前无挂载实例）
      const h2 = createHookHarness({ memoCallbacks: true });
      const renderA2 = () =>
        h2.render(() =>
          useConversationComposer({
            kind: "chat",
            task: fakeTask,
            channel: {
              send: vi.fn(async () => true),
              submitting: false,
              stop: vi.fn(async () => {}),
              stopping: false,
            },
            isRunning: false,
            backgroundSubagentCount: 0,
            autoFocus: false,
            rootRef: { current: null },
          }),
        );
      const a2 = renderA2();
      h2.flushEffects();
      a2.rich.setValue("离屏新草稿");
      a2.rich.attach.onPaste(makePasteEvent(new File(["new2"], "new2.png", { type: "image/png" })));
      pendingReaders[1].resolve("data:image/png;base64,TkVXMw==");
      await settle();
      a2.rich.pathAttach.addAbsPath("/tmp/new2.txt");
      h2.unmount();

      // 此时无任何实例挂载，A1 的旧请求被拒
      rejectA1(false);
      await settle();

      expect(loadDraft("reply", taskId)).toBe("离屏旧消息\n离屏新草稿");
      expect(loadAttachmentSnapshot("reply", taskId)?.images.map((i) => i.data)).toEqual([
        "T0xEMg==",
        "TkVXMw==",
      ]);
      expect(loadAttachmentSnapshot("reply", taskId)?.paths).toEqual([
        "/tmp/old2.txt",
        "/tmp/new2.txt",
      ]);

      // 再次切回挂载新实例 A3，自动读出合并后的完整草稿
      const h3 = createHookHarness({ memoCallbacks: true });
      const a3 = h3.render(() =>
        useConversationComposer({
          kind: "chat",
          task: fakeTask,
          channel: {
            send: vi.fn(async () => true),
            submitting: false,
            stop: vi.fn(async () => {}),
            stopping: false,
          },
          isRunning: false,
          backgroundSubagentCount: 0,
          autoFocus: false,
          rootRef: { current: null },
        }),
      );
      h3.flushEffects();
      expect(a3.rich.value).toBe("离屏旧消息\n离屏新草稿");
      expect(a3.rich.attach.images.map((i) => i.data)).toEqual(["T0xEMg==", "TkVXMw=="]);
      expect(a3.rich.pathAttach.paths).toEqual(["/tmp/old2.txt", "/tmp/new2.txt"]);
      h3.unmount();
    } finally {
      clearAttachmentSnapshot("reply", taskId);
      (globalThis as unknown as { window: unknown }).window = origWindow;
      (globalThis as unknown as { document: unknown }).document = origDocument;
    }
  });

  it("场景 13（#6 第六轮 P1）：A1 粘贴慢图片 X → 切走卸载 A1 → 切回挂载 A2 并贴快图片 Y → 慢图片 X 完成读取，A2 实时 UI、快照、重挂 A3 与实际提交均保留 [Y, X]", async () => {
    const taskId = "task-r6-p1-img-remount";
    clearAttachmentSnapshot("reply", taskId);
    const h1 = createHookHarness({ memoCallbacks: true });
    const renderA1 = () =>
      h1.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );

    // 1) A1 发起慢图片 X 的读取（未完成）
    const a1 = renderA1();
    h1.flushEffects();
    a1.attach.onPaste(makePasteEvent(new File(["slow-x"], "slow-x.png", { type: "image/png" })));
    expect(pendingReaders).toHaveLength(1);

    // 2) 切换会话，A1 卸载
    h1.unmount();

    // 3) 切回会话挂载新实例 A2，贴入快图片 Y 并完成读取
    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();
    a2.attach.onPaste(makePasteEvent(new File(["fast-y"], "fast-y.png", { type: "image/png" })));
    expect(pendingReaders).toHaveLength(2);
    pendingReaders[1].resolve("data:image/png;base64,WUFB");
    await settle();
    a2 = renderA2();
    expect(a2.attach.images.map((i) => i.data)).toEqual(["WUFB"]);

    // 4) 旧实例 A1 的慢图片 X 此时才读完：必须路由给 A2 合并，绝不覆盖 Y
    pendingReaders[0].resolve("data:image/png;base64,WEFB");
    await settle();

    a2 = renderA2();
    expect(a2.attach.images.map((i) => i.data)).toEqual(["WUFB", "WEFB"]);
    expect(loadAttachmentSnapshot("reply", taskId)?.images.map((i) => i.data)).toEqual([
      "WUFB",
      "WEFB",
    ]);
    expect(a2.payload({ value: "一起发" }).images?.map((i) => i.data)).toEqual(["WUFB", "WEFB"]);

    // 5) 再次切换并重挂 A3，确认持久化快照没有丢失 Y 也没有丢失 X
    h2.unmount();
    const h3 = createHookHarness({ memoCallbacks: true });
    const a3 = h3.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h3.flushEffects();
    expect(a3.attach.images.map((i) => i.data)).toEqual(["WUFB", "WEFB"]);
    h3.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 14（#6 第六轮 P1）：A1 卸载后无任何新实例挂载时慢图片 X 读完，原子合并进快照且不覆盖已有图片与路径", async () => {
    const taskId = "task-r6-p1-img-offline";
    clearAttachmentSnapshot("reply", taskId);
    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    a1.attach.onPaste(makePasteEvent(new File(["slow-x"], "slow-x.png", { type: "image/png" })));
    h1.unmount();

    // 模拟期间曾短暂重挂并写入了快图片 Y 和路径 P，然后也卸载了
    const h2 = createHookHarness({ memoCallbacks: true });
    const a2 = h2.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h2.flushEffects();
    a2.attach.onPaste(makePasteEvent(new File(["fast-y"], "fast-y.png", { type: "image/png" })));
    pendingReaders[1].resolve("data:image/png;base64,WUJC");
    await settle();
    a2.pathAttach.addAbsPath("/tmp/keep-path.txt");
    h2.unmount();

    // 无任何活跃宿主时慢图片 X 读完：原子合并进快照，保留 Y 和 /tmp/keep-path.txt
    pendingReaders[0].resolve("data:image/png;base64,WEJC");
    await settle();

    const snap = loadAttachmentSnapshot("reply", taskId);
    expect(snap?.images.map((i) => i.data)).toEqual(["WUJC", "WEJC"]);
    expect(snap?.paths).toEqual(["/tmp/keep-path.txt"]);
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 15（#6 第六轮 P1）：A1 粘贴慢图片 X 后卸载，A2 挂载并已发送/清空草稿，迟到的 X 绝不复活到 A2 或快照中", async () => {
    const taskId = "task-r6-p1-img-epoch";
    clearAttachmentSnapshot("reply", taskId);
    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    a1.attach.onPaste(makePasteEvent(new File(["stale-x"], "stale-x.png", { type: "image/png" })));
    h1.unmount();

    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();
    // A2 模拟发送成功后清空草稿（递增 draftEpoch）
    a2.reset();

    // 旧实例 A1 的慢图片 X 迟到完成：必须被丢弃，绝不复活
    pendingReaders[0].resolve("data:image/png;base64,U1RBTEU=");
    await settle();

    a2 = renderA2();
    expect(a2.attach.images).toHaveLength(0);
    expect(loadAttachmentSnapshot("reply", taskId)).toBeUndefined();
    h2.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 16（#6 第六轮相邻生命周期加固）：usePathAttach.addPastedText 在 A1 卸载重挂 A2 后完成，路由给 A2 合并且 A2 清空后不再复活", async () => {
    const taskId = "task-r6-p1-path-remount";
    clearAttachmentSnapshot("reply", taskId);
    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    const p1 = a1.pathAttach.addPastedText(taskId, "slow-long-text-1");
    h1.unmount();

    // 重挂 A2 并先添加路径 Y
    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();
    expect(a2.pathAttach.addAbsPath("/tmp/path-y.txt")).toBe(true);

    // 旧实例 A1 的 paste-text 返回：必须合并进 A2，不覆盖 /tmp/path-y.txt
    resolvers[0]("/tmp/path-x.txt");
    expect(await p1).toBe(true);
    await settle();

    a2 = renderA2();
    expect(a2.pathAttach.paths).toEqual(["/tmp/path-y.txt", "/tmp/path-x.txt"]);
    expect(loadAttachmentSnapshot("reply", taskId)?.paths).toEqual([
      "/tmp/path-y.txt",
      "/tmp/path-x.txt",
    ]);

    // 再测清空后不复活：在 A2 发起慢 paste-text 后卸载，A3 挂载并 reset，再让旧请求返回
    const p2 = a2.pathAttach.addPastedText(taskId, "stale-long-text-2");
    h2.unmount();

    const h3 = createHookHarness({ memoCallbacks: true });
    const renderA3 = () =>
      h3.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let a3 = renderA3();
    h3.flushEffects();
    a3.reset();

    resolvers[1]("/tmp/path-stale.txt");
    expect(await p2).toBe(true);
    await settle();

    a3 = renderA3();
    expect(a3.pathAttach.paths).toEqual([]);
    expect(loadAttachmentSnapshot("reply", taskId)).toBeUndefined();
    h3.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 17（#6 P2-1 加固）：按批次 reset({ batch }) 不递增 draftEpoch，卸载重挂后另一批次仍在途的慢图片仍能合并进新实例", async () => {
    const taskId = "task-r6-p2-1-partial-reset";
    clearAttachmentSnapshot("reply", taskId);
    const h1 = createHookHarness({ memoCallbacks: true });
    const renderA1 = () =>
      h1.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );

    let a1 = renderA1();
    h1.flushEffects();
    // 批次 0：图片 X
    a1.attach.onPaste(makePasteEvent(new File(["x"], "x.png", { type: "image/png" })));
    const batch0 = a1.beginSubmitBatch();
    // 批次 1：慢图片 Y（尚未读完）
    a1.attach.onPaste(makePasteEvent(new File(["y"], "y.png", { type: "image/png" })));
    expect(pendingReaders).toHaveLength(2);

    // 批次 0 读完并局部 reset({ batch: batch0 })
    pendingReaders[0].resolve("data:image/png;base64,WFBQ");
    await settle();
    a1 = renderA1();
    a1.reset({ batch: batch0 });

    // 切走卸载 A1，再切回挂载 A2
    h1.unmount();
    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();

    // 批次 1 慢图片 Y 此时读完：不得因之前的局部 reset({ batch: batch0 }) 被误杀
    pendingReaders[1].resolve("data:image/png;base64,WVBR");
    await settle();

    a2 = renderA2();
    expect(a2.attach.images.map((i) => i.data)).toEqual(["WVBR"]);
    expect(loadAttachmentSnapshot("reply", taskId)?.images.map((i) => i.data)).toEqual(["WVBR"]);
    h2.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 18（#6 P2-2 加固）：同实例不卸载 A → B（reset B）→ A 切回后，A 的慢图片仍正常路由合并不被 B 的 reset 误杀", async () => {
    const taskA = "task-r6-p2-2-a";
    const taskB = "task-r6-p2-2-b";
    clearAttachmentSnapshot("reply", taskA);
    clearAttachmentSnapshot("reply", taskB);

    let activeId = taskA;
    const h = createHookHarness({ memoCallbacks: true });
    const renderCur = () =>
      h.render(() =>
        useRichInput({
          taskId: activeId,
          draft: { scope: "reply", id: activeId },
          enablePaths: true,
        }),
      );

    // 1) A 发起慢图片读取
    let cur = renderCur();
    h.flushEffects();
    cur.attach.onPaste(makePasteEvent(new File(["a-slow"], "a-slow.png", { type: "image/png" })));
    expect(pendingReaders).toHaveLength(1);

    // 2) 同实例切到 B 并清空 B（推进共享 minValidBatchRef 与 B 的 epoch）
    activeId = taskB;
    cur = renderCur();
    h.flushEffects();
    cur.reset();

    // 3) 同实例切回 A
    activeId = taskA;
    cur = renderCur();
    h.flushEffects();

    // 4) A 的慢图片此时读完：通过 persistGenRef 走跨实例宿主路由合并回 A
    pendingReaders[0].resolve("data:image/png;base64,QV9TTE9X");
    await settle();

    cur = renderCur();
    expect(cur.attach.images.map((i) => i.data)).toEqual(["QV9TTE9X"]);
    expect(loadAttachmentSnapshot("reply", taskA)?.images.map((i) => i.data)).toEqual(["QV9TTE9X"]);
    h.unmount();
    clearAttachmentSnapshot("reply", taskA);
    clearAttachmentSnapshot("reply", taskB);
  });

  it("场景 19（#6 P2-3 加固）：pickPaths 等待期间草稿已 reset()，picker 返回后必须丢弃迟到路径不复活", async () => {
    const taskId = "task-r6-p2-3-pick-reset";
    clearAttachmentSnapshot("reply", taskId);
    let resolvePick!: (paths: string[]) => void;
    vi.mocked(pickNativePaths).mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          resolvePick = resolve;
        }),
    );

    const h = createHookHarness({ memoCallbacks: true });
    const render = () =>
      h.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let rich = render();
    h.flushEffects();

    const pickPromise = rich.pathAttach.pickPaths("file");
    // picker 弹窗打开期间，草稿被发送/清空
    rich.reset();

    // picker 随后返回旧选择：必须丢弃
    resolvePick(["/tmp/stale-picked.txt"]);
    await pickPromise;
    await settle();

    rich = render();
    expect(rich.pathAttach.paths).toEqual([]);
    expect(loadAttachmentSnapshot("reply", taskId)).toBeUndefined();
    h.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it.each([
    { label: "纯文字", hasY: false, hasP: false },
    { label: "纯图", hasY: true, hasP: false },
    { label: "纯路径", hasY: false, hasP: true },
    { label: "图+路径", hasY: true, hasP: true },
  ])(
    "场景 20（#6 第七轮 P1，双实例真实提交 - $label）：A1 慢图片 X 未读完时切走重挂 A2，A2 发起提交必须等待 X 并带出、同时隔离等待期间新贴的批次 1 图片 Z 且不泄漏进下一条草稿",
    async ({ label, hasY, hasP }) => {
      const taskId = `task-r7-p1-submit-${label}`;
      const store = new Map<string, string>();
      const mockSessionStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
        key: (i: number) => [...store.keys()][i] ?? null,
        get length() {
          return store.size;
        },
      };
      const origWindow = globalThis.window;
      const origDocument = globalThis.document;
      (globalThis as unknown as { window: unknown }).window = {
        sessionStorage: mockSessionStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSelection: () => null,
      };
      (globalThis as unknown as { document: unknown }).document = {
        activeElement: null,
        body: {},
      };

      try {
        clearAttachmentSnapshot("reply", taskId);
        saveDraft("reply", taskId, "");
        saveDraftPicks("reply", taskId, []);

        const fakeTask = {
          id: taskId,
          mode: "chat",
          runStatus: "idle",
          repoStatus: "developing",
          events: [],
          actions: [],
          currentActionId: null,
        } as unknown as Task;

        // 1) A1 发起慢图片 X（仍在读取中），随后切走卸载 A1
        const h1 = createHookHarness({ memoCallbacks: true });
        const a1 = h1.render(() =>
          useConversationComposer({
            kind: "chat",
            task: fakeTask,
            channel: {
              send: vi.fn(async () => true),
              submitting: false,
              stop: vi.fn(async () => {}),
              stopping: false,
            },
            isRunning: false,
            backgroundSubagentCount: 0,
            autoFocus: false,
            rootRef: { current: null },
          }),
        );
        h1.flushEffects();
        a1.rich.attach.onPaste(
          makePasteEvent(new File(["slow-x"], "slow-x.png", { type: "image/png" })),
        );
        expect(pendingReaders).toHaveLength(1);
        h1.unmount();

        // 2) 切回挂载全新实例 A2：必须立刻感知 A1 尚未读完的慢图片 X
        const sentPayloads: Array<{
          text: string;
          images?: Array<{ data: string }>;
          attachments?: string[];
        }> = [];
        const sendA2 = vi.fn(async (p) => {
          sentPayloads.push(p);
          return true;
        });

        const h2 = createHookHarness({ memoCallbacks: true });
        const renderA2 = () =>
          h2.render(() =>
            useConversationComposer({
              kind: "chat",
              task: fakeTask,
              channel: {
                send: sendA2,
                submitting: false,
                stop: vi.fn(async () => {}),
                stopping: false,
              },
              isRunning: false,
              backgroundSubagentCount: 0,
              autoFocus: false,
              rootRef: { current: null },
            }),
          );

        let a2 = renderA2();
        h2.flushEffects();
        expect(a2.rich.hasPendingAttachments()).toBe(true);
        expect(a2.rich.attach.pendingCount).toBe(1);

        // 3) 按提交形态在 A2 上准备内容
        a2.rich.setValue(`消息-${label}`);
        if (hasY) {
          a2.rich.attach.onPaste(
            makePasteEvent(new File(["fast-y"], "fast-y.png", { type: "image/png" })),
          );
          pendingReaders[pendingReaders.length - 1].resolve("data:image/png;base64,WUJC");
          await settle();
        }
        if (hasP) {
          expect(a2.rich.pathAttach.addAbsPath("/tmp/path-p.txt")).toBe(true);
        }
        a2 = renderA2();
        h2.flushEffects();

        // 4) 在慢图片 X 读完之前直接回车提交
        a2.composerProps.onSubmit();
        await settle();
        expect(sendA2).toHaveBeenCalledTimes(0);

        // 5) 等待 X 期间在 A2 新贴批次 1 图片 Z 并立即读完（应留给下一条草稿，不混入当前发送）
        a2 = renderA2();
        a2.rich.attach.onPaste(
          makePasteEvent(new File(["next-z"], "next-z.png", { type: "image/png" })),
        );
        pendingReaders[pendingReaders.length - 1].resolve("data:image/png;base64,WkJC");
        await settle();

        // 6) 慢图片 X 读完 → 触发发送
        pendingReaders[0].resolve("data:image/png;base64,WEJC");
        await settle();

        expect(sendA2).toHaveBeenCalledTimes(1);
        const sent = sentPayloads[0];
        expect(sent.text).toBe(`消息-${label}`);
        const expectedImages = hasY ? ["WUJC", "WEJC"] : ["WEJC"];
        expect(sent.images?.map((i) => i.data)).toEqual(expectedImages);
        expect(sent.attachments).toEqual(hasP ? ["/tmp/path-p.txt"] : undefined);

        // 7) 下一条草稿与持久化快照中只保留等待期间新贴的 Z，绝无 X / Y / P 残留
        a2 = renderA2();
        expect(a2.rich.attach.images.map((i) => i.data)).toEqual(["WkJC"]);
        expect(a2.rich.pathAttach.paths).toEqual([]);
        expect(
          loadAttachmentSnapshot("reply", taskId)?.images.map((i) => i.data),
        ).toEqual(["WkJC"]);
        expect(loadAttachmentSnapshot("reply", taskId)?.paths).toEqual([]);
        h2.unmount();
      } finally {
        clearAttachmentSnapshot("reply", taskId);
        (globalThis as unknown as { window: unknown }).window = origWindow;
        (globalThis as unknown as { document: unknown }).document = origDocument;
      }
    },
  );

  it("场景 21（#6 第七轮 P1）：非按批提交（同时传 consumedImageData 与 consumedPaths）后，A1 迟到的慢图片 X 与慢 pickPaths 均被作废不污染下一条草稿", async () => {
    const taskId = "task-r7-p1-consumed-both";
    clearAttachmentSnapshot("reply", taskId);
    let resolvePick!: (paths: string[]) => void;
    vi.mocked(pickNativePaths).mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          resolvePick = resolve;
        }),
    );

    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    a1.attach.onPaste(makePasteEvent(new File(["stale-x"], "stale-x.png", { type: "image/png" })));
    const pickPromise = a1.pathAttach.pickPaths("file");
    h1.unmount();

    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();
    a2.attach.onPaste(makePasteEvent(new File(["fast-y"], "fast-y.png", { type: "image/png" })));
    pendingReaders[1].resolve("data:image/png;base64,WVlZ");
    await settle();
    expect(a2.pathAttach.addAbsPath("/tmp/fast-p.txt")).toBe(true);
    a2 = renderA2();

    // 图 + 路径形态的非按批 reset（同时传 consumedImageData 与 consumedPaths，不传 batch）
    a2.reset({
      consumedImageData: new Set(["WVlZ"]),
      consumedPaths: new Set(["/tmp/fast-p.txt"]),
    });

    // A1 的慢图片 X 与慢 pickPaths 随后才完成：必须全部丢弃
    pendingReaders[0].resolve("data:image/png;base64,WFhY");
    resolvePick(["/tmp/stale-p.txt"]);
    await pickPromise;
    await settle();

    a2 = renderA2();
    expect(a2.attach.images).toHaveLength(0);
    expect(a2.pathAttach.paths).toEqual([]);
    expect(loadAttachmentSnapshot("reply", taskId)).toBeUndefined();
    h2.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 22（#6 第七轮加固）：跨实例慢图片 X 完成时超出 A2 的 maxImages 上限，waitForPending 返回 false 中止发送且保留草稿", async () => {
    const taskId = "task-r7-p1-cross-overflow";
    clearAttachmentSnapshot("reply", taskId);

    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        maxImages: 1,
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    a1.attach.onPaste(makePasteEvent(new File(["slow-x"], "slow-x.png", { type: "image/png" })));
    h1.unmount();

    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          maxImages: 1,
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();
    // A2 贴入快图片 Y 占满 maxImages=1
    a2.attach.onPaste(makePasteEvent(new File(["fast-y"], "fast-y.png", { type: "image/png" })));
    pendingReaders[1].resolve("data:image/png;base64,WU9W");
    await settle();

    a2 = renderA2();
    const batch = a2.beginSubmitBatch();
    const waitPromise = a2.waitForPendingAttachments(batch);

    // 慢图片 X 完成时在 A2 活跃宿主中触发 room <= 0
    pendingReaders[0].resolve("data:image/png;base64,WE9W");
    expect(await waitPromise).toBe(false);

    a2 = renderA2();
    expect(a2.attach.images.map((i) => i.data)).toEqual(["WU9W"]);
    h2.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 23（#6 第七轮加固）：A1 慢速 addPastedText 未完成时切走重挂 A2，A2 发起提交会等待其完成并带入本次发送，下一条草稿保持干净", async () => {
    const taskId = "task-r7-p1-cross-pasted-text";
    clearAttachmentSnapshot("reply", taskId);
    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    void a1.pathAttach.addPastedText(taskId, "slow-long-text-from-a1");
    h1.unmount();

    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();
    expect(a2.hasPendingAttachments()).toBe(true);
    expect(a2.pathAttach.pendingCount).toBe(1);

    const batch = a2.beginSubmitBatch();
    const waitPromise = a2.waitForPendingAttachments(batch);
    resolvers[0]("/tmp/from-a1.txt");
    expect(await waitPromise).toBe(true);

    a2 = renderA2();
    expect(a2.payload({ value: "带长文本", batch }).attachments).toEqual(["/tmp/from-a1.txt"]);
    a2.reset({ batch });
    a2 = renderA2();
    expect(a2.pathAttach.paths).toEqual([]);
    expect(loadAttachmentSnapshot("reply", taskId)).toBeUndefined();
    h2.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 24（#6 第八轮 P1）：草稿已有 11 条路径时切走卸载，离屏迟到的 addPastedText 不截断已有第 11 条也不丢弃新路径，重挂后完整保留 12 条并由提交预检拦停", async () => {
    const taskId = "task-r8-p1-offline-11paths";
    clearAttachmentSnapshot("reply", taskId);
    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    const existing11 = Array.from({ length: 11 }, (_, idx) => `/tmp/keep_${idx + 1}.txt`);

    // 1) A1 已有 11 条超限路径（模拟失败恢复合并后的超限草稿），再发起慢速粘贴长文本并切走卸载
    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    a1.pathAttach.replaceAll(existing11);
    const p1 = a1.pathAttach.addPastedText(taskId, "late-long-text-12");
    h1.unmount();

    // 2) 无活跃宿主时 paste-text 返回第 12 条路径：快照必须保留全部 12 条，绝不截断第 11 条或丢弃第 12 条
    resolvers[0]("/tmp/late_12.txt");
    expect(await p1).toBe(true);
    await settle();

    const expected12 = [...existing11, "/tmp/late_12.txt"];
    expect(loadAttachmentSnapshot("reply", taskId)?.paths).toEqual(expected12);

    // 3) 切回挂载新实例 A2：UI 完整展示 12 条，再次提交时由 validateAttachmentLimits 拦停
    const h2 = createHookHarness({ memoCallbacks: true });
    const a2 = h2.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        enablePaths: true,
      }),
    );
    h2.flushEffects();
    expect(a2.pathAttach.paths).toEqual(expected12);
    expect(a2.validateAttachmentLimits().ok).toBe(false);
    h2.unmount();
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 25（#6 第八轮 P1 对称边界）：挂载态已有 11 条路径时迟到路径/选文件不截断第 11 条；离屏超限图片同样完整保留待提交预检拦停", async () => {
    const taskId = "task-r8-p1-symmetry";
    clearAttachmentSnapshot("reply", taskId);
    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    const existing11 = Array.from({ length: 11 }, (_, idx) => `/tmp/sym_${idx + 1}.txt`);

    // 1) A1 发起慢速 addPastedText 后卸载
    const h1 = createHookHarness({ memoCallbacks: true });
    const a1 = h1.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        maxImages: 2,
        enablePaths: true,
      }),
    );
    h1.flushEffects();
    const latePaste = a1.pathAttach.addPastedText(taskId, "late-on-mounted");
    h1.unmount();

    // 2) A2 挂载并持有 11 条路径，此时 A1 的迟到路径路由给 activeHost：必须保留原有 11 条不截断并返回 false
    const h2 = createHookHarness({ memoCallbacks: true });
    const renderA2 = () =>
      h2.render(() =>
        useRichInput({
          taskId,
          draft: { scope: "reply", id: taskId },
          maxImages: 2,
          enablePaths: true,
        }),
      );
    let a2 = renderA2();
    h2.flushEffects();
    a2.pathAttach.replaceAll(existing11);
    a2 = renderA2();

    resolvers[0]("/tmp/sym_12.txt");
    expect(await latePaste).toBe(false);
    await settle();
    a2 = renderA2();
    expect(a2.pathAttach.paths).toEqual(existing11);
    expect(loadAttachmentSnapshot("reply", taskId)?.paths).toEqual(existing11);

    // 3) A2 已满 11 条时再走同实例 pickPaths：同样不得截断原有第 11 条
    vi.mocked(pickNativePaths).mockResolvedValueOnce(["/tmp/sym_13.txt"]);
    await a2.pathAttach.pickPaths("file");
    await settle();
    a2 = renderA2();
    expect(a2.pathAttach.paths).toEqual(existing11);

    // 4) 离屏图片超限对称验证：先在 A2 放 1 张图，再发起慢图读取并卸载，随后离屏已有 2 张图时慢图读完 → 快照保留全部 3 张不静默丢弃
    a2.attach.onPaste(makePasteEvent(new File(["img1"], "1.png", { type: "image/png" })));
    pendingReaders[0].resolve("data:image/png;base64,SU1HMQ==");
    await settle();
    a2 = renderA2();
    a2.attach.onPaste(makePasteEvent(new File(["img3"], "3.png", { type: "image/png" })));
    expect(pendingReaders).toHaveLength(2);
    h2.unmount();

    // 短暂挂载 A3 加第 2 张图后也卸载（此时快照已有 2 张图 = maxImages）
    const h3 = createHookHarness({ memoCallbacks: true });
    const a3 = h3.render(() =>
      useRichInput({
        taskId,
        draft: { scope: "reply", id: taskId },
        maxImages: 2,
        enablePaths: true,
      }),
    );
    h3.flushEffects();
    a3.attach.onPaste(makePasteEvent(new File(["img2"], "2.png", { type: "image/png" })));
    pendingReaders[2].resolve("data:image/png;base64,SU1HMg==");
    await settle();
    h3.unmount();

    // 离屏完成第 3 张图读取：快照保留全部 3 张，不静默丢弃
    pendingReaders[1].resolve("data:image/png;base64,SU1HMw==");
    await settle();
    expect(loadAttachmentSnapshot("reply", taskId)?.images.map((i) => i.data)).toEqual([
      "SU1HMQ==",
      "SU1HMg==",
      "SU1HMw==",
    ]);
    clearAttachmentSnapshot("reply", taskId);
  });

  it("场景 26（#6 第八轮 P2）：清空草稿后，已作废批次仍挂起的图片/长文本读取立即解除 pending，不阻塞下一次纯文字发送且迟到结果不污染新草稿", async () => {
    const taskId = "task-r8-p2-clear-unblocks";
    const store = new Map<string, string>();
    const mockSessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    };
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    (globalThis as unknown as { window: unknown }).window = {
      sessionStorage: mockSessionStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getSelection: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: null,
      body: {},
    };

    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    try {
      clearAttachmentSnapshot("reply", taskId);
      saveDraft("reply", taskId, "");
      saveDraftPicks("reply", taskId, []);

      const fakeTask = {
        id: taskId,
        mode: "chat",
        runStatus: "idle",
        repoStatus: "developing",
        events: [],
        actions: [],
        currentActionId: null,
      } as unknown as Task;

      const sentPayloads: Array<{
        text: string;
        images?: Array<{ data: string }>;
        attachments?: string[];
      }> = [];
      const send = vi.fn(async (p) => {
        sentPayloads.push(p);
        return true;
      });

      const h = createHookHarness({ memoCallbacks: true });
      const render = () =>
        h.render(() =>
          useConversationComposer({
            kind: "chat",
            task: fakeTask,
            channel: {
              send,
              submitting: false,
              stop: vi.fn(async () => {}),
              stopping: false,
            },
            isRunning: false,
            backgroundSubagentCount: 0,
            autoFocus: false,
            rootRef: { current: null },
          }),
        );

      // 1) Batch 0 发起未 resolve 的慢图片 + 慢粘贴长文本（均保持挂起）
      let c = render();
      h.flushEffects();
      c.rich.attach.onPaste(makePasteEvent(new File(["hung-img"], "hung.png", { type: "image/png" })));
      void c.rich.pathAttach.addPastedText(taskId, "hung-long-text");
      c = render();
      expect(c.rich.attach.pendingCount).toBe(1);
      expect(c.rich.pathAttach.pendingCount).toBe(1);
      expect(c.rich.hasPendingAttachments()).toBe(true);

      // 2) 用户清空草稿（reset）：挂起的旧批次任务必须立刻失效，pendingCount 归零
      c.rich.reset();
      c = render();
      expect(c.rich.attach.pendingCount).toBe(0);
      expect(c.rich.pathAttach.pendingCount).toBe(0);
      expect(c.rich.hasPendingAttachments()).toBe(false);

      // 3) 在旧 Promise 仍未 resolve 的情况下输入新文字并提交 → 必须立刻发出，绝不卡死
      c.rich.setValue("新消息不该被旧读取阻塞");
      c = render();
      c.composerProps.onSubmit();
      await settle();

      expect(send).toHaveBeenCalledTimes(1);
      expect(sentPayloads[0]).toMatchObject({
        text: "新消息不该被旧读取阻塞",
        images: undefined,
        attachments: undefined,
      });

      // 4) 之后旧 Promise 才迟到 resolve：必须被丢弃，不污染草稿与快照
      pendingReaders[0].resolve("data:image/png;base64,SFVORw==");
      resolvers[0]("/tmp/hung-pasted.txt");
      await settle();

      c = render();
      expect(c.rich.attach.images).toHaveLength(0);
      expect(c.rich.pathAttach.paths).toEqual([]);
      expect(loadAttachmentSnapshot("reply", taskId)).toBeUndefined();

      // 5) 后续新批次（Batch 2）附件仍可正常附加与发送
      c.rich.attach.onPaste(makePasteEvent(new File(["fresh"], "fresh.png", { type: "image/png" })));
      pendingReaders[1].resolve("data:image/png;base64,RlJFU0g=");
      await settle();
      c = render();
      expect(c.rich.attach.images.map((i) => i.data)).toEqual(["RlJFU0g="]);
      h.unmount();
    } finally {
      clearAttachmentSnapshot("reply", taskId);
      (globalThis as unknown as { window: unknown }).window = origWindow;
      (globalThis as unknown as { document: unknown }).document = origDocument;
    }
  });

  it("场景 27（#6 第八轮 P2 非持久化实例）：persist=null 时 reset() 同样清理本地已作废在途读取，不阻塞后续 waitForPendingAttachments", async () => {
    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    const h = createHookHarness({ memoCallbacks: true });
    const render = () =>
      h.render(() =>
        useRichInput({
          taskId: "modal-task-r8",
          enablePaths: true,
        }),
      );

    let rich = render();
    h.flushEffects();
    rich.attach.onPaste(makePasteEvent(new File(["modal-hung"], "m.png", { type: "image/png" })));
    void rich.pathAttach.addPastedText("modal-task-r8", "modal-hung-text");
    rich = render();
    expect(rich.attach.pendingCount).toBe(1);
    expect(rich.pathAttach.pendingCount).toBe(1);
    expect(rich.hasPendingAttachments()).toBe(true);

    // 清空非持久化草稿后，挂起的旧读取立即退出 pending，waitForPendingAttachments 立刻返回 true
    rich.reset();
    rich = render();
    expect(rich.attach.pendingCount).toBe(0);
    expect(rich.pathAttach.pendingCount).toBe(0);
    expect(rich.hasPendingAttachments()).toBe(false);
    expect(await rich.waitForPendingAttachments()).toBe(true);

    // 旧读取迟到完成时仍被丢弃
    pendingReaders[0].resolve("data:image/png;base64,TU9EQUw=");
    resolvers[0]("/tmp/modal-stale.txt");
    await settle();
    rich = render();
    expect(rich.attach.images).toHaveLength(0);
    expect(rich.pathAttach.paths).toEqual([]);
    h.unmount();
  });

  it("场景 28（#6 第九轮 P2，双实例真实提交）：A1 已有 9 条路径并粘贴慢长文本 X 后切走，A2 切回按回车等待期间给下一条加路径 Y，X 作为第 10 项正常发出且重置后只剩 Y", async () => {
    const taskId = "task-r9-p2-cross-batch-quota";
    const store = new Map<string, string>();
    const mockSessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    };
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    (globalThis as unknown as { window: unknown }).window = {
      sessionStorage: mockSessionStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getSelection: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: null,
      body: {},
    };

    const resolvers: Array<(absPath: string) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push((absPath: string) => {
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, absPath }),
            } as unknown as Response);
          });
        }),
    ) as unknown as typeof fetch;

    try {
      clearAttachmentSnapshot("reply", taskId);
      saveDraft("reply", taskId, "");
      saveDraftPicks("reply", taskId, []);

      const fakeTask = {
        id: taskId,
        mode: "chat",
        runStatus: "idle",
        repoStatus: "developing",
        events: [],
        actions: [],
        currentActionId: null,
      } as unknown as Task;

      const initial9 = Array.from({ length: 9 }, (_, idx) => `/tmp/r9_${idx + 1}.txt`);

      // 1) A1 已有 9 条不同路径，粘贴慢速长文本 X（批次 0），未完成时切走卸载 A1
      const h1 = createHookHarness({ memoCallbacks: true });
      const a1 = h1.render(() =>
        useConversationComposer({
          kind: "chat",
          task: fakeTask,
          channel: {
            send: vi.fn(async () => true),
            submitting: false,
            stop: vi.fn(async () => {}),
            stopping: false,
          },
          isRunning: false,
          backgroundSubagentCount: 0,
          autoFocus: false,
          rootRef: { current: null },
        }),
      );
      h1.flushEffects();
      for (const p of initial9) {
        expect(a1.rich.pathAttach.addAbsPath(p)).toBe(true);
      }
      void a1.rich.pathAttach.addPastedText(taskId, "long-text-x");
      expect(resolvers).toHaveLength(1);
      h1.unmount();

      // 2) 切回挂载全新实例 A2，按回车发起提交（冻结批次 0 并等待 X）
      const sentPayloads: Array<{
        text: string;
        attachments?: string[];
      }> = [];
      const sendA2 = vi.fn(async (p) => {
        sentPayloads.push(p);
        return true;
      });
      const h2 = createHookHarness({ memoCallbacks: true });
      const renderA2 = () =>
        h2.render(() =>
          useConversationComposer({
            kind: "chat",
            task: fakeTask,
            channel: {
              send: sendA2,
              submitting: false,
              stop: vi.fn(async () => {}),
              stopping: false,
            },
            isRunning: false,
            backgroundSubagentCount: 0,
            autoFocus: false,
            rootRef: { current: null },
          }),
        );

      let a2 = renderA2();
      h2.flushEffects();
      expect(a2.rich.pathAttach.paths).toEqual(initial9);
      a2.rich.setValue("带 9 条路径和长文本 X");
      a2 = renderA2();
      a2.composerProps.onSubmit();
      await settle();
      expect(sendA2).toHaveBeenCalledTimes(0);

      // 3) 等待期间给下一条（批次 1）添加路径 Y（走 pickPaths 也按批次 1 计算名额）
      a2 = renderA2();
      vi.mocked(pickNativePaths).mockResolvedValueOnce(["/tmp/r9_next_y.txt"]);
      await a2.rich.pathAttach.pickPaths("file");
      await settle();
      a2 = renderA2();
      expect(a2.rich.pathAttach.paths).toEqual([...initial9, "/tmp/r9_next_y.txt"]);

      // 4) 慢长文本 X 返回：属于批次 0（仅占 9/10 名额），不得被批次 1 的 Y 挤占而中止提交
      resolvers[0]("/tmp/r9_pasted_x.txt");
      await settle();

      expect(sendA2).toHaveBeenCalledTimes(1);
      expect(sentPayloads[0]).toMatchObject({
        text: "带 9 条路径和长文本 X",
        attachments: [...initial9, "/tmp/r9_pasted_x.txt"],
      });

      // 5) 提交重置后，A2 UI 与持久化快照只保留下一条的 Y
      a2 = renderA2();
      expect(a2.rich.pathAttach.paths).toEqual(["/tmp/r9_next_y.txt"]);
      expect(loadAttachmentSnapshot("reply", taskId)?.paths).toEqual(["/tmp/r9_next_y.txt"]);
      h2.unmount();
    } finally {
      clearAttachmentSnapshot("reply", taskId);
      (globalThis as unknown as { window: unknown }).window = origWindow;
      (globalThis as unknown as { document: unknown }).document = origDocument;
    }
  });
});
