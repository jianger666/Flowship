"use client";

/**
 * 自定义 action 编辑器（新建 / 编辑共用 Dialog）
 *
 * skill 托管收敛后：编辑对象 = 自管 skill 的壳参数（.flowship-action.json）。
 * 新建 = 选一个尚无壳的自管 skill 挂推进入口；编辑时 skill 锁定不可改。
 */

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Picker } from "@/components/ui/picker";
import { Textarea } from "@/components/ui/textarea";
import {
  createCustomActionReq,
  fetchCustomActions,
  fetchSkills,
  updateCustomActionReq,
  type SkillOption,
} from "@/lib/custom-action-client";
import type { CustomActionDef, CustomActionInput } from "@/lib/types";
import { cn } from "@/lib/utils";
import { guardCloseWhileBusy, withTimeout } from "@/lib/with-timeout";

// 保存请求的等待上限：fetch 本身无超时，保存中又拦着 Esc / X（见 handleOpenChange），请求挂住时靠它放行。
// 超时用 withTimeout 工厂形态：先 abort 掉 fetch 再报错；abort 只断本端连接，服务端仍可能已保存成功
const SAVE_TIMEOUT_MS = 30_000;

// 主 skill 下拉选项：正常 skill + 「已选但本机没有」的合成灰项（编辑旧定义时可能出现）
type EditorSkillOption = SkillOption & { missing?: boolean };

const emptyDraft = (): CustomActionInput => ({
  label: "",
  skill: "",
  output: "",
});

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  // 编辑现有 = 传 def；新建 = null
  editing: CustomActionDef | null;
  // 保存成功回调（列表页据此刷新）
  onSaved: (def: CustomActionDef) => void;
}

