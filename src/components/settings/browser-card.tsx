"use client";

/**
 * 「内置浏览器」设置节（桌面端内置浏览器的 AI 权限开关 + 标签页上限 + 清登录态）。
 *
 * 布局定式同偏好卡：统一设置行（名称 + 一句说明 | 控件）。**每行说明只留一句**，补充说明进名称后面的 ⓘ 气泡
 *（SettingRow 的 `detail`）——这张卡以前每行一大段字，用户点名过「一大串一大串的字」。
 * 全部文案在 `@/lib/browser-settings-copy`（纯数据，契约测试直接断言它）；本文件只管布局和接线。
 * 行序：AI 能做什么（脚本 / 登录态 / 页面权限）→ AI 能看到什么（网络正文 / 你的输入）→ 调试工具 → 浏览器自身（证书 / 标签页）→ 清除。
 * 无桌面壳（浏览器里访问 / pnpm dev:web）时 `window.__browser` 不存在：开关仍可改（只是个设置值），
 * 但「清除浏览器登录数据」不可用，并给出「仅桌面端可用」的提示——不隐藏，免得用户找不到、也搞不清为什么没有。
 *
 * 清除前的确认走 `useDialog().confirm({ destructive: true })`（与面板菜单同一个流程 / 同一份文案，见 clear-data-flow.ts）。
 * 以前这里自己做「点一次变『确认清除』、5 秒内再点才真清」的两步确认：不可逆操作不走统一确认框违反 ui-conventions，
 * 而且 5 秒窗口对读屏 / 键盘用户很不友好（R2-14 ⑤）。
 */

import { useEffect, useState } from "react";
import { toast } from "sonner";

import { clearResultToast, runClearBrowsingData } from "@/components/browser/clear-data-flow";
import { Button } from "@/components/ui/button";
import { IntInput } from "@/components/ui/int-input";
import { Picker } from "@/components/ui/picker";
import { SettingRow } from "@/components/ui/setting-row";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useDialog } from "@/hooks/use-dialog";
import {
  BROWSER_SETTING_COPY as COPY,
  type BrowserSettingCopy,
} from "@/lib/browser-settings-copy";
import {
  BROWSER_KEEP_ALIVE_MAX_ITEMS,
  BROWSER_TAB_SAVER_LABEL,
  BROWSER_TAB_SAVER_MODES,
  formatBrowserKeepAlive,
  normalizeBrowserTabSaver,
  parseBrowserKeepAlive,
  type BrowserTabSaverMode,
} from "@/lib/browser-tab-saver";

/** 文案条目 → SettingRow 的 label / hint / detail（detail 缺省就不出 ⓘ） */
const rowCopy = (c: BrowserSettingCopy) => ({
  label: c.label,
  hint: c.hint,
  detail: c.detail,
});

/**
 * 「始终保持活动」的站点清单：多行文本，**失焦才规整并提交**（编辑中不往上抛，同 IntInput 的做法——否则每敲一个字就存一次盘、
 * 还会把还没敲完的半截主机名当成清单项）。认不出的项 toast 提示后丢掉，输入框回填规整后的结果（用户能看见实际生效的清单）。
 * 比较外部值用「规整文本」而不是数组引用：父级缺省时每次渲染都会传一个新的 `[]`，按引用比会把正在敲的内容反复冲掉。
 */
