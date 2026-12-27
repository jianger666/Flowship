"use client";

/**
 * 全局 confirm / prompt hook + Provider
 *
 * 设计动机：
 *   - 全站禁用 window.{alert, confirm, prompt}——原生弹窗在 dark 主题下白底白字、
 *     带浏览器 chrome 字样、跟 shadcn 风格违和、还会阻塞主线程
 *   - 替代方案：用 base-ui Dialog / AlertDialog 包一个 Promise API、调用方写起来跟
 *     window.confirm 一样顺手（await confirm({...})）、但弹的是 shadcn 风格 modal
 *
 * 使用：
 *   ```ts
 *   const { confirm, prompt } = useDialog();
 *   const ok = await confirm({ title: "删除？", description: "无法撤销", destructive: true });
 *   const name = await prompt({ title: "重命名", defaultValue: "untitled" });
 *   // 带可选勾选：
 *   const r = await confirm({ title: "删除？", checkboxLabel: "同时删除 skill" });
 *   // r === null 取消；r.ok + r.checked
 *   ```
 *
 * 注意：
 *   - 只允许单例：同时只展示一个 confirm 或一个 prompt（栈式不必、调用方自行 await 串行）
 *   - 不允许 Esc / backdrop dismiss、避免用户误关后业务逻辑卡住——必须显式 cancel / confirm
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { CheckboxRow } from "@/components/ui/checkbox-row";
import { Input } from "@/components/ui/input";
import { createCancelSlot } from "@/lib/cancel-slot";
import { isImeComposing } from "@/lib/ime";

// Confirm 配置
export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  // 走 destructive 主题色（红）、适合「删除 / 覆盖」类操作
  destructive?: boolean;
  // 弹窗打开时初始焦点落哪个键（决定回车默认触发谁）。默认 "confirm"：
  // 用户点了某个入口才弹确认、手不在键盘上、焦点放主操作上、看一眼回车即确认更顺手。
  // 重操作（如重启 app 更新）传 "cancel" opt-out、避免回车误触发。
  defaultFocus?: "confirm" | "cancel";
  /** 可选勾选文案；有值时 confirm 返回 { ok, checked } | null（取消为 null） */
  checkboxLabel?: string;
}

/** 带 checkbox 的 confirm 结果（取消 = null） */
export interface ConfirmWithCheckboxResult {
  ok: boolean;
  checked: boolean;
}

// Prompt 配置
export interface PromptOptions {
  title: string;
  description?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  // 内联校验：返非空字符串视为错误信息、提交按钮 disable
  validate?: (value: string) => string;
  // input 自动 trim 再返、默认 true
  trim?: boolean;
}

interface DialogContextValue {
  /** 无 checkbox：返 boolean（取消 false）；有 checkboxLabel：返结果或 null（取消） */
  confirm: {
    (
      opts: ConfirmOptions & { checkboxLabel: string },
    ): Promise<ConfirmWithCheckboxResult | null>;
    (opts: ConfirmOptions): Promise<boolean>;
  };
  prompt: (opts: PromptOptions) => Promise<string | null>;
}

const DialogContext = createContext<DialogContextValue | null>(null);

export const useDialog = (): DialogContextValue => {
  const ctx = useContext(DialogContext);
  if (!ctx) {
    throw new Error("useDialog 必须在 <DialogProvider> 内使用");
  }
  return ctx;
};

/** 允许在测试或无 Provider 环境下静默降级为 null */
export const useOptionalDialog = (): DialogContextValue | null =>
  useContext(DialogContext);

interface DialogProviderProps {
  children: ReactNode;
}

type ConfirmResolve =
  | ((v: boolean) => void)
  | ((v: ConfirmWithCheckboxResult | null) => void);

// confirm / prompt 内部 state、用 union 表示「当前弹什么」
type DialogState =
  | { kind: "none" }
  | {
      kind: "confirm";
      opts: ConfirmOptions;
      resolve: ConfirmResolve;
      withCheckbox: boolean;
    }
  | {
      kind: "prompt";
      opts: PromptOptions;
      resolve: (v: string | null) => void;
    };

