/**
 * 设置页「数据导入 / 导出」（2026-12-08 用户需求：同事想把公司电脑的 Flowship 数据同步到家里电脑）。
 *
 * 数据根目录里什么都有（任务 / 对话 / 设置 / 凭据 / 代码工作区），整目录打包动辄几十 GB、也不该无差别搬，
 * 所以按「范围」导出，每项在导出框里标清体积与用途：
 * - tasks（任务与对话）、settings（设置与账号、含凭据）、capabilities（自定义动作 / 技能 / 规则）默认带；
 * - agent-sessions（AI 续聊上下文）、worktrees（代码工作区）默认不带——前者体积大、后者绑定本机路径。
 * 明确不进包的：config.json.bak*（含明文凭据的备份族，见 diagnostics.ts 的同一条警告）、
 * diagnostics / logs / intent-log / deletion-journal / migrations / workers 等运行产物——靠「只加清单里的路径」天然排除。
 *
 * 导入不直接动正在用的数据目录（server 正在读写、还有内存缓存）：上传 → 校验清单 → 解压到数据目录旁的
 * `data-transfer/ready` → 写待生效标记；下次 server 启动时由 data-import-apply 做替换（现数据自动备份）。
 * 替换只是两次改名、毫秒级完成，不拖慢启动；解压半途退出也不会生效（标记在解压完成后才写）。
 * 跨平台（Mac ↔ Windows 互转）：zip 内路径统一 `/`、导入规整兼容 `\` 与盘符；Mac 上合法但 Windows
 * 不认的文件名在确认框先告知、解压时跳过（单个文件失败不废整包）；脚本类文件保留可执行位。
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import { Open as openZipDirectory } from "unzipper";

import { dataRoot, ensurePrivateDir, hardenPathMode, renameWithRetry, supportsUnixFileMode } from "./data-root";
import {
  DATA_PACKAGE_MANIFEST,
  dataTransferDir,
  incomingZipPath,
  pathExists,
  pendingPath,
  readImportState,
  readyDir,
  stamp,
  writeImportState,
  writeJsonAtomic,
  type DataImportStatus,
} from "./data-import-apply";

export { DATA_PACKAGE_MANIFEST, type DataImportStatus };
export { applyPendingImportOnBoot } from "./data-import-apply";

/** 一个导出范围：dataRoot 下的若干相对路径（文件或目录） */
export interface DataExportScope {
  id: string;
  label: string;
  hint: string;
  defaultChecked: boolean;
  /** 含 API Key / 登录凭据：导出框里要提醒「只给自己的设备、别外发」 */
  containsSecrets?: boolean;
  paths: string[];
}

export const DATA_EXPORT_SCOPES: DataExportScope[] = [
  {
    id: "tasks",
    label: "任务与对话",
    hint: "任务、对话记录、附件与产出文件",
    defaultChecked: true,
    paths: ["tasks"],
  },
  {
    id: "settings",
    label: "设置与账号",
    hint: "含 API Key 与登录凭据，只给自己的设备",
    defaultChecked: true,
    containsSecrets: true,
    // 地址栏输入记忆刻意不进包：它是本机输入过的网址（隐私），且其落盘模块有意与
    // 其它服务端代码隔离（只有它自己能被提及，隔离契约测试钉着）。
    paths: [
      "config.json",
      "company-env.json",
      "mr-inbox-seen.json",
      "presets-installed.json",
      "trusted-git-host.json",
    ],
  },
  {
    id: "capabilities",
    label: "自定义动作 / 技能 / 规则",
    hint: "custom-actions、skills、rules 与团队库",
    defaultChecked: true,
    paths: ["custom-actions", "skills", "rules", "team-library"],
  },
  {
    id: "agent-sessions",
    label: "AI 续聊上下文",
    hint: "不带也能看历史；继续对话时 AI 不记得之前的上下文",
    defaultChecked: false,
    paths: ["pi-sessions", "sdk-agent-store"],
  },
  {
    id: "worktrees",
    label: "代码工作区",
    hint: "通常很大、且绑定本机路径；代码仓库建议用 git 同步",
    defaultChecked: false,
    paths: ["worktrees"],
  },
];

/** 数据包清单（写在 zip 根目录、导入时先读它校验） */
export interface DataPackageManifest {
  kind: "flowship-data";
  version: 1;
  exportedAt: string;
  appVersion?: string;
  scopes: string[];
}

