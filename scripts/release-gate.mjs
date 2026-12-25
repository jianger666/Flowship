#!/usr/bin/env node
/**
 * Flowship 本地发版硬门禁（与 .github/workflows/ci.yml 保持完全一致）：
 *   1. pnpm typecheck
 *   2. pnpm lint
 *   3. pnpm test（全量 vitest，不接受子集过滤）
 *
 * 用法：
 *   node scripts/release-gate.mjs verify            # 跑全量门禁；工作区干净时写入当前 HEAD 验签戳
 *   node scripts/release-gate.mjs tag v1.12.2       # 校验工作区 & whats-new.ts → 跑全量门禁 → 打 tag
 *   node scripts/release-gate.mjs tag v1.12.2 --force
 *   node scripts/release-gate.mjs check-stamp <sha> # 供 .githooks/pre-push 核对验签戳
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const STAMP_PATH = path.join(ROOT, ".git", "flowship-verified-release.json");
const WHATS_NEW_PATH = path.join(ROOT, "src", "lib", "whats-new.ts");
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;

/** 剔除宿主（Electron / Next standalone）可能注入的环境变量，避免污染本地构建与单测 */
function cleanEnv() {
  const env = { ...process.env };
  for (const key of [
    "ELECTRON_RUN_AS_NODE",
    "FLOWSHIP_DATA_DIR",
    "FLOWSHIP_PORT",
    "PORT",
    "HOSTNAME",
    "__NEXT_PRIVATE_STANDALONE_CONFIG",
    "__NEXT_PRIVATE_ORIGIN",
    "NEXT_DEPLOYMENT_ID",
  ]) {
    delete env[key];
  }
  return env;
}

function git(args, { allowFail = false } = {}) {
  const res = spawnSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} 失败: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return { status: res.status ?? 1, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
}

function getHeadSha() {
  return git(["rev-parse", "HEAD"]).stdout;
}

function isWorkingTreeClean() {
  return git(["status", "--porcelain"]).stdout.length === 0;
}

function readStamp() {
  try {
    const raw = fs.readFileSync(STAMP_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.sha === "string") {
      return parsed;
    }
  } catch {
    // 不存在或损坏视为未验证
  }
  return null;
}