export const CustomActionEditor = ({
  open,
  onOpenChange,
  editing,
  onSaved,
}: Props) => {
  // 表单草稿（单对象 state、合并多个相关字段）
  const [draft, setDraft] = useState<CustomActionInput>(emptyDraft);
  // 可勾选的 skill 列表（打开时拉一次、只含 enabled）
  const [skillOptions, setSkillOptions] = useState<SkillOption[]>([]);
  // 已有推进入口的 skill 名（新建时过滤掉，1:1）
  const [skillsWithShell, setSkillsWithShell] = useState<Set<string>>(
    () => new Set(),
  );
  // 保存中（防双击）
  const [saving, setSaving] = useState(false);

  // 打开 / 切换编辑对象时重置草稿
  useEffect(() => {
    if (!open) return;
    setDraft(
      editing
        ? {
            label: editing.label,
            skill: editing.skill,
            output: editing.output ?? "",
            placeholder: editing.placeholder ?? "",
          }
        : emptyDraft(),
    );
  }, [open, editing]);

  // 打开时拉可用 skill + 已挂壳名单
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void Promise.all([
      fetchSkills(),
      fetchCustomActions().catch(() => [] as CustomActionDef[]),
    ])
      .then(([skills, actions]) => {
        if (!alive) return;
        setSkillOptions(skills);
        setSkillsWithShell(
          new Set(
            actions
              .filter((a) => !a.legacyPlaybook && a.skill)
              .map((a) => a.skill),
          ),
        );
      })
      .catch((err) =>
        toast.error(
          `拉取 skill 失败：${err instanceof Error ? err.message : err}`,
        ),
      );
    return () => {
      alive = false;
    };
  }, [open]);

  const patch = (p: Partial<CustomActionInput>) =>
    setDraft((d) => ({ ...d, ...p }));

  // 新建：只列尚无壳的自管 skill；编辑：锁定当前 skill（可合成缺失项）
  const mainSkillOptions = useMemo<EditorSkillOption[]>(() => {
    if (editing) {
      const known = new Set(skillOptions.map((s) => s.name));
      if (draft.skill && !known.has(draft.skill)) {
        return [
          {
            name: draft.skill,
            description: "本机未找到或已停用",
            missing: true,
          },
          ...skillOptions,
        ];
      }
      return skillOptions;
    }
    return skillOptions.filter((s) => !skillsWithShell.has(s.name));
  }, [skillOptions, skillsWithShell, editing, draft.skill]);

  const handleSave = async () => {
    if (!draft.label.trim()) {
      toast.error("请填动作名");
      return;
    }
    if (!draft.skill.trim()) {
      toast.error("请选主 skill");
      return;
    }
    setSaving(true);
    try {
      // 不写 requiresKnowledge：概念已从 UI 隐藏；编辑时保留磁盘既有值（API 未传则不改）
      const payload: CustomActionInput = {
        label: draft.label,
        skill: draft.skill,
        output: draft.output,
        placeholder: draft.placeholder,
      };
      const saved = await withTimeout(
        (signal) =>
          editing
            ? updateCustomActionReq(editing.id, payload, { signal })
            : createCustomActionReq(payload, { signal }),
        SAVE_TIMEOUT_MS,
        "请求超时（30 秒无响应），草稿已保留、可重试；服务端可能已保存成功，请以列表为准",
      );
      // 成功：弹窗关 + 列表刷新自表达，不 toast
      onSaved(saved);
      onOpenChange(false);
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setSaving(false);
    }
  };

  // 保存中拦住 Esc / X：请求在途时关弹窗，失败时草稿会被下次打开的重灌冲掉、结果也没人盯着。
  // 不会造成关不掉：成功 / 失败 / 超时（withTimeout）都会 setSaving(false) 解锁
  const handleOpenChange = (next: boolean) =>
    guardCloseWhileBusy(saving, next, onOpenChange);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} disablePointerDismissal>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {editing ? "编辑推进入口" : "新建推进入口"}
          </DialogTitle>
          <DialogDescription>
            {editing
              ? "改壳参数；skill 内容请去 Skill tab 编辑"
              : "选一个自管 skill 挂到推进面板"}
          </DialogDescription>
        </DialogHeader>

        <div className="grid max-h-[60vh] gap-4 overflow-y-auto px-0.5">
          <div className="grid gap-1.5">
            <Label htmlFor="ca-label">动作名</Label>
            <Input
              id="ca-label"
              value={draft.label}
              onChange={(e) => patch({ label: e.target.value })}
              placeholder="如：性能审计"
              disabled={saving}
            />
          </div>

          <div className="grid gap-1.5">
            <Label>主 skill</Label>
            <Picker
              value={draft.skill}
              disabled={!!editing || saving}
              placeholder={
                editing
                  ? draft.skill
                  : mainSkillOptions.length === 0
                    ? "没有可挂的 skill（先去 Skill tab 创建）"
                    : "选一个 skill"
              }
              onChange={(v) => patch({ skill: v })}
              options={mainSkillOptions.map((s) => ({
                value: s.name,
                label: s.name,
              }))}
              renderOption={(option) => {
                const s = mainSkillOptions.find((x) => x.name === option.value);
                return (
                  <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 overflow-hidden">
                    <span
                      className={cn(
                        "w-full truncate font-medium",
                        s?.missing && "text-muted-foreground line-through",
                      )}
                    >
                      {option.label}
                    </span>
                    {s?.description ? (
                      <span className="line-clamp-1 w-full min-w-0 text-xs text-muted-foreground">
                        {s.description}
                      </span>
                    ) : null}
                  </span>
                );
              }}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="ca-output">产出要求（可选）</Label>
            <Textarea
              id="ca-output"
              value={draft.output ?? ""}
              onChange={(e) => patch({ output: e.target.value })}
              placeholder="如：输出回滚记录——回到哪个版本、动了哪些分支、验证结果"
              rows={3}
              disabled={saving}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="ca-placeholder">推进输入框提示（可选）</Label>
            <Input
              id="ca-placeholder"
              value={draft.placeholder ?? ""}
              onChange={(e) => patch({ placeholder: e.target.value })}
              placeholder="推进选中这个 action 时、告诉使用者该填什么"
              disabled={saving}
            />
          </div>

        </div>

        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            取消
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving ? "保存中…" : editing ? "保存" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
