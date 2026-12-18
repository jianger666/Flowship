/**
 * 飞书 CLI（lark-cli）权限 / 身份缺失 / 二维码授权规则单一真源。
 *
 * 收口原先散落在 task-prompts.ts、turn-discipline.ts、task-runner.ts（groupLines）
 * 等处的重复描述，确保 task / chat / 群聊三条注入链口径一致且只维护一份。
 */

/** task / chat 常驻注入的 lark-cli 身份缺失兜底段 */
export const LARK_CLI_AUTH_MISSING_SECTION = [
  "## 飞书 CLI（lark-cli）登录兜底",
  "- **身份缺失**（auth status / 业务命令报 identity missing / token_missing / 未登录）：主动告知用户，并询问是否代为执行登录；用户同意后再走 split-flow（`auth login --no-wait --json` → 把 verification_url + 二维码图贴进回复 → 等用户说完成后再 `--device-code` 收尾）。",
].join("\n");

/** 对话轮（turn-discipline）的飞书权限缺失单条规则 */
export const LARK_CLI_SCOPE_PERMISSION_BULLET =
  "- 飞书权限缺失时（`app_scope_not_applied`）：把缺的 scope 原样列出来问用户去开通，只推免审的常规权限（发消息、收消息、群信息、卡片这类）；群成员列表（`im:chat:members:read`）要审核、只告知不催（仅“我在不在群”可查），看不懂的也只告知；身份缺失（`token_missing` / 未登录）→ 问用户是否代为登录（见「飞书 CLI 登录兜底」）。不要反复重试同一条，更不许静默降级凑合（比如拿不到 open_id 就发纯文本代替真 `@`，必须先停下来问用户要）。";

/** 群聊（groupLines）权限不足时的链接与二维码授权细则 */
export const LARK_CLI_GROUP_SCOPE_QRCODE_BULLET =
  "- 卡住必须给链接和二维码、不能只列 scope 名字：bot 缺 scope（app_scope_not_applied）先过滤掉 `im:chat.group_info:readonly`（历史版本，一键页显示“无需开通”，有 im:chat:readonly 就够了，不要拼链接、不要让用户开），再把报错 JSON 里的 `console_url` 原样取出——这就是一键页（点开是“确定开通以下权限吗”+蓝色开通键，确认即开，比设置页那个还要省事），放首选可点链接；对它跑 `lark-cli auth qrcode \"<console_url>\" --output qr_bot_scope.png` 生成二维码。user 缺 scope / 报 token_missing 就跑 `lark-cli auth login --scope \"<缺的 scope，多个用空格拼一次取>\" --no-wait --json` 拿 verification_url + device_code，再对 verification_url 跑 `lark-cli auth qrcode \"<verification_url>\" --output qr_user_login.png`。`--output` 必须是 cwd 下相对文件名，但回复里嵌图必须用绝对路径（先 `pwd` 确认 workdir，再拼 `<workdir>/qr_xxx.png`），写成 `![二维码](</绝对路径/qr_xxx.png>)`（尖括号必加，Application Support 有空格）。禁止嵌相对路径 `![...](qr_xxx.png)`——前端加载不了，只会显示 Image blocked。URL 视为不可改的 opaque string，不要拼接/转码；链接用可点 markdown 链接而不用代码块。禁止对 bot 跑 auth login。只推发消息、收消息、群信息、卡片这类免审常规权限；群成员列表要审核只告知（仅“我在不在群”可查），看不懂/要审核的只告知不催";