function writeStamp(sha) {
  const payload = {
    sha,
    verifiedAt: new Date().toISOString(),
    node: process.version,
    gate: ["pnpm typecheck", "pnpm lint", "pnpm test"],
  };
  fs.writeFileSync(STAMP_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function runPnpmStep(label, args) {
  console.log(`\n[release-gate] >>> ${label}: pnpm ${args.join(" ")}`);
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const res = spawnSync(pnpmCmd, args, {
    cwd: ROOT,
    env: cleanEnv(),
    stdio: "inherit",
  });
  if (res.status !== 0) {
    console.error(`\n[release-gate] ✗ 失败：${label}（exit ${res.status ?? 1}）`);
    process.exit(res.status ?? 1);
  }
  console.log(`[release-gate] ✓ 通过：${label}`);
}

function runFullGate() {
  runPnpmStep("1/3 类型检查", ["typecheck"]);
  runPnpmStep("2/3 ESLint", ["lint"]);
  runPnpmStep("3/3 全量单测", ["test"]);
}

function assertWhatsNewHasVersion(version) {
  if (!fs.existsSync(WHATS_NEW_PATH)) {
    throw new Error(`找不到 ${WHATS_NEW_PATH}`);
  }
  const src = fs.readFileSync(WHATS_NEW_PATH, "utf8");
  const escaped = version.replace(/\./g, "\\.");
  const re = new RegExp(`["']${escaped}["']\\s*:\\s*\\[`);
  if (!re.test(src)) {
    console.error(
      `\n[release-gate] ✗ src/lib/whats-new.ts 尚未包含版本 "${version}" 的更新说明条目。\n` +
        `请先向用户确认本版更新文案并写入 src/lib/whats-new.ts、提交后再执行发版打标。`,
    );
    process.exit(1);
  }
}

function cmdVerify(flags) {
  const noCache = flags.has("--no-cache");
  const head = getHeadSha();
  const clean = isWorkingTreeClean();

  if (!noCache && clean) {
    const stamp = readStamp();
    if (stamp && stamp.sha === head) {
      console.log(
        `[release-gate] ✓ 当前 HEAD (${head.slice(0, 8)}) 已于 ${stamp.verifiedAt} 通过全量门禁，无需重复执行（加 --no-cache 可强制重跑）。`,
      );
      return;
    }
  }

  runFullGate();

  if (clean) {
    writeStamp(head);
    console.log(`\n[release-gate] ✓ 全量门禁通过，已写入 HEAD (${head.slice(0, 8)}) 验签戳。`);
  } else {
    console.log(
      `\n[release-gate] ✓ 全量门禁通过，但工作区存在未提交改动，未写入验签戳；请提交后再打 tag。`,
    );
  }
}

function cmdTag(tag, flags) {
  if (!tag || !TAG_RE.test(tag)) {
    console.error(`[release-gate] ✗ 非法版本号 "${tag || ""}"，格式必须为 vX.Y.Z（例如 v1.12.2）。`);
    process.exit(1);
  }
  const version = tag.match(TAG_RE)[1];
  const force = flags.has("--force") || flags.has("-f");
  const noCache = flags.has("--no-cache");

  if (!isWorkingTreeClean()) {
    console.error(
      `[release-gate] ✗ 工作区有未提交改动，禁止打发版 tag。请先 git commit（或清理工作区）后再运行 pnpm release:tag ${tag}。`,
    );
    process.exit(1);
  }

  assertWhatsNewHasVersion(version);

  const existing = git(["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { allowFail: true });
  if (existing.status === 0 && !force) {
    console.error(
      `[release-gate] ✗ 标签 ${tag} 已存在（指向 ${existing.stdout.slice(0, 8)}）。如需移动标签，请显式传入 --force。`,
    );
    process.exit(1);
  }

  const head = getHeadSha();
  const stamp = !noCache ? readStamp() : null;
  if (stamp && stamp.sha === head) {
    console.log(
      `[release-gate] ✓ 命中当前 HEAD (${head.slice(0, 8)}) 的全量门禁验签戳（${stamp.verifiedAt}）。`,
    );
  } else {
    runFullGate();
    writeStamp(head);
  }

  const tagArgs = force ? ["tag", "-f", tag] : ["tag", tag];
  git(tagArgs);

  const pushTagCmd = force ? `git push -f origin ${tag}` : `git push origin ${tag}`;
  console.log(`\n[release-gate] ✓ 已为 ${head.slice(0, 8)} 打上标签 ${tag}。`);
  console.log(`[release-gate] 下一步推送命令：\n  git push origin main && ${pushTagCmd}`);
}

function cmdCheckStamp(targetSha) {
  if (!targetSha) {
    process.exit(1);
  }
  const stamp = readStamp();
  if (stamp && stamp.sha === targetSha) {
    console.log(
      `[release-gate] ✓ 已命中 commit ${targetSha.slice(0, 8)} 的全量门禁验签戳（${stamp.verifiedAt}）。`,
    );
    process.exit(0);
  }
  process.exit(1);
}

const [, , subcmd, ...rest] = process.argv;
const flags = new Set(rest.filter((a) => a.startsWith("-")));
const positional = rest.filter((a) => !a.startsWith("-"));

switch (subcmd) {
  case "verify":
    cmdVerify(flags);
    break;
  case "tag":
    cmdTag(positional[0], flags);
    break;
  case "check-stamp":
    cmdCheckStamp(positional[0]);
    break;
  default:
    console.error(
      `用法：\n  pnpm release:verify [--no-cache]\n  pnpm release:tag vX.Y.Z [--force] [--no-cache]`,
    );
    process.exit(1);
}
