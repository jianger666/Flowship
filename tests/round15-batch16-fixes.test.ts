import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = process.cwd();

const {
  writeEventAndPublishMock,
  readSchedulesMock,
  fetchMyUserKeyMock,
  meegleAuthStatusMock,
  readSettingsFileMock,
  queryWorkitemsByMqlMock,
  fetchWorkitemCommentsMock,
  fetchUserScheduleMock,
} = vi.hoisted(() => ({
  writeEventAndPublishMock: vi.fn(),
  readSchedulesMock: vi.fn(),
  fetchMyUserKeyMock: vi.fn(),
  meegleAuthStatusMock: vi.fn(),
  readSettingsFileMock: vi.fn(),
  queryWorkitemsByMqlMock: vi.fn(),
  fetchWorkitemCommentsMock: vi.fn(),
  fetchUserScheduleMock: vi.fn(),
}));

vi.mock("@/lib/server/task-stream", () => ({
  subscribeAllTaskStreams: vi.fn(() => () => {}),
  writeEventAndPublish: writeEventAndPublishMock,
}));

vi.mock("@/lib/server/schedule-store", () => ({
  readSchedules: readSchedulesMock,
}));

vi.mock("@/lib/server/meegle-cli", () => ({
  fetchMyUserKey: fetchMyUserKeyMock,
  fetchUserSchedule: fetchUserScheduleMock,
  fetchWorkitemComments: fetchWorkitemCommentsMock,
  fetchWorkitemNodes: vi.fn(async () => []),
  meegleAuthStatus: meegleAuthStatusMock,
  MeegleError: class MeegleError extends Error {
    kind = "error" as const;
  },
  queryWorkitemsByMql: queryWorkitemsByMqlMock,
}));

vi.mock("@/lib/server/settings-fs", () => ({
  readSettingsFile: readSettingsFileMock,
}));

import { handleQueueFailedFrame } from "@/lib/server/schedule-queue-loss";
import {
  clearRecentMutation,
  getMrInbox,
  invalidateMrInboxCache,
  markBugMrMergedInCache,
} from "@/lib/server/mr-inbox-scanner";

describe("Round 15 / Batch 16 fixes", () => {
  afterEach(() => {
    vi.clearAllMocks();
    invalidateMrInboxCache();
  });

  it("P2-2: handleQueueFailedFrame 写事件首次抛错时回滚去重 key，二次调用可正常补写", async () => {
    readSchedulesMock.mockResolvedValue([]);
    writeEventAndPublishMock
      .mockRejectedValueOnce(new Error("transient io"))
      .mockResolvedValueOnce({ id: "ev_1" });

    const itemId = `sch_b16_${Date.now()}.1.1`;
    const first = await handleQueueFailedFrame("task-b16", [itemId], "stopped");
    expect(first).toBe(0);

    const second = await handleQueueFailedFrame("task-b16", [itemId], "stopped");
    expect(second).toBe(1);

    // 成功后再次重放应去重跳过
    const third = await handleQueueFailedFrame("task-b16", [itemId], "stopped");
    expect(third).toBe(0);
  });

  it("P2-3 & P3-2: enrichPendingRegressionWithMr 评论失败标 partial 且不写缓存；mrUrl 归一化口径一致", async () => {
    const scheme = "https";
    const rawMrUrl = `${scheme}://GITLAB.EXAMPLE.LOCAL/team/app/-/merge_requests/99/?tab=diffs`;
    const canonicalMrUrl = `${scheme}://gitlab.example.local/team/app/-/merge_requests/99`;

    fetchMyUserKeyMock.mockResolvedValue("u_me");
    meegleAuthStatusMock.mockResolvedValue({ host: "project.example.local" });
    readSettingsFileMock.mockResolvedValue({
      status: "ok",
      settings: { userRole: "qa", repos: [] },
    });
    fetchUserScheduleMock.mockResolvedValue([]);
    queryWorkitemsByMqlMock.mockResolvedValue({
      data: {
        g: [
          {
            moql_field_list: [
              { key: "name", name: "名称", value: { string_value: "回归 Bug" }, value_type: "string_value" },
              { key: "work_item_id", name: "工作项id", value: { long_value: 101 }, value_type: "long_value" },
              {
                key: "work_item_status",
                name: "状态",
                value: { key_label_value_list: [{ key: "RESOLVED", label: "RESOLVED" }] },
                value_type: "key_label_value_list",
              },
            ],
          },
        ],
      },
    });

    // 1) 评论拉取失败 → partial: true，且不缓存（下一次不带 refresh 仍会重扫）
    fetchWorkitemCommentsMock.mockRejectedValueOnce(new Error("comments timeout"));
    const partialRes = await getMrInbox({ refresh: true });
    expect(partialRes.status).toBe("ok");
    if (partialRes.status === "ok") {
      expect(partialRes.partial).toBe(true);
      expect(partialRes.incomplete?.kinds).toContain("comments");
      expect(partialRes.incomplete?.workItemIds).toContain("101");
    }

    // 2) 重扫成功（不传 refresh，说明上一轮 partial 未落缓存）→ 无 gitToken 分支也输出 canonicalUrl
    fetchWorkitemCommentsMock.mockResolvedValueOnce([
      { id: "c1", content: `请看 ${rawMrUrl}`, createdAtMs: 1000 },
    ]);
    const okRes = await getMrInbox();
    expect(okRes.status).toBe("ok");
    if (okRes.status === "ok") {
      expect(okRes.partial).toBeUndefined();
      expect(okRes.pendingRegression[0]?.mrUrl).toBe(canonicalMrUrl);
    }

    // 3) 用带查询参数/大写域名的原始 URL 标记合并，缓存中的 canonicalUrl 也能被剥离
    markBugMrMergedInCache(rawMrUrl);
    const cachedAfterMerge = await getMrInbox();
    expect(cachedAfterMerge.status).toBe("ok");
    if (cachedAfterMerge.status === "ok") {
      expect(cachedAfterMerge.pendingRegression[0]?.mrUrl).toBeUndefined();
    }
    clearRecentMutation(rawMrUrl);
  });

  it("P2-1 & P3-1: ScheduleActions 同步 busyRef 防重入与定时管理页 taskId 编码", async () => {
    const actionsSrc = await fs.readFile(
      path.join(ROOT, "src/components/schedules/schedule-actions.tsx"),
      "utf-8",
    );
    expect(actionsSrc).toContain("const busyRef = useRef(false);");
    expect(actionsSrc).toContain("if (busyRef.current || busy) return;");
    expect(actionsSrc).toContain("busyRef.current = true;");
    expect(actionsSrc).toContain("busyRef.current = false;");

    const pageSrc = await fs.readFile(
      path.join(ROOT, "src/app/schedules/page.tsx"),
      "utf-8",
    );
    expect(pageSrc).toContain("href={`/tasks/${encodeURIComponent(r.taskId)}`}");
    expect(pageSrc).not.toContain("href={`/tasks/${r.taskId}`}");
  });
});
