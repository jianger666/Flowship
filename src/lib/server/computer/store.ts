/**
 * 电脑操作（Computer Use）任务私有存储：
 * - 截图文件：`data/tasks/<taskId>/computer-captures/<captureId>.png`（严格按 taskId 隔离归属）
 * - 脱敏审计日志：`data/tasks/<taskId>/computer-audit.jsonl`（绝不落盘原始键入正文、密码、原始帧）
 */

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { dataRoot } from "../data-root";
import type { ComputerAuditEntry, ComputerCaptureMeta } from "./types";

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const isSafeTaskOrCaptureId = (id: string): boolean => SAFE_ID_RE.test(id);

export const getTaskComputerDir = (taskId: string): string => {
  if (!isSafeTaskOrCaptureId(taskId)) {
    throw new Error(`非法 taskId: ${taskId}`);
  }
  return path.join(dataRoot(), "tasks", taskId);
};

export const getCapturesDir = (taskId: string): string =>
  path.join(getTaskComputerDir(taskId), "computer-captures");

const getCaptureMetaPath = (taskId: string): string =>
  path.join(getCapturesDir(taskId), "index.json");

const getAuditPath = (taskId: string): string =>
  path.join(getTaskComputerDir(taskId), "computer-audit.jsonl");

const atomicWriteJson = async (filePath: string, data: unknown): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await fs.rename(tmp, filePath);
};

export const createCaptureTargetPath = async (
  taskId: string,
): Promise<{ captureId: string; filePath: string; url: string }> => {
  const captureId = `cap_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const dir = getCapturesDir(taskId);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${captureId}.png`);
  const url = `/api/tasks/${encodeURIComponent(taskId)}/computer-captures/${encodeURIComponent(captureId)}`;
  return { captureId, filePath, url };
};

export const saveCaptureMeta = async (meta: ComputerCaptureMeta): Promise<void> => {
  const list = await listCaptureMetas(meta.taskId);
  list.push(meta);
  // 保留最近 100 张索引，避免无限增长
  const trimmed = list.slice(-100);
  await atomicWriteJson(getCaptureMetaPath(meta.taskId), trimmed);
};

export const listCaptureMetas = async (taskId: string): Promise<ComputerCaptureMeta[]> => {
  try {
    const raw = await fs.readFile(getCaptureMetaPath(taskId), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ComputerCaptureMeta[]) : [];
  } catch {
    return [];
  }
};

export const getCaptureMetaById = async (
  taskId: string,
  captureId: string,
): Promise<ComputerCaptureMeta | null> => {
  if (!isSafeTaskOrCaptureId(taskId) || !isSafeTaskOrCaptureId(captureId)) return null;
  const list = await listCaptureMetas(taskId);
  return list.find((c) => c.captureId === captureId) ?? null;
};

/** 严格按 taskId + captureId 校验归属并解析真实 PNG 路径，防止跨任务访问或路径穿越 */
export const resolveOwnedCaptureFile = async (
  taskId: string,
  captureId: string,
): Promise<{ filePath: string; meta: ComputerCaptureMeta } | null> => {
  if (!isSafeTaskOrCaptureId(taskId) || !isSafeTaskOrCaptureId(captureId)) return null;
  const meta = await getCaptureMetaById(taskId, captureId);
  if (!meta || meta.taskId !== taskId) return null;
  const capturesDir = path.resolve(getCapturesDir(taskId));
  const resolved = path.resolve(meta.filePath);
  if (!resolved.startsWith(`${capturesDir}${path.sep}`)) return null;
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) return null;
    return { filePath: resolved, meta };
  } catch {
    return null;
  }
};

export const appendComputerAudit = async (entry: ComputerAuditEntry): Promise<void> => {
  if (!isSafeTaskOrCaptureId(entry.taskId)) return;
  try {
    const filePath = getAuditPath(entry.taskId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    // 只写脱敏摘要，截断避免大文本进入审计日志
    const sanitized: ComputerAuditEntry = {
      ts: entry.ts,
      taskId: entry.taskId,
      runId: entry.runId,
      action: entry.action,
      ...(entry.appName ? { appName: entry.appName.slice(0, 80) } : {}),
      ...(entry.windowTitle ? { windowTitle: entry.windowTitle.slice(0, 120) } : {}),
      ok: entry.ok,
      ...(entry.code ? { code: entry.code } : {}),
      ...(entry.summary ? { summary: entry.summary.slice(0, 200) } : {}),
    };
    await fs.appendFile(filePath, `${JSON.stringify(sanitized)}\n`, "utf8");
  } catch {
    /* 审计写失败不阻断主流程 */
  }
};
