"use client";

/**
 * 右侧 Sheet（基于 base-ui Dialog 定位成 drawer）
 *
 * 非模态侧栏：默认 `modal={false}` + 不渲染 Backdrop，左侧任务区仍可看/点；
 * `disablePointerDismissal` 默认 true，连点路径切换预览时不误关；Esc / X 仍可关。
 * 想要「点抽屉外面关闭」的调用方自己传 `disablePointerDismissal={false}`（例：子代理详情抽屉）。
 *
 * 为什么不用居中 Dialog：本地文件预览是「边看任务边瞄文件」、占右侧一条；
 * 以后若要换成左侧/全屏，只改 SheetContent 定位即可。
 */

import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

function Sheet({
  modal = false,
  disablePointerDismissal = true,
  ...props
}: DialogPrimitive.Root.Props) {
  return (
    <DialogPrimitive.Root
      data-slot="sheet"
      modal={modal}
      disablePointerDismissal={disablePointerDismissal}
      {...props}
    />
  );
}

function SheetPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({
  className,
  ...props
}: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-x-0 top-14 bottom-0 z-50 bg-black/20 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 supports-backdrop-filter:backdrop-blur-xs",
        className,
      )}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: DialogPrimitive.Popup.Props & { showCloseButton?: boolean }) {
  return (
    <SheetPortal>
      <DialogPrimitive.Popup
        data-slot="sheet-content"
        className={cn(
          // top-14（56px）严格落在 AppHeader / Windows 原生 titleBarOverlay（高 56px）下方：
          // 既避免抽屉顶栏右侧操作键（文件夹 / IDE / 加宽）被 Windows 系统窗口控制按钮遮挡，
          // 也让标题栏与右侧预览抽屉清晰分层，杜绝误点右上角窗口关闭键。
          "fixed top-14 bottom-0 right-0 z-50 flex w-full max-w-lg flex-col border-t border-l border-border bg-background text-foreground shadow-sm duration-200 outline-none data-open:animate-in data-open:slide-in-from-right data-closed:animate-out data-closed:slide-out-to-right *:min-w-0 [-webkit-app-region:no-drag]",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          // 关闭键放左上、紧挨标题（SheetHeader 的 pl-11 给它让位），不放右上：
          // Windows 壳右上角有一条系统画的窗口控制按钮（56px 高 × 138px 宽，画在网页内容之上），
          // 抽屉贴着视口顶边，右上角的叉叉会被它盖住、点击也被它吃掉。
          // 左上角两个平台都没有系统控件，不用按平台分支。
          // top-1 = 与 SheetHeader 第一行（py-2 + 20px 行高）垂直居中对齐。
          <DialogPrimitive.Close
            render={
              <Button
                variant="ghost"
                className="absolute top-1 left-2"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">关闭</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      // pl-11：左边给 SheetContent 里绝对定位的关闭键（left-2 + 28px 宽）留位，标题 / 描述都从它右边起
      className={cn("flex shrink-0 flex-col gap-1 border-b py-2 pr-3 pl-11", className)}
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="sheet-title"
      className={cn("truncate font-medium text-sm", className)}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="sheet-description"
      className={cn("truncate text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

function SheetBody({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-body"
      className={cn("min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-2", className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetOverlay,
  SheetPortal,
  SheetTitle,
};
