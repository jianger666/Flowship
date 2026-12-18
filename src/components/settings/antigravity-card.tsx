"use client";

/**
 * 「Antigravity CLI（可选）」配置节
 *
 * 100% 可选：不用 Antigravity 的用户无需安装 agy，也不影响 Cursor / 自定义提供方。
 * 交互参考 feishu-cli-card：
 *   - 自动探测本地 agy 安装与 Google 登录态（/api/system/antigravity-cli）
 *   - 一键后台安装（官方 install.sh / install.ps1）+ 2s 轮询进度
 *   - 一键浏览器 OAuth 登录（带可信域名链接兜底与取消按钮）
 *   - 可选自定义 agy 二进制路径 + Antigravity 默认模型选择
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Download,
  Loader2,
  LogIn,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { DefaultModelSection } from "@/components/settings/api-key-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useModels } from "@/hooks/use-models";
import { usePolling } from "@/hooks/use-polling";
import { isImeComposing } from "@/lib/ime";
import {
  ANTIGRAVITY_PROVIDER_ID,
  type ModelSelection,
} from "@/lib/types";

interface AntigravityStatus {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  loggedIn?: boolean;
  authDetail?: string;
}

interface AntigravityInstallState {
  running: boolean;
  log: string[];
  error?: string;
}

interface AntigravityLoginState {
  running: boolean;
  authUrl?: string;
  error?: string;
}

interface AntigravityCliResponse {
  status: AntigravityStatus;
  install: AntigravityInstallState;
  login: AntigravityLoginState | null;
}

export const AntigravitySection = ({
  antigravityPath,
  onPathChange,
  onPathCommit,
  defaultModel,
  onDefaultModelChange,
}: {
  antigravityPath: string;
  onPathChange: (next: string) => void;
  onPathCommit: (next: string) => Promise<boolean> | void;
  defaultModel: ModelSelection;
  onDefaultModelChange: (next: ModelSelection) => void;
}) => {
  const [data, setData] = useState<AntigravityCliResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [manualModelDraft, setManualModelDraft] = useState(defaultModel.id);
  const mountedRef = useRef(true);
  const {
    models,
    loading: modelsLoading,
    error: modelsError,
    fetchModels,
  } = useModels();

  useEffect(() => {
    setManualModelDraft(defaultModel.id);
  }, [defaultModel.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (force = false): Promise<AntigravityCliResponse | null> => {
    try {
      const res = force
        ? await fetch("/api/system/antigravity-cli", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "refresh" }),
          })
        : await fetch("/api/system/antigravity-cli");
      if (!res.ok || !mountedRef.current) return null;
      const json = (await res.json()) as AntigravityCliResponse;
      if (mountedRef.current && json.status) {
        setData(json);
        return json;
      }
    } catch {
      // 静默、下轮再试
    }
    return null;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 安装或登录进行中时每 2s 轮询一次（切后台自动暂停、回前台立即补刷）
  const isPolling = Boolean(data?.install.running || data?.login?.running);
  const pollStatus = useCallback(async () => {
    await refresh();
  }, [refresh]);
  usePolling(pollStatus, { enabled: isPolling, intervalMs: 2000 });

  // 已安装且已登录时拉一次模型列表（读缓存秒出）
  const didAutoPullModels = useRef(false);
  useEffect(() => {
    if (!data?.status.installed || !data?.status.loggedIn) return;
    if (didAutoPullModels.current) return;
    didAutoPullModels.current = true;
    void fetchModels({
      provider: ANTIGRAVITY_PROVIDER_ID,
      apiKey: "",
      antigravityPath,
    });
  }, [data?.status.installed, data?.status.loggedIn, antigravityPath, fetchModels]);

  const callAction = async (
    action: "install" | "cancel-install" | "login" | "cancel-login" | "refresh",
  ): Promise<{ ok: boolean; json?: Record<string, unknown>; error?: string }> => {
    try {
      const res = await fetch("/api/system/antigravity-cli", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!res.ok) {
        return {
          ok: false,
          error:
            typeof json.error === "string" ? json.error : `HTTP ${res.status}`,
        };
      }
      return { ok: true, json };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const handleInstall = async () => {
    setBusy(true);
    try {
      const r = await callAction("install");
      if (!r.ok) {
        toast.error(`安装发起失败：${r.error}`);
      } else if (r.json?.started === false) {
        toast.info("Antigravity CLI 安装已在进行中");
      } else {
        toast.success("已开始安装 Antigravity CLI（后台进行）");
      }
      void refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleCancelInstall = async () => {
    const r = await callAction("cancel-install");
    if (!r.ok) {
      toast.error(`取消安装失败：${r.error}`);
      return;
    }
    if (r.json?.cancelled !== false) toast.info("已取消安装");
    void refresh();
  };

  const handleLogin = async () => {
    setBusy(true);
    try {
      const r = await callAction("login");
      if (!r.ok) {
        toast.error(`登录发起失败：${r.error}`);
        void refresh();
        return;
      }
      toast.success("登录流程已启动，浏览器会自动打开授权页");
      void refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleCancelLogin = async () => {
    const r = await callAction("cancel-login");
    if (!r.ok) {
      toast.error(`取消失败：${r.error}`);
      return;
    }
    if (r.json?.cancelled !== false) toast.info("已取消登录");
    void refresh();
  };

  const handleRefresh = async () => {
    setBusy(true);
    try {
      const latest = await refresh(true);
      if (latest?.status.installed && latest.status.loggedIn) {
        didAutoPullModels.current = true;
        void fetchModels({
          provider: ANTIGRAVITY_PROVIDER_ID,
          apiKey: "",
          antigravityPath,
        });
      } else {
        didAutoPullModels.current = false;
      }
    } finally {
      setBusy(false);
    }
  };

  const commitManualModel = () => {
    const nextId = manualModelDraft.trim();
    if (nextId !== defaultModel.id) {
      onDefaultModelChange({ id: nextId });
    }
  };

  const status = data?.status;
  const install = data?.install;
  const login = data?.login;
  const installing = !!install?.running;
  const installLog = install?.log ?? [];
  const showManualModel =
    !!status?.installed && !modelsLoading && (!!modelsError || models.length === 0);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm">Antigravity CLI（可选）</div>
        <span className="text-xs text-muted-foreground">
          不用可忽略，仅使用 Antigravity 时需要安装并登录
        </span>
      </div>
      <div className="space-y-4 rounded-md border border-border/60 p-4">
        {/* 状态行 + 一键安装 / 登录 */}
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="min-w-28 font-medium">agy CLI</span>
          {!data ? (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          ) : !status?.installed ? (
            <>
              <Badge variant="outline" className="text-muted-foreground">
                未安装
              </Badge>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy || installing}
                onClick={() => void handleInstall()}
              >
                {installing ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Download />
                )}
                一键安装
              </Button>
              {installing && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleCancelInstall()}
                >
                  取消
                </Button>
              )}
            </>
          ) : (
            <>
              <Badge variant="secondary">
                {status.version ? `v${status.version}` : "已安装"}
              </Badge>
              {status.loggedIn ? (
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <CheckCircle2 className="size-3.5 text-success" />
                  已登录{status.authDetail ? `：${status.authDetail}` : ""}
                </span>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <XCircle className="size-3.5 text-warning" />
                    未登录
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy || !!login?.running}
                    onClick={() => void handleLogin()}
                  >
                    {login?.running ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <LogIn />
                    )}
                    浏览器登录
                  </Button>
                  {login?.running && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => void handleCancelLogin()}
                    >
                      取消
                    </Button>
                  )}
                </>
              )}
              {login?.running && login.authUrl && (
                <a
                  href={login.authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-primary underline-offset-2 hover:underline"
                >
                  浏览器没弹？点这里继续授权
                </a>
              )}
              {!status.loggedIn && login?.error && (
                <span className="text-xs text-destructive">{login.error}</span>
              )}
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={() => void handleRefresh()}
            className="ml-auto"
          >
            <RefreshCw className={busy ? "animate-spin" : undefined} />
            刷新状态
          </Button>
        </div>

        {/* 安装日志或报错 */}
        {!install?.error && installLog.length > 0 && (
          <div className="truncate font-mono text-xs text-muted-foreground">
            {installLog[installLog.length - 1]}
          </div>
        )}
        {!installing && install?.error && (
          <div className="text-xs text-destructive">{install.error}</div>
        )}

        {/* 可选自定义路径 */}
        <div className="space-y-1">
          <div className="text-xs text-muted-foreground">
            自定义 agy 路径（可选）
          </div>
          <Input
            type="text"
            value={antigravityPath}
            onChange={(e) => onPathChange(e.target.value)}
            onBlur={(e) => {
              const val = e.target.value;
              void Promise.resolve(onPathCommit(val))
                .then(() => refresh(true))
                .then((latest) => {
                  if (latest?.status.installed && latest.status.loggedIn) {
                    didAutoPullModels.current = true;
                    void fetchModels({
                      provider: ANTIGRAVITY_PROVIDER_ID,
                      apiKey: "",
                      antigravityPath: val,
                    });
                  } else {
                    didAutoPullModels.current = false;
                  }
                });
            }}
            placeholder={
              status?.binaryPath || "留空自动检测 ~/.local/bin/agy 或 PATH"
            }
            className="font-mono text-xs"
            spellCheck={false}
          />
        </div>

        {/* Antigravity 默认模型 */}
        <div className="space-y-2 border-t border-border/60 pt-4">
          <DefaultModelSection
            models={models}
            modelSelection={defaultModel}
            onModelChange={onDefaultModelChange}
            canRefreshModels={!!status?.installed}
            onModelsRefresh={() =>
              void fetchModels(
                {
                  provider: ANTIGRAVITY_PROVIDER_ID,
                  apiKey: "",
                  antigravityPath,
                },
                { manual: true },
              )
            }
            modelsRefreshing={modelsLoading}
            modelsError={modelsError}
            providerId={ANTIGRAVITY_PROVIDER_ID}
            className="py-0 first:pt-0 last:pb-0"
          />
          {showManualModel ? (
            <div>
              <div className="mb-1 text-xs text-muted-foreground">
                手填模型 ID
              </div>
              <Input
                type="text"
                value={manualModelDraft}
                onChange={(e) => setManualModelDraft(e.target.value)}
                onBlur={commitManualModel}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.currentTarget.blur();
                  }
                }}
                placeholder="例如 gemini-2.5-pro"
                className="font-mono text-xs"
                spellCheck={false}
              />
              <div className="mt-1 text-xs text-muted-foreground">
                拉不到模型列表时可以直接填 `agy models` 支持的模型 slug
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
};