/** 导入包的校验摘要（确认框展示用） */
export interface ImportPackageSummary {
  exportedAt?: string;
  appVersion?: string;
  scopes: string[];
  fileCount: number;
  /** 解压后总字节（清单里记的原始大小） */
  totalBytes: number;
  /** zip 本身的字节 */
  zipBytes: number;
  /** 包里有、但不属于任何范围的文件数（解压时会跳过） */
  ignoredCount: number;
  /** 文件名在本机系统不受支持的条目数（仅 Windows 口径统计、解压时跳过这些） */
  unsupportedNameCount?: number;
  /** 解压时实际跳过的文件数（文件名不受支持 / 写盘失败；解压完成后才有） */
  extractSkippedCount?: number;
  /** 解压时实际跳过的文件（相对路径、最多记 20 条给用户看） */
  extractSkippedFiles?: string[];
}

interface CollectedFile {
  abs: string;
  /** zip 内的相对路径（统一用 /） */
  rel: string;
  bytes: number;
}

const scopeById = (id: string): DataExportScope | undefined =>
  DATA_EXPORT_SCOPES.find((s) => s.id === id);

/** 这类文件不进包：系统噪声 + 原子写临时文件（可能正写一半） */
const skipFileName = (name: string): boolean =>
  name === ".DS_Store" || name.includes(".tmp.");

/**
 * 收集一个目录（或单个文件）下的全部普通文件。不跟随符号链接（withFileTypes 的
 * isFile / isDirectory 对链接都为 false、天然跳过）——工作区里的链接搬到另一台机器多半也是断的。
 */
const collectFiles = async (abs: string, relBase: string): Promise<CollectedFile[]> => {
  const st = await fs.lstat(abs).catch(() => null);
  if (!st) return [];
  if (st.isFile()) {
    return skipFileName(path.basename(abs)) ? [] : [{ abs, rel: relBase, bytes: st.size }];
  }
  if (!st.isDirectory()) return [];
  const out: CollectedFile[] = [];
  const stack: Array<{ dir: string; rel: string }> = [{ dir: abs, rel: relBase }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (skipFileName(e.name)) continue;
      const childAbs = path.join(dir, e.name);
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        stack.push({ dir: childAbs, rel: childRel });
      } else if (e.isFile()) {
        const cst = await fs.lstat(childAbs).catch(() => null);
        if (cst) out.push({ abs: childAbs, rel: childRel, bytes: cst.size });
      }
    }
  }
  return out;
};

const collectScopeFiles = async (root: string, scope: DataExportScope): Promise<CollectedFile[]> => {
  const out: CollectedFile[] = [];
  for (const p of scope.paths) {
    out.push(...(await collectFiles(path.join(root, p), p)));
  }
  return out;
};

/** 各范围的体积与文件数（导出框展示；目录大时要走一遍盘、调用方有 loading 态） */
export const listDataExportScopes = async (): Promise<
  Array<{ scope: DataExportScope; bytes: number; fileCount: number }>
> => {
  const root = dataRoot();
  return Promise.all(
    DATA_EXPORT_SCOPES.map(async (scope) => {
      const files = await collectScopeFiles(root, scope);
      return {
        scope,
        bytes: files.reduce((n, f) => n + f.bytes, 0),
        fileCount: files.length,
      };
    }),
  );
};

/**
 * 把选中的范围流式打包成 zip（落到用户「下载」目录、写不进则回退数据目录同级）。
 * 本机正在运行也没关系：打包期间被改 / 删掉的单个文件记进 skipped 跳过、不让整包失败
 * （拿它做迁移足够；要绝对一致请先别在任务里操作）。
 */
