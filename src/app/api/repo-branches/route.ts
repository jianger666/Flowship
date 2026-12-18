/**
 * /api/repo-branches?path=<绝对路径>
 *
 *   GET → 列该目录的 git 分支候选（本地 + 远端合并去重）、返 RepoBranchList
 *
 * v0.9.11 设置页仓库分支字段 / 测试任务被测分支的下拉数据源。
 *
 * 跟 /api/tasks/[id]/branches 的差异：那边做 checkout（写操作）、路径必须走 task 权威数据防越权；
 * 这边默认只读列 refs（for-each-ref 不改任何状态）、且设置页配仓库时 task 还不存在、
 * 必须按前端传的路径查——本机单用户桌面 app、只读操作接受任意绝对路径可接受。
 * 注意：`refresh=1` 时先跑 `git fetch --prune`，会动 remote-tracking refs（含 prune），
 * 不是纯只读——只是不动工作区文件；调用方节流（见 useRepoBranches / BranchSwitcher 5 分钟窗）。
 */

import { NextResponse } from "next/server";

import { withApiErrorHandler } from "@/lib/server/api-handler";
import { listRepoBranches } from "@/lib/server/git-branches";
import { isAbsolutePathLike } from "@/lib/path-utils";
import { nonLocalPathReason } from "@/lib/unc-path";

export const runtime = "nodejs";

export const GET = withApiErrorHandler(async (req: Request) => {
  const path = new URL(req.url).searchParams.get("path")?.trim() ?? "";
  // 先挡 UNC / 非本机磁盘形态（R12-01）：这个 GET 渲染层一行 `![](/api/repo-branches?path=//host/share)` 就能触发，
  // Windows 上 `git -C <UNC>` 的 cwd / `fs.stat` 会让系统连 SMB 并带 NTLM 凭据。必须在任何 git / fs 调用之前
  const nonLocal = nonLocalPathReason(path);
  if (nonLocal) {
    return NextResponse.json({ error: nonLocal }, { status: 400 });
  }
  // 绝对路径校验走共享跨平台判断（CR-11）：POSIX / Windows 盘符（`D:\...`、`D:/...`）都认——
  // V0.14.x 踩过：只认 `/` 开头、Windows 仓库全部 400、前端把 400 归一成「非 git 仓库」、git 探测压根没执行
  if (!isAbsolutePathLike(path)) {
    return NextResponse.json(
      { error: "path 必须是绝对路径" },
      { status: 400 },
    );
  }
  const result = await listRepoBranches(path, {
    refresh: new URL(req.url).searchParams.get("refresh") === "1",
  });
  return NextResponse.json(result);
}, "repo-branches");
