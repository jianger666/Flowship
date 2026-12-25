"use client";

/**
 * useTalkModel：task「跟 AI 说」条的模型 / 提供方选择状态（粘住的手动覆盖）。
 *
 * 从 TaskTalkComposer 里拆出来：它的值要在两处用——输入条左侧的选择器（展示）、发送通道（forceModel），
 * 两者分属不同组件，状态只能住在它们共同的容器。chat 的选择器（ChatProviderModelPicker）语义不同
 * （改的是对话本身的模型，PATCH 到 task），所以不在这里；本 hook 只管 task 的「单条提问覆盖」。
 *
 * 粘住语义：用户手动选了 Gemini 就一直是 Gemini，直到用户再手动切、切提供方、或推进链变了才跟上。
 * one-shot 问答不进 action 链、不改 action.agentModel，所以不能像以前那样发完就重置回会话模型——否则每发一条都要重选一次。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useModels } from "@/hooks/use-models";
import { useProviderSwitch } from "@/hooks/use-provider-switch";
import {
  getModelCredsForProvider,
  hasModelCredsForProvider,
  isProviderSwitchLocked,
  resolveTaskProvider,
  resolveTaskProviderForPicker,
} from "@/lib/agent-provider";
import { getSettings } from "@/lib/local-store";
import {
  modelSelectionKey,
  resolveSessionModel,
  talkForceModel,
} from "@/lib/task-model";
import {
  clearTalkOverride,
  loadTalkOverride,
  saveTalkOverride,
} from "@/lib/talk-model-override";
import { setTaskModel } from "@/lib/task-store";
import type { ModelSelection, Task } from "@/lib/types";

export interface UseTalkModelOptions {
  /** 页面 task 可能还没加载（容器的 hooks 要在早返回之前）；null 时整个 hook 空转 */
  task: Task | null;
  onTaskUpdate: (next: Task) => void;
}

export interface TalkModelState {
  /** 展示模型：手动覆盖优先，否则跟当前推进实际在用的模型 */
  pickedModel: ModelSelection;
  /** 发送时要强制的模型：选的和会话相同就不传（服务端见 forceModel 会不续活会话） */
  getForceModel: () => ModelSelection | undefined;
  providerId: string;
  providerLocked: boolean;
  savingProvider: boolean;
  models: ReturnType<typeof useModels>["models"];
  /** 切提供方（已含「有会话锚点先确认」）；跑着不能切的拦截由调用方先做 */
  switchProvider: (nextId: string) => Promise<unknown>;
  changeModel: (next: ModelSelection) => void;
  /** 打开模型下拉时：凭据齐了但列表还空就拉一次 */
  fetchModelsIfEmpty: () => void;
}

const EMPTY_MODEL: ModelSelection = { id: "" };