const KeepAliveField = ({
  value,
  onCommit,
}: {
  value: readonly string[];
  onCommit: (next: string[]) => void;
}) => {
  const external = formatBrowserKeepAlive(value);
  const [text, setText] = useState(external);
  const [seen, setSeen] = useState(external);
  if (seen !== external) {
    setSeen(external);
    setText(external);
  }

  const handleBlur = () => {
    const { list, rejected, truncated } = parseBrowserKeepAlive(text);
    // 两种提示可能同时出现（有认不出的项、合法项也超了上限）：合成一条，别只报其中一种
    const notes: string[] = [];
    if (rejected.length > 0) {
      const shown = rejected.slice(0, 3).join("、");
      const idnHint = rejected.some((r) => /[^ -~]/.test(r)) ? "（中文域名请写成 xn-- 开头的形式）" : "";
      notes.push(`没认出这些站点，已忽略：${shown}${rejected.length > 3 ? " 等" : ""}${idnHint}`);
    }
    if (truncated) notes.push(`最多 ${BROWSER_KEEP_ALIVE_MAX_ITEMS} 个站点，多出的已忽略`);
    if (notes.length > 0) toast.warning(notes.join("；"), { id: "browser-keep-alive-rejected" });
    const next = formatBrowserKeepAlive(list);
    setText(next);
    if (next !== external) onCommit(list);
  };

  return (
    <Textarea
      value={text}
      placeholder="例如：mail.example.com"
      aria-label={COPY.keepAlive.label}
      onChange={(e) => setText(e.target.value)}
      onBlur={handleBlur}
    />
  );
};

interface BrowserSectionProps {
  /** 允许 AI 在页面里执行 JS（browser_evaluate）。默认开 */
  evaluateEnabled: boolean;
  onEvaluateEnabledChange: (next: boolean) => void;
  /** 用户操作记录里带上输入的值（密码框永不记）。默认开 */
  recordInputValues: boolean;
  onRecordInputValuesChange: (next: boolean) => void;
  /** 增强包 E2（契约 §15）：允许 AI 读写登录态（cookie / storage 明文、写入、导入导出）。默认开 */
  storageAccess: boolean;
  onStorageAccessChange: (next: boolean) => void;
  /** 允许 AI 授予 / 拒绝页面权限（定位 / 通知 / 剪贴板读…）。默认开 */
  pagePermissions: boolean;
  onPagePermissionsChange: (next: boolean) => void;
  /** 自动放行真正本机（localhost / *.localhost / 127.0.0.0/8 / ::1；R6-23：不含 *.local）的自签名证书。默认开 */
  trustLoopbackCerts: boolean;
  onTrustLoopbackCertsChange: (next: boolean) => void;
  /** 允许 AI 读取网络请求 / 响应体（已脱敏）。默认开 */
  networkBodyRead: boolean;
  onNetworkBodyReadChange: (next: boolean) => void;
  /** 给 AI 注册「高级调试」工具组（网络规则 / 性能 / 源码 / 调试器 / 录制）。默认开 */
  advancedTools: boolean;
  onAdvancedToolsChange: (next: boolean) => void;
  /** 单个任务同时打开的标签页上限（5–60，缺省 20） */
  maxTabs: number;
  onMaxTabsChange: (next: number) => void;
  /** 闲置标签页回收档位（off / balanced / aggressive，缺省 balanced） */
  tabSaver: BrowserTabSaverMode;
  onTabSaverChange: (next: BrowserTabSaverMode) => void;
  /** 「始终保持活动」的站点（规整后的清单）：命中的标签永不回收 */
  tabSaverKeepAlive: readonly string[];
  onTabSaverKeepAliveChange: (next: string[]) => void;
}

