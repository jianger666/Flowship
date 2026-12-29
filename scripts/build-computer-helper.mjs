#!/usr/bin/env node
/**
 * 编译桌面控制原生 helper（输出到 dist/computer-helper/，位于 electron-app/ 之外，
 * 避免被 electron-builder 误打进 app.asar；打包时由 scripts/electron-after-pack.mjs 拷进 resources/computer-helper/）：
 * - macOS: swiftc 编译 electron-app/computer/native/mac/ComputerHelper.swift -> dist/computer-helper/mac/flowship-computer-helper
 * - Windows: 优先使用 Windows 10/11 内置 .NET Framework 4.x csc.exe 编译轻量 AnyCPU .exe（~35KB，零运行库体积膨胀）；
 *   若找不到 csc.exe 再回落 dotnet publish（net8.0-windows 单文件）
 * - 已编译且产物比源码新时跳过（传 --force 强制重编）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const force = process.argv.includes("--force");

const getArgValue = (flag) => {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : "";
};

const requestedArch = (getArgValue("--arch") || process.env.FLOWSHIP_HELPER_ARCH || "").trim().toLowerCase();

const isUpToDate = (srcPath, outPath) => {
  if (force || !fs.existsSync(outPath)) return false;
  return fs.statSync(outPath).mtimeMs >= fs.statSync(srcPath).mtimeMs;
};

if (process.platform === "darwin") {
  const srcPath = path.join(repoRoot, "electron-app/computer/native/mac/ComputerHelper.swift");
  const outDir = path.join(repoRoot, "dist/computer-helper/mac");
  const outPath = path.join(outDir, "flowship-computer-helper");
  const hostArch = process.arch === "arm64" ? "arm64" : "x64";
  const targetArch = requestedArch || hostArch;

  if (!["arm64", "x64", "universal"].includes(targetArch)) {
    console.error(`[build-computer-helper] unsupported macOS arch: ${targetArch} (expected arm64|x64|universal)`);
    process.exit(1);
  }

  if (!fs.existsSync(srcPath)) {
    console.error("[build-computer-helper] source not found:", srcPath);
    process.exit(1);
  }

  const archMatches = () => {
    if (!fs.existsSync(outPath)) return false;
    try {
      const archs = execFileSync("lipo", ["-archs", outPath], { encoding: "utf8" }).trim().split(/\s+/);
      if (targetArch === "universal") return archs.includes("arm64") && archs.includes("x86_64");
      if (targetArch === "arm64") return archs.includes("arm64");
      return archs.includes("x86_64");
    } catch {
      return false;
    }
  };

  if (isUpToDate(srcPath, outPath) && archMatches()) {
    console.log(`[build-computer-helper] up-to-date (${targetArch}):`, outPath);
    process.exit(0);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const swiftFlags = [
    "-O",
    "-framework", "AppKit",
    "-framework", "ApplicationServices",
    "-framework", "CoreGraphics",
    "-framework", "ScreenCaptureKit",
  ];

  const compileOne = (triple, dest) => {
    console.log(`[build-computer-helper] compiling macOS Swift helper (${triple})...`);
    execFileSync("swiftc", ["-target", triple, ...swiftFlags, srcPath, "-o", dest], { stdio: "inherit" });
  };

  if (targetArch === "universal") {
    const armOut = `${outPath}.arm64.tmp`;
    const x64Out = `${outPath}.x86_64.tmp`;
    try {
      compileOne("arm64-apple-macos13.0", armOut);
      compileOne("x86_64-apple-macos13.0", x64Out);
      execFileSync("lipo", ["-create", armOut, x64Out, "-output", outPath], { stdio: "inherit" });
    } finally {
      for (const f of [armOut, x64Out]) {
        if (fs.existsSync(f)) fs.rmSync(f, { force: true });
      }
    }
  } else {
    const triple = targetArch === "x64" ? "x86_64-apple-macos13.0" : "arm64-apple-macos13.0";
    compileOne(triple, outPath);
  }

  fs.chmodSync(outPath, 0o755);
  console.log(`[build-computer-helper] built (${targetArch}):`, outPath);
  process.exit(0);
}

if (process.platform === "win32") {
  const winDir = path.join(repoRoot, "electron-app/computer/native/win");
  const csPath = path.join(winDir, "ComputerHelper.cs");
  const csprojPath = path.join(winDir, "ComputerHelper.csproj");
  const outDir = path.join(repoRoot, "dist/computer-helper/win");
  const outPath = path.join(outDir, "flowship-computer-helper.exe");

  if (!fs.existsSync(csPath)) {
    console.error("[build-computer-helper] source not found:", csPath);
    process.exit(1);
  }
  if (isUpToDate(csPath, outPath)) {
    console.log("[build-computer-helper] up-to-date:", outPath);
    process.exit(0);
  }

  fs.mkdirSync(outDir, { recursive: true });

  // 方式 1（优先）：Windows 10/11 内置 .NET Framework 4.x csc.exe（产出 ~35KB AnyCPU .exe，零安装包体积膨胀）
  const winRoot = process.env.WINDIR || "C:\\Windows";
  const fwDirs = [
    path.join(winRoot, "Microsoft.NET", "Framework64", "v4.0.30319"),
    path.join(winRoot, "Microsoft.NET", "Framework", "v4.0.30319"),
  ];
  const fwDir = fwDirs.find((d) => fs.existsSync(path.join(d, "csc.exe")));
  if (fwDir) {
    const csc = path.join(fwDir, "csc.exe");
    const wpfDir = path.join(fwDir, "WPF");
    try {
      console.log("[build-computer-helper] compiling Windows helper via built-in csc.exe...");
      execFileSync(
        csc,
        [
          "/nologo",
          "/optimize+",
          "/target:exe",
          `/out:${outPath}`,
          "/r:System.dll",
          "/r:System.Core.dll",
          "/r:System.Drawing.dll",
          "/r:System.Windows.Forms.dll",
          "/r:System.Web.Extensions.dll",
          `/r:${path.join(wpfDir, "UIAutomationClient.dll")}`,
          `/r:${path.join(wpfDir, "UIAutomationTypes.dll")}`,
          `/r:${path.join(wpfDir, "WindowsBase.dll")}`,
          csPath,
        ],
        { stdio: "inherit" },
      );
      if (fs.existsSync(outPath)) {
        console.log("[build-computer-helper] built (csc.exe):", outPath);
        process.exit(0);
      }
    } catch (err) {
      console.warn("[build-computer-helper] csc.exe failed, falling back to dotnet publish:", err?.message || err);
    }
  }

  // 方式 2（回落）：dotnet publish 单文件自包含 .exe
  if (fs.existsSync(csprojPath)) {
    try {
      execFileSync("dotnet", ["--version"], { stdio: "ignore" });
      console.log("[build-computer-helper] compiling Windows helper via dotnet publish...");
      const arch = process.arch === "arm64" ? "win-arm64" : "win-x64";
      execFileSync(
        "dotnet",
        ["publish", csprojPath, "-c", "Release", "-r", arch, "-o", outDir],
        { stdio: "inherit" },
      );
      if (fs.existsSync(outPath)) {
        console.log("[build-computer-helper] built (dotnet):", outPath);
        process.exit(0);
      }
    } catch {
      // fall through to runtime ComputerHelper.ps1
    }
  }

  console.warn("[build-computer-helper] csc.exe / dotnet unavailable; runtime will use ComputerHelper.ps1 fallback.");
  process.exit(0);
}

console.log("[build-computer-helper] skip on unsupported platform:", process.platform);
process.exit(0);