export const DialogProvider = ({ children }: DialogProviderProps) => {
  // 当前打开的弹窗描述、resolve 留在 state 里、关闭时调用
  const [state, setState] = useState<DialogState>({ kind: "none" });

  // prompt input 受控值、单独 state 避免 update state 时丢 resolve 引用
  const [promptValue, setPromptValue] = useState("");
  // confirm 可选勾选（每次打开默认不勾）
  const [confirmChecked, setConfirmChecked] = useState(false);

  // confirm 的「确认」键 ref——弹窗打开时把初始焦点落在它上（回车即确认、由 defaultFocus 控制）
  const confirmActionRef = useRef<HTMLButtonElement>(null);

  // 单槽取消登记：新的 confirm / prompt 顶替旧的时，旧的 Promise 用取消语义 resolve
  // （confirm → false / 带勾选 → null、prompt → null），否则调用方的 await 永远 pending；
  // 卸载时同理兜底 resolve 残留的那一个
  const [slot] = useState(createCancelSlot);
  useEffect(() => () => slot.flush(), [slot]);

  const confirm = useCallback(((opts: ConfirmOptions) => {
    const withCheckbox = typeof opts.checkboxLabel === "string" && opts.checkboxLabel.length > 0;
    setConfirmChecked(false);
    if (withCheckbox) {
      return new Promise<ConfirmWithCheckboxResult | null>((resolve) => {
        slot.take(() => resolve(null));
        setState({ kind: "confirm", opts, resolve, withCheckbox: true });
      });
    }
    return new Promise<boolean>((resolve) => {
      slot.take(() => resolve(false));
      setState({ kind: "confirm", opts, resolve, withCheckbox: false });
    });
  }) as DialogContextValue["confirm"], [slot]);

  const prompt = useCallback((opts: PromptOptions) => {
    setPromptValue(opts.defaultValue ?? "");
    return new Promise<string | null>((resolve) => {
      slot.take(() => resolve(null));
      setState({ kind: "prompt", opts, resolve });
    });
  }, [slot]);

  // 关 confirm：无 checkbox → boolean；有 checkbox → 取消 null / 确认 { ok, checked }
  const closeConfirm = (ok: boolean) => {
    if (state.kind !== "confirm") return;
    if (state.withCheckbox) {
      const resolve = state.resolve as (
        v: ConfirmWithCheckboxResult | null,
      ) => void;
      resolve(ok ? { ok: true, checked: confirmChecked } : null);
    } else {
      (state.resolve as (v: boolean) => void)(ok);
    }
    slot.release();
    setState({ kind: "none" });
  };

  // 关 prompt：传 null 表示取消、传字符串表示提交
  const closePrompt = (result: string | null) => {
    if (state.kind !== "prompt") return;
    const final =
      result !== null && (state.opts.trim ?? true) ? result.trim() : result;
    state.resolve(final);
    slot.release();
    setState({ kind: "none" });
  };

  // prompt 当前校验错误（空串 = 无错）
  const promptError =
    state.kind === "prompt"
      ? (state.opts.validate?.(promptValue) ?? "")
      : "";

  const checkboxId = "dialog-confirm-checkbox";

  return (
    <DialogContext.Provider value={{ confirm, prompt }}>
      {children}

      {/* Confirm：基于 AlertDialog（不可 dismiss、必须显式选项） */}
      <AlertDialog
        open={state.kind === "confirm"}
        onOpenChange={(open) => {
          if (!open && state.kind === "confirm") closeConfirm(false);
        }}
      >
        {state.kind === "confirm" && (
          <AlertDialogContent
            initialFocus={
              state.opts.defaultFocus === "cancel" ? undefined : confirmActionRef
            }
          >
            <AlertDialogHeader>
              <AlertDialogTitle>{state.opts.title}</AlertDialogTitle>
              {state.opts.description && (
                // whitespace-pre-line：描述里的 \n 要真换行（批量删除的清单、强删的目录列表都是多行文本），
                // 不加的话换行会被折成空格、清单挤成一行
                // max-h + overflow-y-auto（X5-b）：描述长度由调用方决定，清单很长时描述自己滚、按钮始终在视口里
                <AlertDialogDescription className="max-h-[min(50vh,20rem)] overflow-y-auto whitespace-pre-line">
                  {state.opts.description}
                </AlertDialogDescription>
              )}
            </AlertDialogHeader>
            {state.withCheckbox && state.opts.checkboxLabel && (
              <CheckboxRow
                checkboxId={checkboxId}
                checked={confirmChecked}
                className="text-sm"
                onCheckedChange={setConfirmChecked}
              >
                <span>{state.opts.checkboxLabel}</span>
              </CheckboxRow>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => closeConfirm(false)}>
                {state.opts.cancelLabel ?? "取消"}
              </AlertDialogCancel>
              <AlertDialogAction
                ref={confirmActionRef}
                variant={state.opts.destructive ? "destructive" : "default"}
                onClick={() => closeConfirm(true)}
              >
                {state.opts.confirmLabel ?? "确认"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>

      {/* Prompt：基于 Dialog + Input（带回车提交 / Esc 取消） */}
      <Dialog
        open={state.kind === "prompt"}
        onOpenChange={(open) => {
          if (!open && state.kind === "prompt") closePrompt(null);
        }}
      >
        {state.kind === "prompt" && (
          <DialogContent showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{state.opts.title}</DialogTitle>
              {state.opts.description && (
                <DialogDescription>{state.opts.description}</DialogDescription>
              )}
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Input
                autoFocus
                value={promptValue}
                onChange={(e) => setPromptValue(e.target.value)}
                placeholder={state.opts.placeholder}
                aria-invalid={!!promptError}
                onKeyDown={(e) => {
                  // IME 选词中的 Enter 不是提交
                  if (e.key === "Enter" && !isImeComposing(e) && !promptError) {
                    e.preventDefault();
                    closePrompt(promptValue);
                  }
                }}
              />
              {promptError && (
                <p className="text-xs text-destructive">{promptError}</p>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => closePrompt(null)}>
                {state.opts.cancelLabel ?? "取消"}
              </Button>
              <Button
                onClick={() => closePrompt(promptValue)}
                disabled={!!promptError}
              >
                {state.opts.confirmLabel ?? "确认"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </DialogContext.Provider>
  );
};
