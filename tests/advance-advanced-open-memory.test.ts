/**
 * 推进弹窗「高级选项」折叠区的开合记忆（view-memory）：默认收起、只认 "1"、存储被禁 / 无 localStorage 时不抛。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "flowship:advance-advanced-open";

interface FakeLocal {
  data: Map<string, string>;
  getItem: ReturnType<typeof vi.fn>;
  setItem: ReturnType<typeof vi.fn>;
}

const makeLocal = (opts: { throwOnRead?: boolean; throwOnWrite?: boolean } = {}): FakeLocal => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: vi.fn((k: string) => {
      if (opts.throwOnRead) throw new DOMException("denied", "SecurityError");
      return data.get(k) ?? null;
    }),
    setItem: vi.fn((k: string, v: string) => {
      if (opts.throwOnWrite) throw new DOMException("quota", "QuotaExceededError");
      data.set(k, v);
    }),
  };
};

describe("view-memory：推进弹窗高级区开合", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("没存过 → 收起（默认收起）", async () => {
    vi.stubGlobal("localStorage", makeLocal());
    const vm = await import("@/lib/view-memory");
    expect(vm.loadAdvanceAdvancedOpen()).toBe(false);
  });

  it("展开 / 收起都能存、能读回，key 对齐既有 flowship: 前缀、值 1 / 0", async () => {
    const local = makeLocal();
    vi.stubGlobal("localStorage", local);
    const vm = await import("@/lib/view-memory");
    vm.saveAdvanceAdvancedOpen(true);
    expect(local.data.get(KEY)).toBe("1");
    expect(vm.loadAdvanceAdvancedOpen()).toBe(true);
    vm.saveAdvanceAdvancedOpen(false);
    expect(local.data.get(KEY)).toBe("0");
    expect(vm.loadAdvanceAdvancedOpen()).toBe(false);
  });

  it("只认 \"1\"：脏值（true / yes / 空串 / 数字 2）一律当收起", async () => {
    for (const bad of ["true", "yes", "", "2", "on"]) {
      vi.resetModules();
      const local = makeLocal();
      local.data.set(KEY, bad);
      vi.stubGlobal("localStorage", local);
      const vm = await import("@/lib/view-memory");
      expect(vm.loadAdvanceAdvancedOpen(), JSON.stringify(bad)).toBe(false);
    }
  });

  it("存储被禁 / 配额满：读按收起、写不抛（记忆丢了无妨、不能影响主流程）", async () => {
    vi.stubGlobal("localStorage", makeLocal({ throwOnRead: true, throwOnWrite: true }));
    const vm = await import("@/lib/view-memory");
    expect(vm.loadAdvanceAdvancedOpen()).toBe(false);
    expect(() => vm.saveAdvanceAdvancedOpen(true)).not.toThrow();
  });

  it("没有 localStorage（SSR 首渲）：读收起、写不抛", async () => {
    const vm = await import("@/lib/view-memory");
    expect(vm.loadAdvanceAdvancedOpen()).toBe(false);
    expect(() => vm.saveAdvanceAdvancedOpen(true)).not.toThrow();
  });
});
