# Flowship Windows Computer Helper — Zero-Install PowerShell Runner
# 当未预编译 flowship-computer-helper.exe 时，使用 Windows 10/11 内置 .NET Framework 4.x
# 实时加载同目录 ComputerHelper.cs 并运行完全一致的 JSON-Lines RPC 守护进程。

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$csPath = Join-Path $scriptDir "ComputerHelper.cs"
if (-not (Test-Path $csPath)) {
  [Console]::Error.WriteLine("[computer-helper] ComputerHelper.cs not found: $csPath")
  exit 1
}

$source = Get-Content -Path $csPath -Raw -Encoding UTF8
$refs = @(
  "System.dll",
  "System.Core.dll",
  "System.Drawing.dll",
  "System.Windows.Forms.dll",
  "System.Web.Extensions.dll",
  "UIAutomationClient",
  "UIAutomationTypes",
  "WindowsBase"
)

Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -Language CSharp
[FlowshipComputerHelper.Program]::RunLoop()