export const exportDataPackage = async (
  scopeIds: string[],
  appVersion?: string,
): Promise<{ path: string; bytes: number; fileCount: number; scopeIds: string[]; skipped: string[] }> => {
  const scopes = DATA_EXPORT_SCOPES.filter((s) => scopeIds.includes(s.id));
  if (scopes.length === 0) throw new Error("至少选择一项要导出的内容");
  const root = dataRoot();

  const files: CollectedFile[] = [];
  for (const scope of scopes) files.push(...(await collectScopeFiles(root, scope)));
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const manifest: DataPackageManifest = {
    kind: "flowship-data",
    version: 1,
    exportedAt: new Date().toISOString(),
    ...(appVersion ? { appVersion } : {}),
    scopes: scopes.map((s) => s.id),
  };

  const includesSecrets = scopes.some((s) => s.containsSecrets);
  const downloads = path.join(os.homedir(), "Downloads");
  const outDir = (await fs.mkdir(downloads, { recursive: true }).then(() => downloads).catch(() => null)) ?? path.dirname(root);
  const fileName = `Flowship数据-${stamp()}.zip`;
  const finalPath = path.join(outDir, fileName);
  // 先写临时名、完成再改名：打包几个 GB 要几分钟，中途被关不能留下一个看起来完整的半截 zip
  const tmpPath = path.join(
    outDir,
    `.${fileName}.tmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
  );

  const skipped: string[] = [];
  let entryCount = 0;
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(
      tmpPath,
      includesSecrets && supportsUnixFileMode() ? { mode: 0o600 } : undefined,
    );
    const archive = new ZipArchive({ zlib: { level: 1 } });
    let failure: Error | null = null;
    let aborted = false;
    const fail = (err: unknown) => {
      const normalized = err instanceof Error ? err : new Error(String(err));
      failure = failure ?? normalized;
      if (aborted) return;
      aborted = true;
      archive.abort();
      output.destroy();
    };
    archive.on("warning", (err: Error & { code?: string }) => {
      // 正在运行的 app 随时可能删掉某个文件（任务清理等）：跳过它继续，别整包失败
      if (err.code === "ENOENT") {
        skipped.push(err.message);
        return;
      }
      fail(err);
    });
    archive.on("error", fail);
    archive.on("entry", () => {
      entryCount += 1;
    });
    output.on("error", fail);
    output.on("close", () => (failure ? reject(failure) : resolve()));
    archive.pipe(output);
    archive.append(JSON.stringify(manifest, null, 2), { name: DATA_PACKAGE_MANIFEST });
    for (const f of files) archive.file(f.abs, { name: f.rel });
    void archive.finalize().catch(fail);
  }).catch(async (err) => {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  });

  await renameWithRetry(tmpPath, finalPath);
  if (includesSecrets) await hardenPathMode(finalPath, 0o600);
  const bytes = (await fs.stat(finalPath)).size;
  return { path: finalPath, bytes, fileCount: entryCount, scopeIds: scopes.map((s) => s.id), skipped };
};

// ───────────────────────── 导入 ─────────────────────────

/** 解压与上传任务的进程内状态（落盘只有阶段，进度走内存；挂 globalThis 防 route 分块出现两份） */
interface TransferJob {
  extracting: boolean;
  uploading: boolean;
  cancelling: boolean;
  extractedBytes: number;
}
const job = (): TransferJob => {
  const g = globalThis as typeof globalThis & { __flowshipDataTransferJob?: TransferJob };
  g.__flowshipDataTransferJob ??= {
    extracting: false,
    uploading: false,
    cancelling: false,
    extractedBytes: 0,
  };
  g.__flowshipDataTransferJob.cancelling ??= false;
  return g.__flowshipDataTransferJob;
};

/**
 * zip 内路径规整：统一成 / 分隔的相对路径；绝对路径 / 带 .. 的返回 null（zip slip 防线，
 * 导入的是用户自己的包也不能例外——包可能经手别人）。
 */
const normalizeZipEntryPath = (p: string): string | null => {
  const norm = p.replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[a-zA-Z]:\//.test(norm)) return null;
  const parts = norm.split("/").filter((x) => x !== "" && x !== ".");
  if (parts.length === 0 || parts.some((x) => x === "..")) return null;
  return parts.join("/");
};

/** 仅允许在能力脚本或工作区目录内恢复可执行位，绝不对顶层配置 JSON 赋 +x */
const EXEC_ALLOWED_TOP_DIRS = new Set(["skills", "custom-actions", "worktrees"]);
const isExecutableAllowedEntry = (rel: string): boolean => {
  const idx = rel.indexOf("/");
  return idx > 0 && EXEC_ALLOWED_TOP_DIRS.has(rel.slice(0, idx));
};

/** 含凭据的顶层配置 JSON 集合：解压后收紧为仅属主可读写的 0o600 */
const SETTINGS_SECRET_FILES = new Set(
  DATA_EXPORT_SCOPES.find((s) => s.id === "settings")?.paths ?? [],
);

const MAX_MANIFEST_BYTES = 1024 * 1024;

const readStreamWithLimit = (stream: Readable, maxBytes: number): Promise<Buffer> =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (err?: Error, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(buf!);
    };
    stream.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error("数据包的清单文件过大，已拒绝导入");
        stream.destroy();
        done(err);
        return;
      }
      chunks.push(buf);
    });
    stream.on("end", () => done(undefined, Buffer.concat(chunks, total)));
    stream.on("error", (err) =>
      done(err instanceof Error ? err : new Error(String(err))),
    );
    stream.on("close", () => {
      if (!settled) done(new Error("读取清单流异常中断"));
    });
  });

/** 只收属于清单声明范围（allowedScopeIds）的条目：单文件范围必须全等、目录范围必须位于该目录下 */
const isAllowedEntry = (rel: string, allowedScopeIds: readonly string[]): boolean => {
  for (const scope of DATA_EXPORT_SCOPES) {
    if (!allowedScopeIds.includes(scope.id)) continue;
    for (const p of scope.paths) {
      if (p.endsWith(".json")) {
        if (rel === p) return true;
      } else if (rel.startsWith(`${p}/`)) {
        return true;
      }
    }
  }
  return false;
};

/** zip 条目是不是符号链接（unix mode 的文件类型位）：解压时跳过，免得在数据目录里埋外链 */
const isSymlinkEntry = (externalFileAttributes: number): boolean =>
  ((externalFileAttributes >>> 16) & 0o170000) === 0o120000;

/**
 * 文件名在 Windows 上是否不受支持（用户 Mac ↔ Windows 互转时最常见的整包失败源）：
 * Mac 上合法的 `:` / `?` 等字符、尾随空格或点、CON / AUX 这类设备名，Windows 都写不下去。
 * 导出端在 Mac 上拦不住（名字在本机合法、且可能是任务附件原名），所以导入端在 Windows
 * 口径下提前数出来告知用户、解压时跳过这些条目，别让一个附件名废掉整包导入。
 */
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const isWindowsUnsupportedEntry = (rel: string): boolean =>
  rel
    .split("/")
    .some(
      (seg) =>
        /[<>:\"|?*\x00-\x1f]/.test(seg) || /[ .]$/.test(seg) || WINDOWS_RESERVED_NAME.test(seg),
    );

/**
 * 校验一个待导入的包：能打开、有清单、路径安全、范围认识。只读中央目录、不解压。
 * 路径不安全是整包拒绝（我们自己导出的包永远不会有）；不属于任何范围的文件只计数、解压时跳过。
 * @param platform 默认当前平台（测试注入 "win32" 在 Mac 上验 Windows 口径的文件名统计）
 */
export const validateImportPackage = async (
  zipPath: string,
  platform: string = process.platform,
): Promise<ImportPackageSummary> => {
  const zipBytes = (await fs.stat(zipPath)).size;
  let directory;
  try {
    directory = await openZipDirectory.file(zipPath);
  } catch {
    throw new Error("打不开这个文件（不是有效的 zip 压缩包）");
  }
  // 第一遍先做全包路径安全检查并定位清单，确保后续范围统计严格基于 manifest.scopes
  let manifestEntry: (typeof directory.files)[number] | undefined;
  const fileEntries: Array<{ rel: string; uncompressedSize: number }> = [];
  for (const entry of directory.files) {
    const rel = normalizeZipEntryPath(entry.path);
    if (rel === null) {
      throw new Error(`压缩包里有不安全的文件路径（${entry.path}），已拒绝导入`);
    }
    if (entry.type !== "File") continue;
    if (rel === DATA_PACKAGE_MANIFEST) {
      manifestEntry = entry;
      continue;
    }
    fileEntries.push({ rel, uncompressedSize: entry.uncompressedSize });
  }
  if (!manifestEntry) throw new Error("这不是 Flowship 导出的数据包（缺少清单文件）");
  let manifestBuf: Buffer;
  try {
    manifestBuf = await readStreamWithLimit(manifestEntry.stream(), MAX_MANIFEST_BYTES);
  } catch (err) {
    if (err instanceof Error && err.message.includes("清单文件过大")) throw err;
    throw new Error("数据包的清单文件已损坏");
  }
  let manifest: DataPackageManifest;
  try {
    manifest = JSON.parse(manifestBuf.toString("utf8")) as DataPackageManifest;
  } catch {
    throw new Error("数据包的清单文件已损坏");
  }
  if (manifest.kind !== "flowship-data" || manifest.version !== 1) {
    throw new Error("这份数据包的版本不受支持");
  }
  const scopes = Array.isArray(manifest.scopes) ? manifest.scopes.filter((s) => typeof s === "string") : [];
  for (const id of scopes) {
    if (!scopeById(id)) throw new Error(`数据包里有不认识的内容范围（${id}），请先升级 Flowship`);
  }
  let fileCount = 0;
  let totalBytes = 0;
  let ignoredCount = 0;
  let unsupportedNameCount = 0;
  for (const entry of fileEntries) {
    fileCount += 1;
    totalBytes += entry.uncompressedSize;
    if (!isAllowedEntry(entry.rel, scopes)) ignoredCount += 1;
    else if (platform === "win32" && isWindowsUnsupportedEntry(entry.rel)) unsupportedNameCount += 1;
  }
  return {
    exportedAt: typeof manifest.exportedAt === "string" ? manifest.exportedAt : undefined,
    appVersion: typeof manifest.appVersion === "string" ? manifest.appVersion : undefined,
    scopes,
    fileCount,
    totalBytes,
    zipBytes,
    ignoredCount,
    ...(unsupportedNameCount > 0 ? { unsupportedNameCount } : {}),
  };
};

/**
 * 接收上传的数据包（流式落盘、不进内存），校验通过后进 staged 阶段等用户确认。
 * 新上传会清掉上一个还没生效的导入安排，避免新旧两份在磁盘上混着。
 */
export const saveImportUpload = async (body: Readable): Promise<ImportPackageSummary> => {
  const j = job();
  if (j.extracting) throw new Error("正在解压上一个数据包，请稍候");
  if (j.uploading) throw new Error("正在上传上一个数据包，请稍候");
  if (j.cancelling) throw new Error("正在取消上一次导入，请稍候");
  j.uploading = true;
  try {
    const dir = dataTransferDir();
    await ensurePrivateDir(dir);
    const prev = await readImportState();
    await fs.rm(incomingZipPath(), { force: true });
    await fs.rm(readyDir(), { recursive: true, force: true });
    await fs.rm(pendingPath(), { force: true });
    const tmpPath = path.join(
      dir,
      `incoming.zip.tmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
    );
    try {
      await pipeline(
        body,
        createWriteStream(tmpPath, supportsUnixFileMode() ? { mode: 0o600 } : undefined),
      );
      await renameWithRetry(tmpPath, incomingZipPath());
      await hardenPathMode(incomingZipPath(), 0o600);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
    try {
      const summary = await validateImportPackage(incomingZipPath());
      await writeImportState({ phase: "staged", summary, lastResult: prev.lastResult });
      return summary;
    } catch (err) {
      await fs.rm(incomingZipPath(), { force: true }).catch(() => {});
      await writeImportState({ phase: "idle", lastResult: prev.lastResult });
      throw err;
    }
  } finally {
    j.uploading = false;
  }
};