export const BrowserSection = ({
  evaluateEnabled,
  onEvaluateEnabledChange,
  recordInputValues,
  onRecordInputValuesChange,
  storageAccess,
  onStorageAccessChange,
  pagePermissions,
  onPagePermissionsChange,
  trustLoopbackCerts,
  onTrustLoopbackCertsChange,
  networkBodyRead,
  onNetworkBodyReadChange,
  advancedTools,
  onAdvancedToolsChange,
  maxTabs,
  onMaxTabsChange,
  tabSaver,
  onTabSaverChange,
  tabSaverKeepAlive,
  onTabSaverKeepAliveChange,
}: BrowserSectionProps) => {
  // window.__browser 只在客户端挂载后才能读（SSR / 水合阶段当不可用，避免水合不一致）
  const [desktop, setDesktop] = useState(false);
  const [busy, setBusy] = useState(false);
  const { confirm } = useDialog();

  useEffect(() => {
    setDesktop(typeof window.__browser?.clearBrowsingData === "function");
  }, []);

  const handleClear = async () => {
    const api = window.__browser;
    if (!api) return;
    await runClearBrowsingData({
      confirm,
      // busy 只罩住「确认之后的真清除」；确认框是模态的，弹着的时候点不到这个按钮，不需要再防重入
      clear: async () => {
        setBusy(true);
        try {
          // 要把主进程的结果（重新加载了几个标签）原样交回去给 onSuccess 出提示，所以这里 return 而不是丢弃
          return await api.clearBrowsingData();
        } finally {
          setBusy(false);
        }
      },
      onSuccess: (result) => {
        const { level, message } = clearResultToast(result);
        toast[level](message);
      },
      onError: (msg) => toast.error(`清除失败：${msg}`),
    });
  };

  return (
    <div className="divide-y divide-border/60">
      {/* ① AI 能做什么：风险高的放最上面 */}
      <SettingRow
        {...rowCopy(COPY.evaluate)}
        control={
          <Switch
            checked={evaluateEnabled}
            onCheckedChange={onEvaluateEnabledChange}
          />
        }
      />
      <SettingRow
        {...rowCopy(COPY.storage)}
        control={<Switch checked={storageAccess} onCheckedChange={onStorageAccessChange} />}
      />
      <SettingRow
        {...rowCopy(COPY.permissions)}
        control={<Switch checked={pagePermissions} onCheckedChange={onPagePermissionsChange} />}
      />
      {/* ② AI 能看到什么 */}
      <SettingRow
        {...rowCopy(COPY.networkBody)}
        control={<Switch checked={networkBodyRead} onCheckedChange={onNetworkBodyReadChange} />}
      />
      <SettingRow
        {...rowCopy(COPY.recordInput)}
        control={
          <Switch
            checked={recordInputValues}
            onCheckedChange={onRecordInputValuesChange}
          />
        }
      />
      {/* ③ 调试工具 + 浏览器自身 */}
      <SettingRow
        {...rowCopy(COPY.advancedTools)}
        control={<Switch checked={advancedTools} onCheckedChange={onAdvancedToolsChange} />}
      />
      <SettingRow
        {...rowCopy(COPY.loopbackCerts)}
        control={<Switch checked={trustLoopbackCerts} onCheckedChange={onTrustLoopbackCertsChange} />}
      />
      <SettingRow
        {...rowCopy(COPY.maxTabs)}
        control={
          <IntInput
            value={maxTabs}
            min={5}
            max={60}
            fallback={20}
            label="标签页上限"
            aria-label="标签页数量上限"
            className="w-20"
            onCommit={onMaxTabsChange}
          />
        }
      />
      <SettingRow
        {...rowCopy(COPY.tabSaver)}
        control={
          <Picker
            className="w-52"
            value={tabSaver}
            onChange={(v) => onTabSaverChange(normalizeBrowserTabSaver(v))}
            options={BROWSER_TAB_SAVER_MODES.map((id) => ({
              value: id,
              label: BROWSER_TAB_SAVER_LABEL[id],
            }))}
          />
        }
      />
      <SettingRow
        {...rowCopy(COPY.keepAlive)}
        stacked
        control={<KeepAliveField value={tabSaverKeepAlive} onCommit={onTabSaverKeepAliveChange} />}
      />
      {/* ④ 破坏性操作放最后 */}
      <SettingRow
        label={COPY.clearData.label}
        hint={desktop ? COPY.clearData.hint : COPY.clearData.unavailable}
        control={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!desktop || busy}
            onClick={() => void handleClear()}
          >
            {busy ? "清除中…" : "清除"}
          </Button>
        }
      />
    </div>
  );
};
