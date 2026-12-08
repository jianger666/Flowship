"use client";

/**
 * 设置页「数据」卡：把 Flowship 数据导出成一个 zip 搬到另一台电脑、或导入别人导出的包。
 *
 * 导出按范围勾选（服务端算好各范围的体积展示；「设置与账号」含凭据、界面明示）。打包落在
 * 用户「下载」目录（与导出诊断包同一落点习惯），成功 toast 给路径。
 *
 * 导入不是选完立刻替换：上传校验后还要用户确认，确认了也只是解压到待生效目录——
 * 真正替换发生在下次启动（server 启动时换目录，当前数据自动备份）。所以这张卡要展示
 * 「待生效」状态并允许取消；导入已安排后，本卡顶部一直挂着提醒，直到重启生效或取消。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, Download, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CheckboxRow } from "@/components/ui/checkbox-row";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SettingRow } from "@/components/ui/setting-row";
import { useDialog } from "@/hooks/use-dialog";

/** GET /api/system/data-export 返回的范围元信息 */
interface ScopeMeta {
  id: string;
  label: string;
  hint: string;
  defaultChecked: boolean;
  containsSecrets: boolean;
  bytes: number;
  fileCount: number;
}

/** 导入状态（与服务端 DataImportStatus 同形，这份只为渲染） */
interface ImportStatus {
  phase: "idle" | "staged" | "extracting" | "ready" | "error";
  summary?: {
    exportedAt?: string;
    appVersion?: string;
    scopes: string[];
    fileCount: number;
    totalBytes: number;
    zipBytes: number;
    ignoredCount: number;
    /** 文件名在本机不受支持的文件数（确认前就统计出来、解压时跳过） */
    unsupportedNameCount?: number;
    /** 解压时实际跳过的文件数 / 名单（解压完成后写入状态） */
    extractSkippedCount?: number;
    extractSkippedFiles?: string[];
  };
  error?: string;
  extractedBytes?: number;
  lastResult?: { at: string; ok: boolean; backupPath?: string; error?: string };
}

const formatBytes = (n: number): string => {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log10(n) / 3));
  const v = n / 1024 ** i;
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
};

const formatTime = (iso?: string): string => {
  if (!iso) return "未知时间";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "未知时间" : d.toLocaleString("zh-CN", { hour12: false });
};

const scopeLabel = (metas: ScopeMeta[], id: string): string =>
  metas.find((m) => m.id === id)?.label ?? id;