/** 当前导入状态（设置页展示 / 轮询）；summary 在落盘状态里是不透明透传，这里还原成摘要类型 */
export const getImportStatus = async (): Promise<{
  phase: DataImportStatus["phase"];
  summary?: ImportPackageSummary;
  error?: string;
  extractedBytes?: number;
  lastResult?: DataImportStatus["lastResult"];
}> => {
  const state = await readImportState();
  const out = {
    phase: state.phase,
    summary: state.summary as ImportPackageSummary | undefined,
    error: state.error,
    lastResult: state.lastResult,
  };
  return job().extracting ? { ...out, extractedBytes: job().extractedBytes } : out;
};

/**
 * 后台解压 staged 的包到 ready；完成后写待生效标记（重启时替换），失败清掉半成品。
 * 单个文件写不下去不废掉整包（跨平台时最常见：Mac 上合法的文件名 Windows 不认、或整条
 * 路径超过 Windows 长度上限）——跳过并记下名字、其余照常，最后在状态里告诉用户跳过了哪些；
 * 只有清单文件写失败才整包失败（来历标记与「已经换过了」的识别都靠它）。
 */
const runExtractJob = async (summary: ImportPackageSummary): Promise<void> => {
  const j = job();
  try {
    await fs.rm(readyDir(), { recursive: true, force: true });
    await ensurePrivateDir(readyDir());
    const directory = await openZipDirectory.file(incomingZipPath());
    const skippedFiles: string[] = [];
    const noteSkipped = (rel: string) => {
      if (skippedFiles.length < 20) skippedFiles.push(rel);
    };
    let skippedCount = 0;
    let done = 0;
    for (const entry of directory.files) {
      if (entry.type !== "File") continue;
      const rel = normalizeZipEntryPath(entry.path);
      if (rel === null) continue; // validate 时已整包拒绝过不安全路径，这里只是兜底
      if (rel !== DATA_PACKAGE_MANIFEST && !isAllowedEntry(rel, summary.scopes)) continue;
      if (isSymlinkEntry(entry.externalFileAttributes)) continue;
      if (process.platform === "win32" && isWindowsUnsupportedEntry(rel)) {
        skippedCount += 1;
        noteSkipped(rel);
        continue;
      }
      const dest = path.join(readyDir(), ...rel.split("/"));
      const isSecretFile = SETTINGS_SECRET_FILES.has(rel);
      try {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await pipeline(
          entry.stream(),
          createWriteStream(dest, isSecretFile && supportsUnixFileMode() ? { mode: 0o600 } : undefined),
        );
      } catch (err) {
        // 半截文件别留（下次启动替换会把整个 ready 当新数据用）
        await fs.rm(dest, { force: true }).catch(() => {});
        if (rel === DATA_PACKAGE_MANIFEST) throw err;
        skippedCount += 1;
        noteSkipped(rel);
        continue;
      }
      if (isSecretFile) {
        await hardenPathMode(dest, 0o600);
      } else if (isExecutableAllowedEntry(rel)) {
        // 仅对技能 / 自定义动作 / 工作区目录保留可执行位，绝不对顶层配置 JSON 赋 +x
        const unixMode = entry.externalFileAttributes >>> 16;
        if (unixMode & 0o111) await fs.chmod(dest, 0o755).catch(() => {});
      }
      done += entry.uncompressedSize;
      j.extractedBytes = done;
    }
    // 清单也放进新数据目录根：留个来历（哪天导的、什么版本），启动替换时还靠它认「已经换过了」
    await writeJsonAtomic(pendingPath(), {
      createdAt: new Date().toISOString(),
      exportedAt: summary.exportedAt,
      scopes: summary.scopes,
    });
    const prev = await readImportState();
    // 先把「在解压」落下来再发终态：否则轮询方可能先看到 phase=ready、
    // 立刻 cancelImport() 却撞上还活着的 extracting flag（CI 上偶发「正在解压，暂时不能取消」）
    j.extracting = false;
    await writeImportState({
      phase: "ready",
      summary:
        skippedCount > 0
          ? { ...summary, extractSkippedCount: skippedCount, extractSkippedFiles: skippedFiles }
          : summary,
      lastResult: prev.lastResult,
    });
  } catch (err) {
    await fs.rm(readyDir(), { recursive: true, force: true }).catch(() => {});
    const prev = await readImportState();
    // 同理：先落 flag 再发 error 终态，别让轮询方看到 error 后还撞上「在解压」
    j.extracting = false;
    await writeImportState({
      phase: "error",
      summary,
      error: err instanceof Error ? err.message : String(err),
      lastResult: prev.lastResult,
    });
  } finally {
    j.extracting = false;
  }
};

