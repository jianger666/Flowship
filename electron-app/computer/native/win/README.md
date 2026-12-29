# Windows Native Helper (`ComputerHelper.cs` + `ComputerHelper.ps1`)

本目录实现与 macOS `ComputerHelper.swift` 完全同协议的 Windows 原生桌面控制助手：
- 控件树与操作：Windows UI Automation（`UIAutomationClient` / `AutomationElement` / `InvokePattern` / `ValuePattern`，自动识别 `IsPassword` 与密码/验证码关键词并脱敏拦截）
- 窗口级截图：`PrintWindow(PW_RENDERFULLCONTENT)`（失败时回落 `Graphics.CopyFromScreen`）+ 黑屏/空白帧像素检测 + SHA-256
- 输入合成：带 `FLOWSHIP_SYNTHETIC_TAG (0x464C5753)` 标记的 `SendInput`（点击/双击/右键/滚轮/拖拽/按键与 `KEYEVENTF_UNICODE` 文字输入，不覆盖用户剪贴板）
- 跨应用传图：STA 线程 `Clipboard.SetFileDropList`
- 接管与紧急停止：低级键盘钩子（`WH_KEYBOARD_LL`）过滤 Flowship 自身合成事件，支持 `Ctrl+Shift+Esc` 全局紧急停止（不因日常误碰鼠标/键盘而误打断 AI；手动接管通过悬浮条/底栏「我来操作」显式触发）
- 锁屏检测：`OpenInputDesktop` 实时检测锁屏状态，配合 Electron `powerMonitor` 立即停采停输

## 运行方式（双模式）
1. **预编译原生二进制（推荐，启动最快）**：在 Windows 上运行 `node scripts/build-computer-helper.mjs`（优先使用 Windows 10/11 内置 `csc.exe` 编译 ~35KB 轻量 AnyCPU `.exe`，找不到 `csc.exe` 时再回落 `dotnet publish`）生成 `dist/computer-helper/win/flowship-computer-helper.exe`。
2. **零编译免安装回落**：若未预编译 `.exe`，Electron 主进程自动使用 Windows 10/11 内置 `powershell.exe -STA -File ComputerHelper.ps1` 加载 `ComputerHelper.cs` 运行。

> 验证说明：代码与协议在 macOS 侧完成设计与静态核对，尚未在真实 Windows 机器上实机运行；在 Windows 机器上首次使用或发布前建议运行 `node scripts/build-computer-helper.mjs` 并做实机冒烟测试。
