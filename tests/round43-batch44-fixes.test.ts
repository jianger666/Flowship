/**
 * 第 43 轮（Batch 44）浏览器上传策略、本地 HTML 只读服务与写盘目录守卫回归测试：
 * - [P1-1] resolveUploadEnv 任务查询抛错时保留 dataRoots；两侧对 dataRoots / allowedUnderData 做 realpath 归并
 * - [P2-1] local-html-server.mjs：darwin 宽目录大小写折叠 + 家目录外隐藏祖先目录降级为单文件模式
 * - [P2-2] local-html-server.mjs：isInsideRoot 放行 ..foo.js 类合法文件名，仍拦截 .. 逃逸
 * - [P3-1] safe-dir.mjs：ensureSafeDir 根目录与大小写不敏感平台边界判定
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { isBroadRoot, isInsideRoot } from "../electron-app/browser/local-html-server.mjs";
import { ensureSafeDir } from "../electron-app/browser/safe-dir.mjs";
import { revalidateUploadFiles, validateUploadFiles } from "../electron-app/browser/upload-guard.mjs";
import { checkUploadPaths, resolveUploadEnv, type UploadPolicyFs } from "@/lib/server/browser/upload-policy";

let tmpDir = "";
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowship-r43-b44-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("Batch 44 [P1-1]：upload-policy & upload-guard 数据目录黑名单与 realpath 归并", () => {
  it("resolveUploadEnv 在 getTask 抛错时仍保留 dataRoots", async () => {
    const customDataRoot = "/tmp/my-custom-flowship-store";
    const env = await resolveUploadEnv("bad-task-id", {
      platform: "darwin",
      tmpdir: "/tmp",
      homedir: "/Users/alice",
      source: {
        getTask: async () => {
          throw new Error("invalid taskId");
        },
        workRepoPaths: () => [],
        worktreesDir: () => "",
        taskDataDir: () => "",
        workspaceDir: () => "",
        dataRoot: () => customDataRoot,
      },
    });
    expect(env.dataRoots).toEqual([customDataRoot]);
    expect(env.allowedRoots).toContain("/tmp");
  });

  it("checkUploadPaths 对 dataRoots 与 allowedUnderData 做 realpath 展开：既防符号链接绕过自定义数据目录，也不误拒本任务豁免目录", async () => {
    // 模拟 macOS /var -> /private/var 的符号链接场景
    const mapReal = (p: string): string => {
      if (p.startsWith("/var/")) return `/private${p}`;
      if (p === "/tmp/leak.txt") return "/private/var/custom-data/tasks/other/secret.txt";
      return p;
    };
    const fakeFs: UploadPolicyFs = {
      realpath: async (p) => mapReal(p),
      stat: async () => ({ isFile: () => true, size: 128 }),
    };

    const env = {
      platform: "darwin",
      allowedRoots: ["/tmp", "/var/custom-data/tasks/t1/uploads"],
      dataRoots: ["/var/custom-data"],
      allowedUnderData: ["/var/custom-data/tasks/t1/uploads"],
    };

    // 1. 符号链接指向自定义数据目录（realpath 为 /private/var/custom-data/...）：必须命中 dataRoots 黑名单被拒
    const blocked = await checkUploadPaths(["/tmp/leak.txt"], env, fakeFs);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.rule).toBe("blacklist");

    // 2. 本任务豁免目录（路径写 /var/...，realpath 后为 /private/var/...）：应正常放行
    const allowed = await checkUploadPaths(["/var/custom-data/tasks/t1/uploads/pic.png"], env, fakeFs);
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.files[0]!.path).toBe("/private/var/custom-data/tasks/t1/uploads/pic.png");
  });

  it("upload-guard 的 validateUploadFiles / revalidateUploadFiles 同样展开 dataRoots 与 allowedUnderData 的 realpath", async () => {
    const mapReal = (p: string): string => {
      if (p.startsWith("/var/")) return `/private${p}`;
      if (p === "/tmp/symlink-to-data.txt") return "/private/var/custom-data/settings.json";
      return p;
    };
    const fakeFs = {
      realpath: async (p: string) => mapReal(p),
      stat: async () => ({ isFile: () => true, size: 64, ino: 101, dev: 1, mtimeMs: 1_700_000_000_000 }),
    };

    const deps = {
      fs: fakeFs,
      platform: "darwin",
      dataRoots: ["/var/custom-data"],
      allowedUnderData: ["/var/custom-data/tasks/t1/uploads"],
    };

    await expect(validateUploadFiles(["/tmp/symlink-to-data.txt"], deps)).rejects.toThrow(/数据目录/);

    const validated = await validateUploadFiles(["/var/custom-data/tasks/t1/uploads/ok.png"], deps);
    expect(validated).toHaveLength(1);
    expect(validated[0]!.path).toBe("/private/var/custom-data/tasks/t1/uploads/ok.png");

    // revalidate 阶段同样识别 realpath 后的 allowedUnderData 豁免
    await expect(revalidateUploadFiles(validated, deps)).resolves.toBeUndefined();
  });
});

describe("Batch 44 [P2-1]：local-html-server.mjs 宽目录大小写折叠与隐藏祖先目录降级", () => {
  it("darwin 下对 Downloads / System / Library/Keychains / Volumes 大小写不敏感判定为宽目录", () => {
    const opts = { path: path.posix, home: "/Users/Alice", tmp: "/private/tmp", platform: "darwin" };
    expect(isBroadRoot("/users/alice/downloads", opts)).toBe(true);
    expect(isBroadRoot("/system/library/assets", opts)).toBe(true);
    expect(isBroadRoot("/library/keychains/sub", opts)).toBe(true);
    expect(isBroadRoot("/volumes/MacintoshHD", opts)).toBe(true);
    // 普通项目目录仍允许 dir 模式
    expect(isBroadRoot("/Users/Alice/Documents/my-site", opts)).toBe(false);
  });

  it("家目录之外的隐藏祖先目录（如 /tmp/work/.git、/opt/app/.ssh）判定为过宽并降级为单文件模式", () => {
    const opts = { path: path.posix, home: "/Users/alice", tmp: "/tmp", platform: "linux" };
    expect(isBroadRoot("/tmp/work/.git", opts)).toBe(true);
    expect(isBroadRoot("/tmp/work/.git/hooks", opts)).toBe(true);
    expect(isBroadRoot("/opt/app/.ssh", opts)).toBe(true);
    expect(isBroadRoot("/opt/app/public", opts)).toBe(false);
  });
});

describe("Batch 44 [P2-2]：local-html-server.mjs isInsideRoot 放行 ..foo.js 且拦截逃逸", () => {
  it("允许根目录内的 ..foo.js / ..bar/index.html，同时拦截 .. 与 ../sibling", () => {
    expect(isInsideRoot("/srv/site", "/srv/site/..foo.js", path.posix)).toBe(true);
    expect(isInsideRoot("/srv/site", "/srv/site/..bar/index.html", path.posix)).toBe(true);
    expect(isInsideRoot("/srv/site", "/srv", path.posix)).toBe(false);
    expect(isInsideRoot("/srv/site", "/srv/site2/a.js", path.posix)).toBe(false);
    expect(isInsideRoot("/srv/site", "/srv/..foo.js", path.posix)).toBe(false);
  });
});

describe("Batch 44 [P3-1]：safe-dir.mjs 根目录与大小写不敏感边界判定", () => {
  it("允许在 darwin 上祖先段大小写不同且位于 root 下的子目录，拒绝逃逸与兄弟前缀", () => {
    const rootDir = path.join(tmpDir, "TaskRoot");
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });

    // 正常子目录
    const normalSub = path.join(rootDir, "browser-traces");
    expect(ensureSafeDir(normalSub, { root: rootDir })).toBe(path.resolve(normalSub));

    // 兄弟目录前缀（TaskRoot2）必须被拒
    const sibling = path.join(tmpDir, "TaskRoot2", "sub");
    expect(() => ensureSafeDir(sibling, { root: rootDir })).toThrow(/不在任务目录之下/);

    // darwin 大小写不敏感：传入不同大小写的 root 祖先段时仍判定为在 root 之内，且返回值保留原样大小写
    if (process.platform === "darwin" || process.platform === "win32") {
      const mixedCaseSub = path.join(tmpDir, "taskroot", "browser-recordings");
      const out = ensureSafeDir(mixedCaseSub, { root: rootDir });
      expect(out).toBe(path.resolve(mixedCaseSub));
      expect(fs.statSync(out).isDirectory()).toBe(true);
    }
  });

  it("root 为文件系统根时不再因 rootR + sep 拼出双斜杠而误拒子目录", () => {
    const fakeLstat = () => ({
      isSymbolicLink: () => false,
      isDirectory: () => true,
      uid: typeof process.getuid === "function" ? process.getuid() : 0,
      mode: 0o40700,
    });
    const fakeFs = {
      lstatSync: fakeLstat,
      mkdirSync: () => undefined,
      chmodSync: () => undefined,
    } as unknown as typeof fs;

    const fsRoot = path.parse(tmpDir).root;
    const target = path.join(fsRoot, "alpha", "beta");
    expect(ensureSafeDir(target, { fs: fakeFs, root: fsRoot })).toBe(path.resolve(target));
  });
});
