/**
 * 看门狗与归档反馈对 sonner 行为的几个假设，直接用**真 sonner**钉住（node 里 import 它的状态层，不挂 Toaster、不需要 DOM）。
 * package.json 里 sonner 是 `^2.0.7`：升级后这些语义一变，看门狗会静默失效（卡死的 toast 悄悄回来）、归档 toast 的字段合并又会串，
 * 要在这里先红，而不是等用户再看到「一直不消失」。
 *
 * - 同 id 再次 create（`toast.success(…, { id })` 等）：就地合并成一个**新对象**——看门狗靠对象引用变化识别「被更新过」并重新计时；
 * - `toast.dismiss(id)` 同步生效：`getToasts()` 立刻不含它（看门狗报过的 id 不会每轮重复报、也不会把已关的当活的）；同 id 再 create 又出现；
 * - `getToasts()` 的元素带 `type` / `duration`（看门狗据此跳过 loading / Infinity、按各自的 duration 算）；
 * - 归档反馈：同一任务第二次归档，loading 不继承上一次结果 toast 的「撤销」（库按 key 合并历史里的旧 toast）。
 */
import { toast, type ToastT } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runArchiveWithFeedback, type ArchiveToastApi } from "@/lib/archive-feedback";
import { ARCHIVE_PENDING_TOAST_DELAY_MS, archiveToastId } from "@/lib/worktree-report";

let seq = 0;
const freshId = (): string => `sonner-contract-${++seq}`;

/** 当前还没关掉的那条（库的 `getToasts()` 元素是 `ToastT | ToastToDismiss` 的并集，这里只关心 ToastT 那一面） */
const active = (id: string | number): ToastT | undefined =>
  toast.getToasts().find((t) => t.id === id) as ToastT | undefined;

beforeEach(() => {
  // `toast.dismiss(id)` 在登记完「已关」标记之后还会 requestAnimationFrame 通知 Toaster；node 里没有它，换个空的
  vi.stubGlobal("requestAnimationFrame", () => 0);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sonner 契约（toast 看门狗依赖）", () => {
  it("同 id 再次 create：就地合并成「新对象」（引用变了），列表里仍只有一条", () => {
    const id = freshId();
    toast.loading("进行中", { id });
    const first = active(id);
    expect(first?.type).toBe("loading");

    toast.success("好了", { id });
    const second = active(id);
    expect(second?.type).toBe("success");
    expect(second).not.toBe(first);
    expect(toast.getToasts().filter((t) => t.id === id)).toHaveLength(1);
  });

  it("元素带 type / duration：loading 的 type、自带的 duration、Infinity 都原样可读", () => {
    const loadingId = freshId();
    const timedId = freshId();
    const stickyId = freshId();
    toast.loading("a", { id: loadingId });
    toast.success("b", { id: timedId, duration: 10_000 });
    toast.message("c", { id: stickyId, duration: Infinity });
    expect(active(loadingId)?.type).toBe("loading");
    expect(active(timedId)?.duration).toBe(10_000);
    expect(active(stickyId)?.duration).toBe(Infinity);
  });

  it("dismiss 同步生效：getToasts 立刻不含它（不等动画帧）；同 id 再 create 又出现，不会永远被标成已关", () => {
    const id = freshId();
    toast.success("好了", { id });
    expect(active(id)).toBeDefined();

    toast.dismiss(id);
    expect(active(id)).toBeUndefined();

    toast.success("又来了", { id });
    expect(active(id)).toBeDefined();
  });
});

describe("归档反馈 × 真 sonner：同一任务第二次归档", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 跑一次慢归档：返回 loading 阶段与结果阶段各自在库里的那条 toast */
  const archiveOnce = async (taskId: string) => {
    const toastId = archiveToastId(taskId);
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = runArchiveWithFeedback<void>({
      task: { id: taskId, title: "改文案", mode: "task" },
      activeId: undefined,
      willCleanup: true,
      archive: () => settled,
      onArchived: () => {},
      resultToast: () => ({ kind: "success", message: "已归档「改文案」" }),
      undoAction: () => ({ label: "撤销", onClick: () => {} }),
      onFailed: () => {},
      onSettled: () => {},
      navigate: () => {},
      toast: toast as unknown as ArchiveToastApi,
    });
    await vi.advanceTimersByTimeAsync(ARCHIVE_PENDING_TOAST_DELAY_MS + 1);
    const whileLoading = active(toastId);
    release();
    await run;
    return { whileLoading, afterResult: active(toastId) };
  };

  it("loading 不带上一次结果 toast 的「撤销」（旧闭包在归档进行中不能被点到）；结果 toast 仍带自己的撤销", async () => {
    const taskId = freshId();

    const first = await archiveOnce(taskId);
    expect(first.whileLoading?.type).toBe("loading");
    expect(first.whileLoading?.action).toBeUndefined();
    // loading 阶段带说明（willCleanup: true），结果阶段必须把它清掉——靠 archive-feedback 显式给 `description: undefined`，
    // 否则库按 key 合并会把「正在停止 agent、清理…」留在已完成的结果上（评审 r46 P3-6：之前只钉了 action）
    expect(first.whileLoading?.description).toBeTruthy();
    expect(first.afterResult?.type).toBe("success");
    expect(first.afterResult?.action).toBeDefined();
    expect(first.afterResult?.description).toBeUndefined();

    // 第一条自己消失了（库的历史里还留着它的字段），用户撤销后又归档了同一个任务
    toast.dismiss(archiveToastId(taskId));

    const second = await archiveOnce(taskId);
    expect(second.whileLoading?.type).toBe("loading");
    expect(second.whileLoading?.action).toBeUndefined();
    expect(second.whileLoading?.description).toBeTruthy();
    expect(second.afterResult?.type).toBe("success");
    expect(second.afterResult?.action).toBeDefined();
    expect(second.afterResult?.description).toBeUndefined();
  });
});
