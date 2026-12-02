---
name: artifact-writer
description: >-
  revise 已有 artifact（actions/<n>-<type>.md）想确认整文件覆盖还是局部改、改完怎么重新交卷，
  或写 artifact 失败 / UI 看不到时 `read` 本 skill。常规写法（路径、工具、交卷顺序）super-prompt 与 _shared.md 已写，不用读。
---

# Artifact 写入补充

常规写法（绝对路径、`write` / `edit` 分工、写完交卷的顺序）以 super-prompt 和 `_shared.md` §1 为准，本 skill 只补三样。

## 1. 整文件写 vs 局部改

- **新建 / 结构性大改** → 整文件写入（`write`）：内容是**完整 markdown**、从 `# 标题` 起、按该 action 骨架的章节顺序；不是补丁、不是「在末尾追加」。
- **revise 后的小改** → `edit` 局部替换（保留 git diff 干净）。影响超过 3 段就整文件覆盖，3 段以内局部 edit。
- **新建时不要用局部替换去「改」一个还不存在的文件**：必败，反复重试会让整个 run 报错。拿不准就整文件写——永远是对的。
- 工具名不带 `_file` 后缀（`write_file` / `create_file` 会调用失败）；参数名以工具 schema 为准。

## 2. revise 后重新交卷

用户改类反馈先走 `ask_user` 复述确认（仅「明确的小改动」可跳过，判定见 super-prompt）。改完 artifact 后用**同一个 `action_id`、同一个 `artifact_path`** 再调一次 `submit_work`；拿到 `[SUBMITTED]` 后说这次改了什么。

## 3. 排错

| 报错 / 现象 | 原因 | 修法 |
|---|---|---|
| `File does not exist` / `oldText not found` | 用局部替换新建了文件 | 改整文件写入（`write`，完整内容） |
| `Permission denied` / `EACCES` | 路径不在 sandbox 允许范围 | 核对是不是 super-prompt「Artifact 文件路径」给的绝对路径、别自己拼；路径对还被拒 → 把错误写进下一条回复让用户看到（平台问题、不是你的锅） |
| `path must be absolute` | 用了相对路径（`./actions/…`、`data/tasks/…`） | 整段抄 super-prompt 给的绝对路径、不要自己改前缀 |
| 写完 UI 看不到 | 写到了 agent cwd 下，或沿用旧的 `artifacts/0X-….md` 路径 | ① 在 cwd 下 `read` 刚写的路径、确认文件是不是落在了 cwd；② 在的话 `delete` 掉，用绝对路径 `<数据目录>/tasks/<taskId>/actions/<n>-<type>.md` 重新写；③ 用绝对路径 `read` 一次目标文件确认内容到位，再调 `submit_work` |
