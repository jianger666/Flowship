/**
 * 第 7 轮审查（Batch 7 / Batch 8）回归测试：
 * - P1 #1: fetchInboundMessageDetail 超时透传与超时后提前止损（不二次入队 as: "user"）
 * - P1 #2: group-shared 产物卡 / 推进选择卡防重表 LRU 上限有界
 * - P2 #4: feishu-cli 状态缓存失效联动清空 lark-api 身份缓存
 * - P2 #5: local-image / uploads / tool-output 响应头补 X-Content-Type-Options: nosniff，
 *          uploads 补 stat 目录拦截（404）与 30MB 体积上限（413）
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-r7-audit-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const {
  __resetBotAppInfoCacheForTest,
  __resetLarkBinCacheForTest,
  __setLarkExecForTest,
  __setLarkRetryBaseForTest,
  fetchInboundMessageDetail,
  getBotAppInfo,
} = await import("@/lib/server/feishu-bridge/lark-api");

const { uninstallFeishuTools } = await import("@/lib/server/feishu-cli");

const {
  __resetGroupAdvancePickForTest,
  __resetGroupArtifactCardDedupForTest,
  claimGroupAdvancePick,
  claimGroupArtifactCard,
} = await import("@/lib/server/feishu-bridge/group-shared");

const { GET: getToolOutput } = await import(
  "@/app/api/tasks/[id]/tool-output/[callId]/route"
);
const { GET: getUpload } = await import(
  "@/app/api/tasks/[id]/uploads/[filename]/route"
);
const { GET: getLocalImage } = await import("@/app/api/local-image/route");

// 最小合法 1x1 PNG 字节
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

beforeEach(() => {
  __resetLarkBinCacheForTest();
  __resetBotAppInfoCacheForTest();
  __setLarkRetryBaseForTest(0);
  __resetGroupArtifactCardDedupForTest();
  __resetGroupAdvancePickForTest();
});

afterEach(() => {
  __setLarkExecForTest(null);
  __resetLarkBinCacheForTest();
  __resetBotAppInfoCacheForTest();
  __setLarkRetryBaseForTest(null);
});

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("P1 #1: fetchInboundMessageDetail 超时透传与提前止损", () => {
  it("as=bot 超时后直接返回 null，不再把 as=user 排入全局队列", async () => {
    const calls: Array<{ args: string[]; timeout: number }> = [];
    __setLarkExecForTest(async (_bin, args, opts) => {
      calls.push({ args, timeout: opts.timeout });
      // 模拟慢请求超过外层 timeoutMs（350ms）
      await new Promise((r) => setTimeout(r, 500));
      throw Object.assign(new Error("killed"), { killed: true, code: null });
    });

    const res = await fetchInboundMessageDetail("om_timeout_1", 350);
    expect(res).toBeNull();
    // 等待后台慢 promise 结束，确认没有触发第二次 as=user 调用
    await new Promise((r) => setTimeout(r, 250));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain("bot");
    expect(calls[0]!.timeout).toBeLessThanOrEqual(350);
  });

  it("as=bot 快速失败时，as=user 透传剩余预算而非默认 30s", async () => {
    const calls: Array<{ as: string; timeout: number }> = [];
    __setLarkExecForTest(async (_bin, args, opts) => {
      const asIdx = args.indexOf("--as");
      const asVal = asIdx >= 0 ? (args[asIdx + 1] ?? "") : "";
      calls.push({ as: asVal, timeout: opts.timeout });
      if (asVal === "bot") {
        throw new Error("no bot permission");
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          data: {
            messages: [
              {
                message_id: "om_ok_2",
                chat_id: "oc_chat_1",
                msg_type: "text",
                content: "hello",
              },
            ],
          },
        }),
        stderr: "",
      };
    });

    const res = await fetchInboundMessageDetail("om_ok_2", 4_000);
    expect(res?.text).toBe("hello");
    expect(calls.map((c) => c.as)).toEqual(["bot", "user"]);
    for (const c of calls) {
      expect(c.timeout).toBeGreaterThan(200);
      expect(c.timeout).toBeLessThanOrEqual(4_000);
    }
  });
});

describe("P1 #2: group-shared 防重表有界 LRU", () => {
  it("产物卡防重表超过 1000 条时淘汰最旧条目", () => {
    expect(claimGroupArtifactCard("t_old", "a_0")).toBe(true);
    expect(claimGroupArtifactCard("t_old", "a_0")).toBe(false);
    for (let i = 1; i <= 1_005; i += 1) {
      expect(claimGroupArtifactCard("t_fill", `a_${i}`)).toBe(true);
    }
    // 最旧的 a_0 已被 LRU 淘汰，可再次占坑
    expect(claimGroupArtifactCard("t_old", "a_0")).toBe(true);
  });

  it("推进选择卡防重表超过 1000 条时淘汰最旧条目", () => {
    expect(claimGroupAdvancePick("pick_0", "方案").ok).toBe(true);
    expect(claimGroupAdvancePick("pick_0", "方案").ok).toBe(false);
    for (let i = 1; i <= 1_005; i += 1) {
      expect(claimGroupAdvancePick(`pick_${i}`, "实现").ok).toBe(true);
    }
    expect(claimGroupAdvancePick("pick_0", "方案").ok).toBe(true);
  });
});

describe("P2 #4: feishu-cli 状态失效联动清空 lark-api 身份缓存", () => {
  it("uninstallFeishuTools 清状态缓存后，getBotAppInfo 重新执行 auth status", async () => {
    let authCalls = 0;
    __setLarkExecForTest(async (_bin, args) => {
      if (args[0] === "auth" && args[1] === "status") {
        authCalls += 1;
        return {
          stdout: JSON.stringify({
            appId: `cli_app_${authCalls}`,
            identities: {
              bot: { available: true },
              user: { available: true, openId: `ou_owner_${authCalls}` },
            },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    const first = await getBotAppInfo();
    const cached = await getBotAppInfo();
    expect(first.ownerOpenId).toBe("ou_owner_1");
    expect(cached.ownerOpenId).toBe("ou_owner_1");
    expect(authCalls).toBe(1);

    // 触发 feishu-cli 的 invalidateStatusCache() → 联动清空 lark-api 身份缓存
    await uninstallFeishuTools();

    const afterReset = await getBotAppInfo();
    expect(afterReset.ownerOpenId).toBe("ou_owner_2");
    expect(authCalls).toBe(2);
  });
});

describe("P2 #5: 文件/图片 API 响应头 nosniff 与 uploads stat 守卫", () => {
  it("tool-output 返回 X-Content-Type-Options: nosniff", async () => {
    const taskId = "t_r7_nosniff_1";
    const dir = path.join(TMP_ROOT, "tasks", taskId, "tool-outputs");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "call_1.txt"), "output body", "utf-8");

    const res = await getToolOutput(new Request("http://local/"), {
      params: Promise.resolve({ id: taskId, callId: "call_1" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("uploads 正常文件带 nosniff，目录返回 404，超过 30MB 返回 413", async () => {
    const taskId = "t_r7_uploads_1";
    const uploadsDir = path.join(TMP_ROOT, "tasks", taskId, "uploads");
    await fs.mkdir(uploadsDir, { recursive: true });

    // 1) 正常图片
    await fs.writeFile(path.join(uploadsDir, "ok.png"), TINY_PNG);
    const okRes = await getUpload(new Request("http://local/"), {
      params: Promise.resolve({ id: taskId, filename: "ok.png" }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // 2) 同名目录 → 404
    await fs.mkdir(path.join(uploadsDir, "subdir.png"), { recursive: true });
    const dirRes = await getUpload(new Request("http://local/"), {
      params: Promise.resolve({ id: taskId, filename: "subdir.png" }),
    });
    expect(dirRes.status).toBe(404);

    // 3) >30MB 稀疏文件 → 413
    const hugePath = path.join(uploadsDir, "huge.png");
    const fh = await fs.open(hugePath, "w");
    try {
      await fh.truncate(31 * 1024 * 1024);
    } finally {
      await fh.close();
    }
    const hugeRes = await getUpload(new Request("http://local/"), {
      params: Promise.resolve({ id: taskId, filename: "huge.png" }),
    });
    expect(hugeRes.status).toBe(413);
  });

  it("local-image 返回 X-Content-Type-Options: nosniff", async () => {
    const imgPath = path.join(TMP_ROOT, "sample.png");
    await fs.writeFile(imgPath, TINY_PNG);

    const res = await getLocalImage(
      new Request(
        `http://local/api/local-image?path=${encodeURIComponent(imgPath)}`,
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
