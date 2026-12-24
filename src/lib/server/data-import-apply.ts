/**
 * 数据导入的「启动替换」（设置页「数据」卡安排导入、重启生效的后半程；整体设计见 data-transfer.ts）。
 *
 * 单独成文件的原因：instrumentation 在 server 启动最早期就要 await 它（赶在任何模块读数据目录之前），
 * 这里只能用 Node 内置模块 + data-root，不能把 archiver / unzipper 那些重依赖拖进启动图；
 * instrumentation-node 的 registerNode 同步契约（启动测试钉着）也不用动。
 *
 * 对外状态都落在数据目录同级的 `data-transfer/` 里（不在数据目录内——替换数据时不能把自己的状态换掉）：
 * - `incoming.zip`：用户上传的包；`ready/`：已解压待生效的数据；`pending.json`：待生效标记（解压完成后才写）；
 * - `state.json`：给设置页看的阶段 / 上次生效结果。
 */

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { dataRoot, ensurePrivateDir, hardenPathMode, renameWithRetry } from "./data-root";

/** 数据包内的清单文件名（导入靠它认「这是 Flowship 导出的数据包」） */
export const DATA_PACKAGE_MANIFEST = "flowship-data.json";

/** 导入流程状态（落盘在 data-transfer/state.json，进程重启后仍读得到） */
export interface DataImportStatus {
  phase: "idle" | "staged" | "extracting" | "ready" | "error";
  /** staged / extracting / ready 阶段的包摘要（ImportPackageSummary 在 data-transfer.ts，这里只透传不解析） */
  summary?: unknown;
  error?: string;
  /** 上次启动时导入替换的结果（生效 / 失败都记，好让用户在设置页看得到） */
  lastResult?: { at: string; ok: boolean; backupPath?: string; error?: string };
}

/** 导入工作区：数据目录同级的 data-transfer */
export const dataTransferDir = (): string => path.join(path.dirname(dataRoot()), "data-transfer");
export const incomingZipPath = (): string => path.join(dataTransferDir(), "incoming.zip");
export const readyDir = (): string => path.join(dataTransferDir(), "ready");
export const statePath = (): string => path.join(dataTransferDir(), "state.json");
export const pendingPath = (): string => path.join(dataTransferDir(), "pending.json");

export const pathExists = async (p: string): Promise<boolean> => {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
};

/** 本地时间戳 yyyymmdd-hhmmss（导出文件名 / 备份目录名用） */
export const stamp = (d = new Date()): string => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};

