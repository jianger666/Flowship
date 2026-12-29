"use client";

/**
 * 「电脑操作（操作这台电脑）」设置节：
 * - 单一总开关「允许 AI 操作这台电脑」（默认关闭，fail-closed）
 * - macOS 权限检测（辅助功能、屏幕录制）与一键直达系统设置
 * - 非桌面端访问时仍保留开关，但明确提示权限检测仅桌面端可用
 */

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/setting-row";
import { Switch } from "@/components/ui/switch";
import type { ComputerPermissionsResult } from "@/types/computer";

interface ComputerSectionProps {
  enabled: boolean;
  onEnabledChange: (next: boolean) => void;
}

const StatusPill = ({ ok, label }: { ok: boolean; label: string }) => (
  <span
    className={
      ok
        ? "inline-flex items-center rounded-full bg-success/12 px-2 py-0.5 text-[11px] font-medium text-success"
        : "inline-flex items-center rounded-full bg-warning/12 px-2 py-0.5 text-[11px] font-medium text-warning"
    }
  >
    {label}
  </span>
);

export const ComputerSection = ({ enabled, onEnabledChange }: ComputerSectionProps) => {
  const [desktop, setDesktop] = useState(false);
  const [loading, setLoading] = useState(false);
  const [perms, setPerms] = useState<ComputerPermissionsResult | null>(null);

  const refreshPermissions = useCallback(async () => {
    const api = window.__computer;
    if (!api) return;
    setLoading(true);
    try {
      const res = await api.checkPermissions();
      setPerms(res);
    } catch (err) {
      toast.error(`权限检测失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const hasApi = typeof window.__computer?.checkPermissions === "function";
    setDesktop(hasApi);
    if (hasApi) {
      void refreshPermissions();
    }
  }, [refreshPermissions]);

  const handleOpenSettings = async (target: "accessibility" | "screenRecording") => {
    const api = window.__computer;
    if (!api) return;
    try {
      await api.openPermissionSettings(target);
    } catch (err) {
      toast.error(`无法打开系统设置：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const isMac = perms?.platform === "darwin";

  return (
    <div className="divide-y divide-border/60">
      <SettingRow
        label="允许 AI 操作这台电脑"
        hint="开启后，AI 可直接操作当前登录桌面上的应用与窗口（默认关闭）。"
        detail="运行期间会在目标窗口外显示悬浮状态条，可随时点击「我来操作 / 停止」接管或中止（急停快捷键 Cmd+Shift+Esc / Ctrl+Shift+Esc），日常动鼠标不会误打断 AI；密码框自动拦截；锁屏时自动暂停并在解锁后等待确认。"
        control={
          <Switch
            checked={enabled}
            onCheckedChange={onEnabledChange}
            aria-label="允许 AI 操作这台电脑"
          />
        }
      />

      {!desktop ? (
        <SettingRow
          label="系统权限检测"
          hint="权限检测与本机桌面操作仅在 Flowship 桌面端可用。"
          control={<StatusPill ok={false} label="仅桌面端" />}
        />
      ) : (
        <>
          {perms === null && loading ? (
            <SettingRow
              label="系统权限检测"
              hint="正在检测系统权限与桌面控制助手状态…"
              control={<StatusPill ok={false} label="检测中" />}
            />
          ) : isMac ? (
            <>
              <SettingRow
                label="辅助功能权限（Accessibility）"
                hint="用于读取窗口控件树以及执行鼠标点击、键盘输入和窗口切换。"
                control={
                  <div className="flex items-center gap-2">
                    <StatusPill
                      ok={perms?.accessibility === true}
                      label={perms?.accessibility ? "已授权" : "未授权"}
                    />
                    {!perms?.accessibility && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleOpenSettings("accessibility")}
                      >
                        去系统设置开启
                      </Button>
                    )}
                  </div>
                }
              />
              <SettingRow
                label="屏幕录制权限（Screen Recording）"
                hint="用于截取应用窗口画面，帮助 AI 识别视觉内容与校验操作结果。"
                control={
                  <div className="flex items-center gap-2">
                    <StatusPill
                      ok={perms?.screenRecording === true}
                      label={perms?.screenRecording ? "已授权" : "未授权"}
                    />
                    {!perms?.screenRecording && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleOpenSettings("screenRecording")}
                      >
                        去系统设置开启
                      </Button>
                    )}
                  </div>
                }
              />
            </>
          ) : (
            <SettingRow
              label="当前平台支持"
              hint={
                perms?.platform === "win32"
                  ? "Windows 桌面控制（UI Automation + SendInput + 急停快捷键监测）已接入，无需单独授辅助功能或录屏权限。"
                  : `当前系统（${perms?.platform ?? "未知"}）暂未接入本机桌面控制助手。`
              }
              control={<StatusPill ok={perms?.helperAvailable === true} label={perms?.helperAvailable ? "已支持" : "未就绪"} />}
            />
          )}

          <SettingRow
            label="桌面控制助手状态"
            hint={
              perms?.helperAvailable
                ? "本地原生助手已就绪。"
                : perms?.error || perms?.message || "尚未检测到已编译的本地原生助手。"
            }
            control={
              <div className="flex items-center gap-2">
                <StatusPill
                  ok={perms?.helperAvailable === true}
                  label={perms?.helperAvailable ? "已就绪" : "不可用"}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loading}
                  onClick={() => void refreshPermissions()}
                >
                  {loading ? "检测中…" : "刷新状态"}
                </Button>
              </div>
            }
          />
        </>
      )}
    </div>
  );
};
