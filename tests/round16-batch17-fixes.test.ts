import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFetchMyUserKey = vi.fn();
const mockListBugStateRequired = vi.fn();
const mockTransitionBugState = vi.fn();
const mockListBugStateTransitions = vi.fn();
const mockAddWorkitemComment = vi.fn();

const mockInvalidateMrInboxCache = vi.fn();
const mockRemoveBugFromInboxCache = vi.fn();

vi.mock("@/lib/server/meegle-cli", () => ({
  fetchMyUserKey: (...args: unknown[]) => mockFetchMyUserKey(...args),
  listBugStateRequired: (...args: unknown[]) => mockListBugStateRequired(...args),
  transitionBugState: (...args: unknown[]) => mockTransitionBugState(...args),
  listBugStateTransitions: (...args: unknown[]) =>
    mockListBugStateTransitions(...args),
  addWorkitemComment: (...args: unknown[]) => mockAddWorkitemComment(...args),
  MeegleError: class MeegleError extends Error {
    kind: string;
    constructor(message: string, kind = "unknown") {
      super(message);
      this.kind = kind;
    }
  },
}));

vi.mock("@/lib/server/mr-inbox-scanner", () => ({
  invalidateMrInboxCache: (...args: unknown[]) =>
    mockInvalidateMrInboxCache(...args),
  removeBugFromInboxCache: (...args: unknown[]) =>
    mockRemoveBugFromInboxCache(...args),
  removeMrFromInboxCache: vi.fn(),
  markBugMrMergedInCache: vi.fn(),
  clearRecentMutation: vi.fn(),
  collectGitlabHostAllowlist: vi.fn(),
}));

import { POST as bugTransitionPost } from "@/app/api/mr-inbox/bug-transition/route";
import { POST as mergePost } from "@/app/api/mr-inbox/merge/route";
import {
  DELETE as ignoreDelete,
  POST as ignorePost,
} from "@/app/api/mr-inbox/ignore/route";
import { POST as seenPost } from "@/app/api/mr-inbox/seen/route";

const makeJsonReq = (rawBody: string, method = "POST") =>
  new Request("http://localhost/api/mr-inbox/test", {
    method,
    headers: { "Content-Type": "application/json" },
    body: rawBody,
  });

describe("Round 16 / Batch 17 fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchMyUserKey.mockResolvedValue("user-key-1");
    mockListBugStateRequired.mockResolvedValue([]);
    mockTransitionBugState.mockResolvedValue(undefined);
  });

  describe("P2-2: bug-transition RESOLVED invalidates cache instead of removing bug", () => {
    it("calls invalidateMrInboxCache (not removeBugFromInboxCache) when transitioning to RESOLVED", async () => {
      const scheme = "https";
      const bugUrl = `${scheme}://project.feishu.cn/proj/issue/detail/1001`;
      const res = await bugTransitionPost(
        makeJsonReq(
          JSON.stringify({
            action: "transition",
            projectKey: "proj",
            workItemId: "1001",
            bugUrl,
            transitionId: "tr-resolved",
            targetStateKey: "state_resolved",
            targetStateLabel: "RESOLVED",
          }),
        ),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        ok: boolean;
        stillPendingFix: boolean;
      };
      expect(data.ok).toBe(true);
      expect(data.stillPendingFix).toBe(false);
      expect(mockInvalidateMrInboxCache).toHaveBeenCalledTimes(1);
      expect(mockRemoveBugFromInboxCache).not.toHaveBeenCalled();
    });

    it("still calls removeBugFromInboxCache when transitioning to CLOSED", async () => {
      const scheme = "https";
      const bugUrl = `${scheme}://project.feishu.cn/proj/issue/detail/1002`;
      const res = await bugTransitionPost(
        makeJsonReq(
          JSON.stringify({
            action: "transition",
            projectKey: "proj",
            workItemId: "1002",
            bugUrl,
            transitionId: "tr-closed",
            targetStateKey: "state_closed",
            targetStateLabel: "CLOSED",
          }),
        ),
      );
      expect(res.status).toBe(200);
      expect(mockRemoveBugFromInboxCache).toHaveBeenCalledWith(bugUrl);
      expect(mockInvalidateMrInboxCache).not.toHaveBeenCalled();
    });
  });

  describe("P3-1: mr-inbox POST/DELETE routes reject non-object JSON bodies with 400", () => {
    const nonObjectPayloads = ["null", "[]", "123", '"hello"', "true"];

    const handlers: Array<{
      name: string;
      method: string;
      fn: (req: Request) => Promise<Response>;
    }> = [
      { name: "POST /api/mr-inbox/merge", method: "POST", fn: mergePost },
      { name: "POST /api/mr-inbox/ignore", method: "POST", fn: ignorePost },
      { name: "DELETE /api/mr-inbox/ignore", method: "DELETE", fn: ignoreDelete },
      { name: "POST /api/mr-inbox/seen", method: "POST", fn: seenPost },
      {
        name: "POST /api/mr-inbox/bug-transition",
        method: "POST",
        fn: bugTransitionPost,
      },
    ];

    for (const handler of handlers) {
      for (const payload of nonObjectPayloads) {
        it(`${handler.name} returns 400 for ${payload}`, async () => {
          const res = await handler.fn(makeJsonReq(payload, handler.method));
          expect(res.status).toBe(400);
          const data = (await res.json()) as { error?: string };
          expect(data.error).toBe("请求体必须是 JSON 对象");
        });
      }
    }
  });

  describe("P2-1 / P3-2 / P3-3: MrInboxPanel structural contracts", () => {
    const panelPath = path.resolve(
      process.cwd(),
      "src/components/mr-inbox/mr-inbox-panel.tsx",
    );
    const source = readFileSync(panelPath, "utf8");

    it("guards all 5 async handlers with synchronous useRef(false) locks", () => {
      expect(source).toContain("const ignoringRef = useRef(false);");
      expect(source).toContain("const restoringRef = useRef(false);");
      expect(source).toContain("const fixingRef = useRef(false);");
      expect(source).toContain("const busyRef = useRef(false);");
      expect(source).toContain("const markingAllRef = useRef(false);");
      expect(source.match(/<IgnoreButton disabled=\{ignoring\}/g)?.length).toBe(
        3,
      );
    });

    it("encodes hit.id in both task router.push calls", () => {
      expect(source).not.toContain("/tasks/${hit.id}");
      expect(
        source.match(/\/tasks\/\$\{encodeURIComponent\(hit\.id\)\}/g)?.length,
      ).toBe(2);
    });

    it("computes visible directly without stale useMemo", () => {
      expect(source).not.toContain("useMemo");
      expect(source).toContain(
        "inboxGroupsVisibleForRole(getSettings().userRole)",
      );
    });
  });
});