/** 用户在确认框点了「安排导入」：开始后台解压（立即返回、进度走状态轮询） */
export const beginImportExtract = async (): Promise<void> => {
  const j = job();
  if (j.extracting) throw new Error("正在解压，请稍候");
  if (j.uploading) throw new Error("正在上传数据包，请稍候");
  if (j.cancelling) throw new Error("正在取消导入，请稍候");
  j.extracting = true;
  j.extractedBytes = 0;
  let summary: ImportPackageSummary;
  try {
    const state = await readImportState();
    const s = state.summary as ImportPackageSummary | undefined;
    if (state.phase !== "staged" || !s) throw new Error("还没有可导入的数据包");
    if (!(await pathExists(incomingZipPath()))) throw new Error("上传的数据包不见了，请重新选择");
    summary = s;
    await writeImportState({ ...state, phase: "extracting", error: undefined });
  } catch (err) {
    j.extracting = false;
    throw err;
  }
  void runExtractJob(summary);
};

/** 取消还没生效的导入（staged / ready 都清；正在上传/解压/取消时不让并发操作，避免和写盘竞态） */
export const cancelImport = async (): Promise<void> => {
  const j = job();
  if (j.extracting) throw new Error("正在解压，暂时不能取消");
  if (j.uploading) throw new Error("正在上传数据包，暂时不能取消");
  if (j.cancelling) throw new Error("正在取消导入，请稍候");
  j.cancelling = true;
  try {
    const prev = await readImportState();
    await fs.rm(incomingZipPath(), { force: true });
    await fs.rm(readyDir(), { recursive: true, force: true });
    await fs.rm(pendingPath(), { force: true });
    await writeImportState({ phase: "idle", lastResult: prev.lastResult });
  } finally {
    j.cancelling = false;
  }
};