export const DataTransferCard = () => {
  const { confirm } = useDialog();
  // 导入流程的服务端状态（进页拉一次；解压中轮询）
  const [status, setStatus] = useState<ImportStatus | null>(null);
  // 导出框是否打开
  const [exportOpen, setExportOpen] = useState(false);
  // 导出范围的元信息（体积 / 文件数，打开导出框时拉）
  const [scopeMetas, setScopeMetas] = useState<ScopeMeta[] | null>(null);
  // 导出范围的勾选状态（打开框时按默认勾选初始化）
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  // 导出进行中
  const [exporting, setExporting] = useState(false);
  // 导入文件上传中（确认前）
  const [uploading, setUploading] = useState(false);
  // 隐藏的文件选择框（导入用）
  const fileInputRef = useRef<HTMLInputElement>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/system/data-import");
      const data = (await res.json()) as { status?: ImportStatus; error?: string };
      if (res.ok && data.status) setStatus(data.status);
    } catch {
      // 状态拉不到不打扰：这张卡的其它功能（导出）不受影响
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // 解压中：轮询进度直到 ready / error
  useEffect(() => {
    if (status?.phase !== "extracting") return;
    const t = window.setInterval(() => void refreshStatus(), 1500);
    return () => window.clearInterval(t);
  }, [status?.phase, refreshStatus]);

  const openExport = async () => {
    setExportOpen(true);
    if (scopeMetas) return;
    try {
      const res = await fetch("/api/system/data-export");
      const data = (await res.json()) as { scopes?: ScopeMeta[]; error?: string };
      if (!res.ok || !data.scopes) {
        toast.error(`读取数据体积失败：${data.error ?? `HTTP ${res.status}`}`);
        return;
      }
      setScopeMetas(data.scopes);
      setChecked(Object.fromEntries(data.scopes.map((s) => [s.id, s.defaultChecked])));
    } catch (err) {
      toast.error(`读取数据体积失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const startExport = async () => {
    const scopes = (scopeMetas ?? []).filter((s) => checked[s.id]).map((s) => s.id);
    if (scopes.length === 0) {
      toast.error("至少勾选一项要导出的内容");
      return;
    }
    setExporting(true);
    try {
      const res = await fetch("/api/system/data-export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scopes, appVersion: window.__appVersion }),
      });
      const data = (await res.json()) as { path?: string; bytes?: number; error?: string };
      if (!res.ok || !data.path) {
        toast.error(`导出失败：${data.error ?? `HTTP ${res.status}`}`);
        return;
      }
      await navigator.clipboard.writeText(data.path).catch(() => {});
      toast.success(`数据已导出（${formatBytes(data.bytes ?? 0)}，路径已复制）`, {
        description: data.path,
      });
      setExportOpen(false);
    } catch (err) {
      toast.error(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const cancelImport = async () => {
    try {
      const res = await fetch("/api/system/data-import", { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error(`取消失败：${data.error ?? `HTTP ${res.status}`}`);
        return;
      }
      toast.success("已取消待生效的导入");
      await refreshStatus();
    } catch (err) {
      toast.error(`取消失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onImportFile = async (file: File) => {
    setUploading(true);
    try {
      const res = await fetch("/api/system/data-import", { method: "POST", body: file });
      const data = (await res.json()) as {
        summary?: ImportStatus["summary"];
        error?: string;
      };
      if (!res.ok || !data.summary) {
        toast.error(`导入失败：${data.error ?? `HTTP ${res.status}`}`);
        return;
      }
      const s = data.summary;
      const scopeNames = (scopeMetas ?? []).length
        ? s.scopes.map((id) => scopeLabel(scopeMetas ?? [], id)).join("、")
        : s.scopes.join("、");
      const ok = await confirm({
        title: "导入这份数据？",
        description:
          `导出于 ${formatTime(s.exportedAt)}，包含：${scopeNames || "（无）"}，` +
          `共 ${s.fileCount} 个文件、解压后约 ${formatBytes(s.totalBytes)}。` +
          "确认后会先解压待命，退出并重新打开 Flowship 后才真正替换当前数据（替换前自动备份当前数据）。" +
          "任务绑定的仓库路径也会一起换成包里的，路径对不上时需在新电脑上重新选择仓库。" +
          (s.unsupportedNameCount
            ? `另有 ${s.unsupportedNameCount} 个文件名在本机系统不受支持，导入时会跳过它们。`
            : ""),
        confirmLabel: "安排导入",
        destructive: true,
        defaultFocus: "cancel",
      });
      if (!ok) {
        await fetch("/api/system/data-import", { method: "DELETE" }).catch(() => {});
        return;
      }
      const applyRes = await fetch("/api/system/data-import/apply", { method: "POST" });
      if (!applyRes.ok) {
        const d = (await applyRes.json().catch(() => ({}))) as { error?: string };
        toast.error(`安排导入失败：${d.error ?? `HTTP ${applyRes.status}`}`);
        return;
      }
      toast.success("已开始准备导入，解压完成后会提示你重启");
      await refreshStatus();
    } catch (err) {
      toast.error(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const phase = status?.phase;
  const busy = uploading || phase === "extracting";

  return (
    <Card>
      <CardHeader>
        <CardTitle>数据</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="divide-y">
          <SettingRow
            label="导出数据"
            hint="把选中内容打成一个 zip，存到下载目录"
            control={
              <Button type="button" variant="outline" size="sm" onClick={() => void openExport()}>
                <Download />
                导出…
              </Button>
            }
          />
          <SettingRow
            label="导入数据"
            hint="选一份导出的数据包，重启后替换当前数据"
            control={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || phase === "ready"}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? <Loader2 className="animate-spin" /> : <Upload />}
                选择数据包…
              </Button>
            }
          />
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          aria-label="选择要导入的数据包"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void onImportFile(f);
          }}
        />

        {phase === "extracting" && (
          <div role="status" className="mt-4 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            正在解压数据包…{status?.summary ? `（${formatBytes(status.extractedBytes ?? 0)} / ${formatBytes(status.summary.totalBytes)}）` : ""}
          </div>
        )}

        {phase === "ready" && (
          <div
            role="status"
            className="mt-4 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2"
          >
            <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <div className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
              <span className="font-medium text-foreground">有一份数据待生效</span>
              {status?.summary ? `（导出于 ${formatTime(status.summary.exportedAt)}）` : ""}：
              退出并重新打开 Flowship 后完成替换，当前数据会自动备份。
              {status?.summary?.extractSkippedCount ? (
                <span className="block">
                  其中 {status.summary.extractSkippedCount} 个文件因文件名不受本机系统支持已跳过
                  {status.summary.extractSkippedFiles?.length
                    ? `（如 ${status.summary.extractSkippedFiles.slice(0, 3).join("、")}）`
                    : ""}
                  。
                </span>
              ) : null}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => void cancelImport()}
            >
              取消导入
            </Button>
          </div>
        )}

        {phase === "error" && status?.error && (
          <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">导入准备失败：</span>
            {status.error}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ml-2 h-6 px-2"
              onClick={() => void cancelImport()}
            >
              清除
            </Button>
          </div>
        )}

        {status?.lastResult && (
          <div className="mt-4 text-xs leading-relaxed text-muted-foreground">
            {status.lastResult.ok ? (
              <>
                上次导入已于 {formatTime(status.lastResult.at)} 生效
                {status.lastResult.backupPath
                  ? `，导入前的旧数据备份在 ${status.lastResult.backupPath}（只保留最近 2 份）。`
                  : "。"}
              </>
            ) : (
              <>
                上次导入没能生效（{formatTime(status.lastResult.at)}）：
                {status.lastResult.error ?? "未知原因"}，已保留原数据。
              </>
            )}
          </div>
        )}

        <Dialog open={exportOpen} onOpenChange={(open) => !exporting && setExportOpen(open)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>导出数据</DialogTitle>
              <DialogDescription>打包成一个 zip 存到下载目录，拷到另一台电脑用「导入数据」打开。</DialogDescription>
            </DialogHeader>
            {scopeMetas === null ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="animate-spin" />
                正在统计各部分体积…
              </div>
            ) : (
              <div className="space-y-1">
                {scopeMetas.map((s) => (
                  <CheckboxRow
                    key={s.id}
                    checked={checked[s.id] === true}
                    onCheckedChange={(next) => setChecked((prev) => ({ ...prev, [s.id]: next }))}
                    disabled={exporting}
                    className="rounded-md px-2 py-2 hover:bg-muted/50"
                  >
                    <span className="flex min-w-0 flex-1 items-baseline justify-between gap-3">
                      <span className="min-w-0">
                        <span className="block text-sm">{s.label}</span>
                        <span className="block truncate text-xs text-muted-foreground">{s.hint}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatBytes(s.bytes)}
                      </span>
                    </span>
                  </CheckboxRow>
                ))}
                {scopeMetas.some((s) => s.containsSecrets && checked[s.id]) && (
                  <p className="flex items-start gap-1.5 px-2 pt-2 text-xs leading-relaxed text-warning">
                    <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                    「设置与账号」含 API Key 与登录凭据：只给自己的设备，别把这个包发给别人。
                  </p>
                )}
              </div>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={exporting}
                onClick={() => setExportOpen(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                disabled={exporting || scopeMetas === null}
                onClick={() => void startExport()}
              >
                {exporting ? <Loader2 className="animate-spin" /> : <Download />}
                {exporting ? "正在打包…" : "开始导出"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
};
