"use client"

import { useEffect } from "react"
import { useTheme } from "next-themes"
import { Toaster as Sonner, toast, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

import { startToastWatchdog } from "@/lib/toast-watchdog"

/** 鼠标正悬停在某条 toast 上（读浏览器真实的 :hover；sonner 自己的 expanded 状态正是会卡住的那个，不能用） */
const toastHovered = () => document.querySelector("[data-sonner-toast]:hover") !== null

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()
  const defaultDuration = props.toastOptions?.duration ?? props.duration

  // sonner 的自动消失会被「悬停 / 交互」状态卡死、toast 一直挂着（原因与实测见 lib/toast-watchdog.ts）：
  // 轮询兜底，给 toast 的寿命一个上限（软限 / 硬限，hidden 的时间不算），到限强制关掉
  useEffect(
    () =>
      startToastWatchdog({
        getToasts: () => toast.getToasts(),
        dismiss: (id) => toast.dismiss(id),
        isHidden: () => document.hidden,
        isHovered: toastHovered,
        defaultDurationMs: defaultDuration,
      }),
    [defaultDuration],
  )

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: "cn-toast",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
