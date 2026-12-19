"use client";

/**
 * task「跟 AI 说」条的 footer 左侧：提供方 + 模型选择器（粘住的手动覆盖，见 hooks/use-talk-model）。
 *
 * 从 TaskTalkComposer 拆出来的纯展示件：输入条本体现在是 chat / task 共用的 ConversationDock，
 * 这里只是 task 经 `leading` 插槽塞进去的那一块（chat 塞的是 ChatProviderModelPicker，语义不同、改的是对话本身的模型）。
 */

import { memo } from "react";
import { toast } from "sonner";

import { ModelSelect } from "@/components/ui/model-select";
import { Picker } from "@/components/ui/picker";
import { ProviderUsagePopover } from "@/components/ui/provider-usage-popover";
import { Tooltip } from "@/components/ui/tooltip";
import { supportsProviderUsage } from "@/lib/provider-usage";
import { listProviderOptions, resolveTaskProvider } from "@/lib/agent-provider";
import { getSettings } from "@/lib/local-store";
import type { TalkModelState } from "@/hooks/use-talk-model";
import { CURSOR_PROVIDER_ID, type Task } from "@/lib/types";

interface Props {
  task: Task;
  talkModel: TalkModelState;
  /** AI 在忙或本地提交飞行中（见 ComposerView.busy）：不能换提供方 / 模型 */
  busy: boolean;
  /** 主 run 真在跑（只决定拦截文案：「正在运行中」还是「当前步骤运行中」） */
  isRunning: boolean;
  /**
   * 「答完保持连接」挂着等用户说话（见 wait-display 的 isKeepAliveWaitPending）。
   * 这时 run 还活着、`busy` 恒真，但本轮只卡在 wait 上没在干活——
   * 换模型靠 forceModel（本句覆盖）→ 起新 agent 生效（服务端 setTaskModel 无 run 守卫；
   * task 侧没有 chat 那种 modelEquals 懒重启判定），锁着纯属多锁。
   * **提供方不放开**：切提供方要重建会话，服务端会直接拒。
   */
  keepAliveIdle?: boolean;
  /** 本地提交飞行中（ComposerView.submitting）：保活放开模型时也要继续禁 */
  submitting?: boolean;
}

export const TaskTalkLeading = memo(function TaskTalkLeading({
  task,
  talkModel,
  busy,
  isRunning,
  keepAliveIdle = false,
  submitting = false,
}: Props) {
  const {
    pickedModel,
    providerId,
    providerLocked,
    savingProvider,
    models,
    switchProvider,
    changeModel,
    fetchModelsIfEmpty,
  } = talkModel;

  // busy（含流式尾巴 latch isRunning）/ providerLocked 是交集关系：压成一道判，文案按是否真在跑区分。
  // savingProvider（切家中）单独静默返回——连点防抖，不打扰。
  const handleProviderChange = async (nextId: string): Promise<void> => {
    if (!nextId || nextId === providerId || savingProvider) return;
    if (busy || providerLocked) {
      toast.error(
        isRunning || task.runStatus === "running"
          ? "正在运行中，不能切换提供方，等停下来再切"
          : "当前步骤运行中，不能切换提供方，等停下来再切",
      );
      return;
    }
    await switchProvider(nextId);
  };

  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      {/* 收缩契约与 ProviderModelPicker（compact）一致：提供方 96px 不让位、
          模型保底 min-w-32；放不下由 RichInput footer 折行（basis-58 = 两个保底之和） */}
      <Tooltip content="切换提供方（丢精细上下文，只留消息记录 + 磁盘文件 + worktree）">
        <span className="inline-flex w-auto max-w-24 shrink-0">
          <Picker
            value={providerId || CURSOR_PROVIDER_ID}
            onChange={(id) => void handleProviderChange(id)}
            options={listProviderOptions(getSettings(), {
              keepProviderId: providerId,
            })}
            disabled={busy || savingProvider || providerLocked}
            className="h-7 min-w-0 w-auto max-w-24 text-xs"
            wrapperClassName="w-auto min-w-0 max-w-full"
            contentClassName="w-56 min-w-56 max-w-64"
          />
        </span>
      </Tooltip>
      <span className="min-w-32 flex-1">
        <ModelSelect
          models={models}
          selection={pickedModel}
          onChange={changeModel}
          // 保活挂着时放开（换模型靠下一句懒重启生效），但**提交飞行中**仍禁（刚发出去、换模型没意义）
          disabled={(busy && !keepAliveIdle) || savingProvider || submitting}
          variant="compact"
          emptyPlaceholder="选择模型"
          providerId={resolveTaskProvider(task, getSettings())}
          onOpenChange={(open) => {
            if (open) fetchModelsIfEmpty();
          }}
        />
      </span>
      {supportsProviderUsage(providerId) && (
        <ProviderUsagePopover providerId={providerId} />
      )}
    </span>
  );
});