export const useTalkModel = ({
  task,
  onTaskUpdate,
}: UseTalkModelOptions): TalkModelState => {
  const taskId = task?.id ?? "";
  const taskRef = useRef(task);
  taskRef.current = task;

  // 展示模型：用户手动覆盖优先（粘住），否则跟当前推进实际在用的模型（最近 action.agentModel → task.model）。
  // action 链任何变化（新 action / 唤醒改模型，含同模型的新 action，上下文变了就跟新会话）或切提供方才清掉覆盖；
  // 单纯问答（one-shot，不改 actions、不改提供方）不清——不然每条都要重选。
  const [overrideModel, setOverrideModel] = useState<ModelSelection | null>(() =>
    taskId ? loadTalkOverride(taskId) : null,
  );
  const sessionModel = (task ? resolveSessionModel(task) : undefined) ?? EMPTY_MODEL;
  const pickedModel = overrideModel ?? sessionModel;

  // 输入条换提供方（跟推进弹窗、对话同一套 hook：有锚点先确认、清覆盖、toast）。
  // 切完把本地覆盖也清掉（只清 storage 不够，state 里还留着旧家的 id）。
  const onTaskUpdateRef = useRef(onTaskUpdate);
  onTaskUpdateRef.current = onTaskUpdate;
  const modelSaveSeqRef = useRef(0);
  const inFlightModelSavesRef = useRef(0);
  const { switchProvider: rawSwitchProvider, saving: savingProvider } = useProviderSwitch({
    taskId,
    sessionAgentId: task?.sessionAgentId,
    onSwitched: (latest) => {
      modelSaveSeqRef.current += 1;
      setOverrideModel(null);
      onTaskUpdateRef.current(latest);
    },
  });
  const switchProvider = useCallback(
    (nextId: string): Promise<unknown> => {
      // 发起切提供方前即作废在途 setTaskModel 回调，避免旧提供方迟到响应盖回前端状态
      modelSaveSeqRef.current += 1;
      return rawSwitchProvider(nextId);
    },
    [rawSwitchProvider],
  );
  const providerId = task ? resolveTaskProviderForPicker(task, getSettings()) : "";
  const providerIdRef = useRef(providerId);
  providerIdRef.current = providerId;
  const providerLocked = task ? isProviderSwitchLocked(task) : false;

  const savingProviderRef = useRef(savingProvider);
  savingProviderRef.current = savingProvider;
  const changeModel = useCallback(
    (next: ModelSelection): void => {
      const t = taskRef.current;
      if (!t) return;
      // 切家中模型列表还是旧家的：挡掉快捷键等非点击入口（下拉 disabled 挡点击），防旧家 id 粘到新家上下条 400
      if (savingProviderRef.current) return;
      const session = resolveSessionModel(t) ?? EMPTY_MODEL;
      if (!next.id.trim()) {
        modelSaveSeqRef.current += 1;
        setOverrideModel(null);
        saveTalkOverride(t.id, null);
        return;
      }
      const matchesSession = modelSelectionKey(next) === modelSelectionKey(session);
      // 选回跟会话一致 = 清本地覆盖；否则先乐观更新本地覆盖（确保同步发送立刻生效），同时持久化到服务端 meta.json
      if (matchesSession) {
        setOverrideModel(null);
        saveTalkOverride(t.id, null);
      } else {
        setOverrideModel(next);
        saveTalkOverride(t.id, next);
      }
      // 只要服务端 meta.model 与目标不一致（或此前有在途保存），就 PATCH 落盘并置 modelPinned=true，
      // 确保飞书群 @机器人、冷恢复、多标签页与下一轮热会话都能立即看到新模型。
      const serverMatches =
        modelSelectionKey(t.model) === modelSelectionKey(next) && matchesSession;
      if (serverMatches && inFlightModelSavesRef.current === 0) return;
      const seq = ++modelSaveSeqRef.current;
      const targetTaskId = t.id;
      const expectedProvider = providerIdRef.current || undefined;
      inFlightModelSavesRef.current += 1;
      void setTaskModel(targetTaskId, next, expectedProvider)
        .then((updated) => {
          if (modelSaveSeqRef.current !== seq) return;
          if (taskRef.current?.id !== targetTaskId) return;
          if (updated) {
            setOverrideModel(null);
            saveTalkOverride(targetTaskId, null);
            onTaskUpdateRef.current(updated);
          }
        })
        .catch(() => {
          // 落盘失败时保留本地 overrideModel 兜底（下条发 forceModel 仍生效）
        })
        .finally(() => {
          inFlightModelSavesRef.current = Math.max(0, inFlightModelSavesRef.current - 1);
        });
    },
    [],
  );

  // 会话归属签名：action 链（currentActionId + 每个 action 的模型指纹）+ 提供方。
  // 单纯问答只加 events，签名不变；新推进 / 唤醒改模型 / 切提供方（清锚点）签名必变。
  // 拼之前按 n 排序：签名只跟内容有关、跟服务端返回顺序无关（防乱序误清覆盖）。
  // n 缺失按 0、同 n 按 id 二次比较——排序永不退化成输入顺序。
  // agentProvider 也拼进去：纯补戳（不改状态、只记跑在哪家）也算会话归属变化。
  const actions = task?.actions;
  const currentActionId = task?.currentActionId;
  const taskProvider = task?.provider;
  const actionSig = useMemo(
    () =>
      `${taskProvider ?? ""}|${currentActionId ?? ""}|${[
        ...(actions ?? []),
      ]
        .sort(
          (a, b) =>
            (a.n ?? 0) - (b.n ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
        .map(
          (a) =>
            `${a.id}:${a.n}:${modelSelectionKey(a.agentModel)}:${a.agentProvider ?? ""}`,
        )
        .join(",")}`,
    [actions, currentActionId, taskProvider],
  );
  const actionSigRef = useRef(actionSig);
  const seenTaskIdRef = useRef(taskId);
  useEffect(() => {
    if (!taskId) return;
    // 切任务：作废上一任务在途保存并换载对应任务的覆盖
    if (seenTaskIdRef.current !== taskId) {
      seenTaskIdRef.current = taskId;
      modelSaveSeqRef.current += 1;
      actionSigRef.current = actionSig;
      setOverrideModel(loadTalkOverride(taskId));
      return;
    }
    // 同一任务里签名变了 = 推进换了 action / 唤醒改了模型 / 切了提供方，作废在途保存并跟上新会话
    if (actionSigRef.current !== actionSig) {
      modelSaveSeqRef.current += 1;
      actionSigRef.current = actionSig;
      setOverrideModel(null);
      clearTalkOverride(taskId);
    }
  }, [taskId, actionSig]);

  const { models, fetchModels } = useModels();
  // 模型列表按当前提供方拉（跟推进弹窗同款）：切家后必须重拉，不然下拉里还是上一家的。
  // 不加 models.length 守卫——守卫会拦住切家后的重拉；effect 只跟 task.id + providerId，
  // SSE 推 task（引用变、值不变）不会重跑。fetchModels 自带 abort 上一班 + 缓存，重复进可接受。
  useEffect(() => {
    if (!taskId) return;
    const s = getSettings();
    if (!hasModelCredsForProvider(s, providerId)) return;
    void fetchModels({
      ...getModelCredsForProvider(s, providerId),
      provider: providerId,
    });
  }, [taskId, providerId, fetchModels]);

  const modelsLenRef = useRef(models.length);
  modelsLenRef.current = models.length;
  const fetchModelsIfEmpty = useCallback(() => {
    const t = taskRef.current;
    if (!t) return;
    const s = getSettings();
    const id = resolveTaskProvider(t, s);
    if (hasModelCredsForProvider(s, id) && modelsLenRef.current === 0) {
      void fetchModels({ ...getModelCredsForProvider(s, id), provider: id });
    }
  }, [fetchModels]);

  const pickedRef = useRef(pickedModel);
  pickedRef.current = pickedModel;
  const getForceModel = useCallback((): ModelSelection | undefined => {
    const t = taskRef.current;
    return talkForceModel(pickedRef.current, t ? resolveSessionModel(t) : undefined);
  }, []);

  return {
    pickedModel,
    getForceModel,
    providerId,
    providerLocked,
    savingProvider,
    models,
    switchProvider,
    changeModel,
    fetchModelsIfEmpty,
  };
};