/** 原子写小文件（tmp + rename）：状态 / 标记写一半被杀也不会留下半截 JSON */
export const writeJsonAtomic = async (p: string, value: unknown): Promise<void> => {
  await ensurePrivateDir(path.dirname(p));
  const tmp = `${p}.tmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
    await renameWithRetry(tmp, p);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
};

export const readJsonFile = async <T>(p: string): Promise<T | null> => {
  try {
    return JSON.parse(await fs.readFile(p, "utf8")) as T;
  } catch {
    return null;
  }
};

export const readImportState = async (): Promise<DataImportStatus> =>
  (await readJsonFile<DataImportStatus>(statePath())) ?? { phase: "idle" };

export const writeImportState = async (s: DataImportStatus): Promise<void> => {
  await writeJsonAtomic(statePath(), s);
};

/** 只保留最近 2 份导入前备份（每份可能几十 GB，删旧的是后台活、失败只警告） */
const pruneOldBackups = async (backupRoot: string): Promise<void> => {
  try {
    const names = (await fs.readdir(backupRoot)).filter((n) => n.startsWith("before-import-")).sort();
    for (const name of names.slice(0, Math.max(0, names.length - 2))) {
      await fs.rm(path.join(backupRoot, name), { recursive: true, force: true });
    }
  } catch (err) {
    console.warn("[data-transfer] 清理旧备份失败（不影响导入）:", err instanceof Error ? err.message : err);
  }
};

/**
 * server 启动时调用（instrumentation、赶在任何模块读数据目录之前）：
 * 有待生效标记就替换数据目录——现数据改名去备份、新数据改名就位。只是两次改名，很快。
 * 任何一步失败都保住原数据继续启动（最坏是这次没导入成功，绝不能把 app 卡死在启动期）。
 */
export const applyPendingImportOnBoot = async (): Promise<{ applied: boolean; backupPath?: string }> => {
  const root = dataRoot();
  const parent = path.dirname(root);
  const pending = await readJsonFile<{ createdAt?: string; exportedAt?: string }>(pendingPath());
  const state = await readImportState();
  if (!pending) {
    // 没有待生效安排：若上次解压被进程退出打断，清掉半成品免得占盘
    if (state.phase === "extracting") {
      await fs.rm(readyDir(), { recursive: true, force: true }).catch(() => {});
      await writeImportState({ phase: "idle", lastResult: state.lastResult, error: "上次解压被中断，已取消" });
    }
    return { applied: false };
  }

  const ready = readyDir();
  // 上次启动可能已经换完、还没来得及清标记：新数据目录里有同一份清单就认已生效，只收尾
  const rootManifest = await readJsonFile<{ kind?: string; exportedAt?: string }>(
    path.join(root, DATA_PACKAGE_MANIFEST),
  );
  const hasExportedAt = typeof pending.exportedAt === "string" && pending.exportedAt.length > 0;
  const alreadyApplied =
    hasExportedAt &&
    !(await pathExists(ready)) &&
    rootManifest?.kind === "flowship-data" &&
    rootManifest.exportedAt === pending.exportedAt;
  if (alreadyApplied) {
    await fs.rm(pendingPath(), { force: true }).catch(() => {});
    await fs.rm(incomingZipPath(), { force: true }).catch(() => {});
    await writeImportState({
      phase: "idle",
      lastResult: { at: new Date().toISOString(), ok: true },
    });
    return { applied: true };
  }

  const backupRoot = path.join(parent, "data-backups");
  let backupPath = path.join(backupRoot, `before-import-${stamp()}`);
  if (await pathExists(backupPath)) {
    backupPath = `${backupPath}-${randomBytes(4).toString("hex")}`;
  }
  try {
    if (!(await pathExists(ready))) throw new Error("待导入的数据目录不见了");
    await ensurePrivateDir(backupRoot);
    if (await pathExists(root)) await renameWithRetry(root, backupPath);
    await renameWithRetry(ready, root);
    await hardenPathMode(root, 0o700);
    // 清除导入包内可能夹带的 memory/（本地派生索引与密钥不跨机迁移），并写入导入重置标记避免被误判为全新安装自动开启
    const memDir = path.join(root, "memory");
    await fs.rm(memDir, { recursive: true, force: true }).catch(() => {});
    await ensurePrivateDir(memDir);
    await writeJsonAtomic(path.join(memDir, ".import-reset.json"), {
      importedAt: Date.now(),
    });
  } catch (err) {
    // 换到一半失败：原数据已改名走、新数据没就位 → 把备份搬回来，保住能启动
    try {
      if (!(await pathExists(root)) && (await pathExists(backupPath))) {
        await renameWithRetry(backupPath, root);
      }
    } catch {
      // 恢复也失败只能靠日志了（概率极低：同盘改名）
    }
    const message = err instanceof Error ? err.message : String(err);
    await writeImportState({
      phase: "idle",
      lastResult: { at: new Date().toISOString(), ok: false, error: message },
    });
    await fs.rm(pendingPath(), { force: true }).catch(() => {});
    console.error("[data-transfer] 数据导入生效失败，已保留原数据：", message);
    return { applied: false };
  }

  await fs.rm(pendingPath(), { force: true }).catch(() => {});
  await fs.rm(incomingZipPath(), { force: true }).catch(() => {});
  await writeImportState({
    phase: "idle",
    lastResult: { at: new Date().toISOString(), ok: true, backupPath },
  });
  void pruneOldBackups(path.join(parent, "data-backups"));
  return { applied: true, backupPath };
};
