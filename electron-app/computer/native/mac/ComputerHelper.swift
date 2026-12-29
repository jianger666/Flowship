import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import Foundation
import ScreenCaptureKit

// ============================================================================
// Flowship Computer Helper (macOS Native)
// JSON-Lines stdin/stdout daemon for desktop observation, ScreenCaptureKit
// window-scoped capture, Accessibility-first control, and user-input takeover.
// ============================================================================

private let FLOWSHIP_SYNTHETIC_TAG: Int64 = 0x464C5753 // "FLWS"

private struct HelperError: Error {
    let code: String
    let message: String
}

private let stdoutLock = NSLock()
private func emitJSON(_ obj: [String: Any]) {
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          var line = String(data: data, encoding: .utf8)
    else {
        return
    }
    line.append("\n")
    if let out = line.data(using: .utf8) {
        FileHandle.standardOutput.write(out)
    }
}

private func replyOK(_ id: Any?, _ result: [String: Any]) {
    var payload: [String: Any] = ["ok": true, "result": result]
    if let id = id { payload["id"] = id }
    emitJSON(payload)
}

private func replyError(_ id: Any?, _ code: String, _ message: String, extra: [String: Any] = [:]) {
    var err: [String: Any] = ["code": code, "message": message]
    for (k, v) in extra { err[k] = v }
    var payload: [String: Any] = ["ok": false, "error": err]
    if let id = id { payload["id"] = id }
    emitJSON(payload)
}

// ----------------- Permissions & Session Lock -----------------

private func isScreenLocked() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
        return false
    }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Bool, locked {
        return true
    }
    if let lockedNum = dict["CGSSessionScreenIsLocked"] as? NSNumber, lockedNum.boolValue {
        return true
    }
    if let onConsole = dict["kCGSSessionOnConsoleKey"] as? NSNumber, !onConsole.boolValue {
        return true
    }
    return false
}

private func checkPermissions() -> [String: Any] {
    let axTrusted = AXIsProcessTrusted()
    let screenAccess = CGPreflightScreenCaptureAccess()
    let locked = isScreenLocked()
    let onConsole: Bool
    if let dict = CGSessionCopyCurrentDictionary() as? [String: Any],
       let val = dict["kCGSSessionOnConsoleKey"] as? NSNumber {
        onConsole = val.boolValue
    } else {
        onConsole = true
    }
    return [
        "platform": "darwin",
        "accessibility": axTrusted,
        "screenRecording": screenAccess,
        "sessionLocked": locked,
        "onConsole": onConsole,
    ]
}

// ----------------- App Discovery & Launch (No Arbitrary Shell) -----------------

private struct AppEntry {
    let name: String
    let localizedName: String
    let bundleId: String
    let bundlePath: String
    let pid: Int32?
    let running: Bool
    let active: Bool

    func toDict() -> [String: Any] {
        var d: [String: Any] = [
            "name": name,
            "localizedName": localizedName,
            "bundleId": bundleId,
            "bundlePath": bundlePath,
            "running": running,
            "active": active,
        ]
        if let pid = pid { d["pid"] = Int(pid) }
        return d
    }
}

private let COMMON_APP_ALIASES: [String: [String]] = [
    "微信": ["com.tencent.xinWeChat", "WeChat"],
    "wechat": ["com.tencent.xinWeChat", "WeChat"],
    "cursor": ["com.todesktop.230313mzl4w4u92", "Cursor"],
    "vscode": ["com.microsoft.VSCode", "Visual Studio Code"],
    "vs code": ["com.microsoft.VSCode", "Visual Studio Code"],
    "visual studio code": ["com.microsoft.VSCode", "Visual Studio Code"],
    "trae": ["com.trae.app", "Trae"],
    "windsurf": ["com.exafunction.windsurf", "Windsurf"],
    "xcode": ["com.apple.dt.Xcode", "Xcode"],
    "textedit": ["com.apple.TextEdit", "TextEdit", "文本编辑"],
    "文本编辑": ["com.apple.TextEdit", "TextEdit"],
    "finder": ["com.apple.finder", "Finder", "访达"],
    "访达": ["com.apple.finder", "Finder"],
    "terminal": ["com.apple.Terminal", "Terminal", "终端"],
    "终端": ["com.apple.Terminal", "Terminal"],
    "notes": ["com.apple.Notes", "Notes", "备忘录"],
    "备忘录": ["com.apple.Notes", "Notes"],
]

private func scanInstalledApps() -> [(name: String, localizedName: String, bundleId: String, bundlePath: String)] {
    let fm = FileManager.default
    var dirs = ["/Applications", "/System/Applications", "/System/Applications/Utilities"]
    let userApps = (NSHomeDirectory() as NSString).appendingPathComponent("Applications")
    dirs.append(userApps)

    var results: [(String, String, String, String)] = []
    var seen = Set<String>()

    for dir in dirs {
        guard let items = try? fm.contentsOfDirectory(atPath: dir) else { continue }
        for item in items where item.hasSuffix(".app") {
            let full = (dir as NSString).appendingPathComponent(item)
            guard let bundle = Bundle(path: full),
                  let bid = bundle.bundleIdentifier,
                  !bid.isEmpty,
                  !seen.contains(bid)
            else { continue }
            seen.insert(bid)
            let baseName = (item as NSString).deletingPathExtension
            let displayName = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
                ?? baseName
            results.append((baseName, displayName, bid, full))
        }
    }
    return results
}

private func findApps(query: String?, bundleId: String?, runningOnly: Bool) -> [[String: Any]] {
    let runningApps = NSWorkspace.shared.runningApplications.filter {
        $0.activationPolicy == .regular || $0.activationPolicy == .accessory
    }
    var runningByBid: [String: NSRunningApplication] = [:]
    for app in runningApps {
        if let bid = app.bundleIdentifier {
            runningByBid[bid] = app
        }
    }

    var terms: [String] = []
    if let q = query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
        terms.append(q.lowercased())
        if let aliases = COMMON_APP_ALIASES[q.lowercased()] {
            terms.append(contentsOf: aliases.map { $0.lowercased() })
        }
    }
    let targetBid = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    func matches(name: String, localized: String, bid: String) -> Bool {
        if let tb = targetBid, !tb.isEmpty {
            return bid.lowercased() == tb
        }
        if terms.isEmpty { return true }
        let n = name.lowercased()
        let l = localized.lowercased()
        let b = bid.lowercased()
        return terms.contains { t in
            n == t || l == t || b == t || n.contains(t) || l.contains(t) || b.contains(t)
        }
    }

    var out: [AppEntry] = []
    var seenBid = Set<String>()

    for app in runningApps {
        guard let bid = app.bundleIdentifier else { continue }
        let loc = app.localizedName ?? bid
        let urlPath = app.bundleURL?.path ?? ""
        let baseName = urlPath.isEmpty ? loc : ((urlPath as NSString).lastPathComponent as NSString).deletingPathExtension
        if matches(name: baseName, localized: loc, bid: bid) {
            seenBid.insert(bid)
            out.append(AppEntry(
                name: baseName,
                localizedName: loc,
                bundleId: bid,
                bundlePath: urlPath,
                pid: app.processIdentifier,
                running: true,
                active: app.isActive
            ))
        }
    }

    if !runningOnly {
        if let tb = bundleId, !tb.isEmpty, !seenBid.contains(tb),
           let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: tb),
           let bundle = Bundle(url: url) {
            let baseName = (url.lastPathComponent as NSString).deletingPathExtension
            let displayName = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
                ?? baseName
            seenBid.insert(tb)
            out.append(AppEntry(
                name: baseName,
                localizedName: displayName,
                bundleId: tb,
                bundlePath: url.path,
                pid: nil,
                running: false,
                active: false
            ))
        }

        for inst in scanInstalledApps() {
            if seenBid.contains(inst.bundleId) { continue }
            if matches(name: inst.name, localized: inst.localizedName, bid: inst.bundleId) {
                seenBid.insert(inst.bundleId)
                let runApp = runningByBid[inst.bundleId]
                out.append(AppEntry(
                    name: inst.name,
                    localizedName: inst.localizedName,
                    bundleId: inst.bundleId,
                    bundlePath: inst.bundlePath,
                    pid: runApp?.processIdentifier,
                    running: runApp != nil,
                    active: runApp?.isActive ?? false
                ))
            }
        }
    }

    out.sort { a, b in
        if a.running != b.running { return a.running && !b.running }
        if a.active != b.active { return a.active && !b.active }
        return a.localizedName.localizedCaseInsensitiveCompare(b.localizedName) == .orderedAscending
    }
    return out.map { $0.toDict() }
}

private func waitForVisibleWindow(pid: Int32, maxAttempts: Int = 15, sleepUs: useconds_t = 100_000) -> [String: Any]? {
    for _ in 0..<maxAttempts {
        let wins = listWindows(pidFilter: pid, bundleIdFilter: nil)
        if let first = wins.first { return first }
        usleep(sleepUs)
    }
    return nil
}

private func reopenRunningAppWindow(_ running: NSRunningApplication, appURL: URL?) -> [String: Any]? {
    running.unhide()
    running.activate(options: [.activateAllWindows])
    usleep(120_000)
    if let existing = listWindows(pidFilter: running.processIdentifier, bundleIdFilter: nil).first {
        return existing
    }
    // macOS 上如微信等常驻托盘应用关闭主窗后，仅 activate() 不会重建窗口；
    // 需通过 NSWorkspace.openApplication 触发标准 kAEReopenApplication 唤起主窗口。
    let url = appURL
        ?? running.bundleURL
        ?? (running.bundleIdentifier.flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) })
    if let u = url {
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        let sem = DispatchSemaphore(value: 0)
        NSWorkspace.shared.openApplication(at: u, configuration: cfg) { _, _ in
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 4.0)
        return waitForVisibleWindow(pid: running.processIdentifier, maxAttempts: 15, sleepUs: 100_000)
    }
    return nil
}

private func openApp(bundleId: String?, appPath: String?, query: String?) -> Result<[String: Any], HelperError> {
    var targetURL: URL?
    if let bid = bundleId, !bid.isEmpty {
        if let running = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first {
            let win = reopenRunningAppWindow(running, appURL: nil)
            var payload: [String: Any] = [
                "bundleId": bid,
                "pid": Int(running.processIdentifier),
                "localizedName": running.localizedName ?? bid,
                "bundlePath": running.bundleURL?.path ?? "",
                "running": true,
                "active": running.isActive,
            ]
            if let w = win { payload["window"] = w }
            return .success(payload)
        }
        targetURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid)
    }
    if targetURL == nil, let p = appPath, !p.isEmpty, p.hasSuffix(".app"), FileManager.default.fileExists(atPath: p) {
        targetURL = URL(fileURLWithPath: p)
    }
    if targetURL == nil, let q = query, !q.isEmpty {
        let matches = findApps(query: q, bundleId: nil, runningOnly: false)
        if let first = matches.first {
            let bp = (first["bundlePath"] as? String).flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
            if let running = first["running"] as? Bool, running,
               let pid = first["pid"] as? Int,
               let runApp = NSRunningApplication(processIdentifier: Int32(pid)) {
                let win = reopenRunningAppWindow(runApp, appURL: bp)
                var payload: [String: Any] = [
                    "bundleId": runApp.bundleIdentifier ?? "",
                    "pid": Int(runApp.processIdentifier),
                    "localizedName": runApp.localizedName ?? q,
                    "bundlePath": runApp.bundleURL?.path ?? "",
                    "running": true,
                    "active": runApp.isActive,
                ]
                if let w = win { payload["window"] = w }
                return .success(payload)
            }
            if let u = bp {
                targetURL = u
            }
        }
    }
    guard let appURL = targetURL else {
        return .failure(HelperError(code: "APP_NOT_FOUND", message: "未找到目标应用，请先确认已安装"))
    }
    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    let sem = DispatchSemaphore(value: 0)
    var launchedApp: NSRunningApplication?
    var launchErr: Error?
    NSWorkspace.shared.openApplication(at: appURL, configuration: config) { app, err in
        launchedApp = app
        launchErr = err
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 8.0)
    if let err = launchErr {
        return .failure(HelperError(code: "APP_OPEN_FAILED", message: err.localizedDescription))
    }
    guard let app = launchedApp else {
        return .failure(HelperError(code: "APP_OPEN_TIMEOUT", message: "打开应用超时"))
    }
    let win = waitForVisibleWindow(pid: app.processIdentifier, maxAttempts: 15, sleepUs: 120_000)
    var payload: [String: Any] = [
        "bundleId": app.bundleIdentifier ?? "",
        "pid": Int(app.processIdentifier),
        "localizedName": app.localizedName ?? "",
        "bundlePath": app.bundleURL?.path ?? appURL.path,
        "running": true,
        "active": app.isActive,
    ]
    if let w = win { payload["window"] = w }
    return .success(payload)
}

// ----------------- Windows & Focus -----------------

private func screenScaleFactor(for rect: CGRect) -> CGFloat {
    let center = CGPoint(x: rect.midX, y: rect.midY)
    for screen in NSScreen.screens {
        if screen.frame.contains(center) {
            return screen.backingScaleFactor
        }
    }
    return NSScreen.main?.backingScaleFactor ?? 2.0
}

private func frontmostAppInfo() -> [String: Any] {
    guard let app = NSWorkspace.shared.frontmostApplication else { return [:] }
    return [
        "pid": Int(app.processIdentifier),
        "bundleId": app.bundleIdentifier ?? "",
        "localizedName": app.localizedName ?? "",
    ]
}

private func listWindows(pidFilter: Int32?, bundleIdFilter: String?) -> [[String: Any]] {
    var targetPids: Set<Int32>? = nil
    if let p = pidFilter {
        targetPids = [p]
    } else if let bid = bundleIdFilter, !bid.isEmpty {
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bid)
        targetPids = Set(apps.map { $0.processIdentifier })
    }

    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }

    var results: [[String: Any]] = []
    for info in list {
        guard let ownerPidNum = info[kCGWindowOwnerPID as String] as? NSNumber,
              let windowIdNum = info[kCGWindowNumber as String] as? NSNumber,
              let layerNum = info[kCGWindowLayer as String] as? NSNumber
        else { continue }

        let layer = layerNum.intValue
        if layer != 0 { continue }

        let pid = ownerPidNum.int32Value
        if let filter = targetPids, !filter.contains(pid) { continue }

        let boundsDict = info[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let x = (boundsDict["X"] as? NSNumber)?.doubleValue ?? 0
        let y = (boundsDict["Y"] as? NSNumber)?.doubleValue ?? 0
        let w = (boundsDict["Width"] as? NSNumber)?.doubleValue ?? 0
        let h = (boundsDict["Height"] as? NSNumber)?.doubleValue ?? 0
        if w < 20 || h < 20 { continue }

        let runApp = NSRunningApplication(processIdentifier: pid)
        let bundleId = runApp?.bundleIdentifier ?? ""
        let ownerName = (info[kCGWindowOwnerName as String] as? String) ?? runApp?.localizedName ?? ""
        let title = (info[kCGWindowName as String] as? String) ?? ""
        let rect = CGRect(x: x, y: y, width: w, height: h)
        let scale = screenScaleFactor(for: rect)

        results.append([
            "windowId": windowIdNum.intValue,
            "pid": Int(pid),
            "bundleId": bundleId,
            "appName": ownerName,
            "title": title,
            "bounds": ["x": x, "y": y, "width": w, "height": h],
            "scaleFactor": Double(scale),
            "isOnScreen": (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? true,
            "isFocused": pid == frontPid && results.filter { ($0["pid"] as? Int) == Int(pid) }.isEmpty,
            "layer": layer,
        ])
    }
    return results
}

private func focusWindow(pid: Int32?, bundleId: String?, windowId: Int?) -> Result<[String: Any], HelperError> {
    var targetApp: NSRunningApplication?
    if let p = pid {
        targetApp = NSRunningApplication(processIdentifier: p)
    } else if let bid = bundleId, !bid.isEmpty {
        targetApp = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first
    } else if let wid = windowId {
        let wins = listWindows(pidFilter: nil, bundleIdFilter: nil)
        if let match = wins.first(where: { ($0["windowId"] as? Int) == wid }),
           let p = match["pid"] as? Int {
            targetApp = NSRunningApplication(processIdentifier: Int32(p))
        }
    }
    guard let app = targetApp else {
        return .failure(HelperError(code: "WINDOW_NOT_FOUND", message: "未找到目标应用窗口"))
    }
    app.unhide()
    app.activate(options: [.activateAllWindows])

    if AXIsProcessTrusted(), let wid = windowId {
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        var windowsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &windowsRef) == .success,
           let axWindows = windowsRef as? [AXUIElement] {
            for axWin in axWindows {
                var cgWid: CGWindowID = 0
                if _AXUIElementGetWindow(axWin, &cgWid) == .success, Int(cgWid) == wid {
                    AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
                    AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
                    break
                }
            }
        }
    }

    usleep(120_000)
    var wins = listWindows(pidFilter: app.processIdentifier, bundleIdFilter: nil)
    if wins.isEmpty && windowId == nil {
        if let reopened = reopenRunningAppWindow(app, appURL: nil) {
            wins = [reopened]
        }
    }
    let front = frontmostAppInfo()
    let matched = windowId != nil ? wins.first(where: { ($0["windowId"] as? Int) == windowId }) : wins.first
    return .success([
        "focused": (front["pid"] as? Int) == Int(app.processIdentifier),
        "frontmostApp": front,
        "window": matched as Any,
    ])
}

@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ outWindow: UnsafeMutablePointer<CGWindowID>) -> AXError

// ----------------- Accessibility Observation & Ref Cache -----------------

private final class ObservationStore {
    private let lock = NSLock()
    private var currentObservationId: String = ""
    private var currentPid: Int32 = 0
    private var currentWindowId: Int = 0
    private var elements: [String: AXUIElement] = [:]

    func store(observationId: String, pid: Int32, windowId: Int, map: [String: AXUIElement]) {
        lock.lock()
        defer { lock.unlock() }
        currentObservationId = observationId
        currentPid = pid
        currentWindowId = windowId
        elements = map
    }

    func lookup(observationId: String?, ref: String) -> (AXUIElement, Int32, Int)? {
        lock.lock()
        defer { lock.unlock() }
        if let oid = observationId, !oid.isEmpty, oid != currentObservationId {
            return nil
        }
        guard let el = elements[ref] else { return nil }
        return (el, currentPid, currentWindowId)
    }

    func clear() {
        lock.lock()
        defer { lock.unlock() }
        currentObservationId = ""
        elements.removeAll()
    }
}

private let obsStore = ObservationStore()

private func axString(_ el: AXUIElement, _ attr: String) -> String? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success, let v = val else {
        return nil
    }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}

private func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success, let v = val else {
        return nil
    }
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
}

private func axBounds(_ el: AXUIElement) -> CGRect? {
    var posVal: CFTypeRef?
    var sizeVal: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
          let pVal = posVal, let sVal = sizeVal
    else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
    else { return nil }
    return CGRect(origin: pt, size: sz)
}

private func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success,
          let arr = names as? [String]
    else { return [] }
    return arr
}

private func isSensitiveElement(role: String, subrole: String, title: String, desc: String) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return true
    }
    let combined = "\(title) \(desc)".lowercased()
    let keywords = ["password", "passcode", "密码", "口令", "验证码", "支付密码", "otp", "2fa", "token", "secret"]
    return keywords.contains { combined.contains($0) }
}

private func observeWindow(pid: Int32?, bundleId: String?, windowId: Int?, maxDepth: Int, maxNodes: Int) -> Result<[String: Any], HelperError> {
    if isScreenLocked() {
        return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定，停止观察与操作"))
    }
    let wins = listWindows(pidFilter: pid, bundleIdFilter: bundleId)
    let targetWin: [String: Any]?
    if let wid = windowId {
        targetWin = wins.first(where: { ($0["windowId"] as? Int) == wid })
    } else {
        targetWin = wins.first(where: { ($0["isFocused"] as? Bool) == true }) ?? wins.first
    }
    guard let win = targetWin,
          let targetPidInt = win["pid"] as? Int,
          let targetWid = win["windowId"] as? Int
    else {
        return .failure(HelperError(code: "WINDOW_NOT_FOUND", message: "未找到可观察的目标窗口"))
    }

    let targetPid = Int32(targetPidInt)
    let observationId = "obs_\(UUID().uuidString.prefix(12))"
    var nodes: [[String: Any]] = []
    var refMap: [String: AXUIElement] = [:]
    var sensitiveDetected = false
    var axAvailable = AXIsProcessTrusted()

    if axAvailable {
        let axApp = AXUIElementCreateApplication(targetPid)
        var windowsRef: CFTypeRef?
        var rootEl: AXUIElement?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &windowsRef) == .success,
           let axWindows = windowsRef as? [AXUIElement] {
            for axWin in axWindows {
                var cgWid: CGWindowID = 0
                if _AXUIElementGetWindow(axWin, &cgWid) == .success, Int(cgWid) == targetWid {
                    rootEl = axWin
                    break
                }
            }
            if rootEl == nil { rootEl = axWindows.first }
        }

        if let root = rootEl {
            var counter = 0
            func walk(_ el: AXUIElement, depth: Int) {
                if depth > maxDepth || nodes.count >= maxNodes { return }
                let role = axString(el, kAXRoleAttribute) ?? ""
                let subrole = axString(el, kAXSubroleAttribute) ?? ""
                let title = axString(el, kAXTitleAttribute) ?? ""
                let desc = axString(el, kAXDescriptionAttribute) ?? ""
                let help = axString(el, kAXHelpAttribute) ?? ""
                let sensitive = isSensitiveElement(role: role, subrole: subrole, title: title, desc: desc)
                if sensitive { sensitiveDetected = true }

                var rawValue = sensitive ? "[REDACTED_SENSITIVE]" : (axString(el, kAXValueAttribute) ?? "")
                if rawValue.count > 240 {
                    rawValue = String(rawValue.prefix(240)) + "…"
                }
                let actions = axActions(el)
                let rect = axBounds(el)
                let enabled = axBool(el, kAXEnabledAttribute) ?? true
                let focused = axBool(el, kAXFocusedAttribute) ?? false

                let interesting = !title.isEmpty || !desc.isEmpty || !rawValue.isEmpty
                    || !actions.isEmpty
                    || ["AXButton", "AXTextField", "AXTextArea", "AXSecureTextField", "AXStaticText", "AXMenuItem", "AXTabGroup", "AXRow", "AXCell", "AXList", "AXOutline", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXLink"].contains(role)

                if interesting {
                    counter += 1
                    let ref = "el_\(counter)"
                    refMap[ref] = el
                    var item: [String: Any] = [
                        "ref": ref,
                        "role": role,
                        "depth": depth,
                        "enabled": enabled,
                        "focused": focused,
                        "sensitive": sensitive,
                    ]
                    if !subrole.isEmpty { item["subrole"] = subrole }
                    if !title.isEmpty { item["title"] = title }
                    if !desc.isEmpty { item["description"] = desc }
                    if !help.isEmpty { item["help"] = help }
                    if !rawValue.isEmpty {
                        item["value"] = rawValue
                        item["valuePreview"] = sensitive ? "[已隐藏敏感输入]" : rawValue
                    }
                    if !actions.isEmpty { item["actions"] = actions }
                    if let r = rect {
                        item["bounds"] = ["x": Double(r.origin.x), "y": Double(r.origin.y), "width": Double(r.size.width), "height": Double(r.size.height)]
                    }
                    nodes.append(item)
                }

                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    for child in children {
                        if nodes.count >= maxNodes { break }
                        walk(child, depth: depth + 1)
                    }
                }
            }
            walk(root, depth: 0)
        } else {
            axAvailable = false
        }
    }

    obsStore.store(observationId: observationId, pid: targetPid, windowId: targetWid, map: refMap)

    return .success([
        "observationId": observationId,
        "ts": Int(Date().timeIntervalSince1970 * 1000),
        "appName": (win["appName"] as? String) ?? "",
        "bundleId": (win["bundleId"] as? String) ?? "",
        "windowId": targetWid,
        "windowTitle": (win["title"] as? String) ?? "",
        "windowBounds": win["bounds"] as Any,
        "frontmostApp": frontmostAppInfo(),
        "window": win,
        "axAvailable": axAvailable,
        "sensitiveFieldDetected": sensitiveDetected,
        "elementCount": nodes.count,
        "elements": nodes,
    ])
}

// ----------------- Tagged Input Synthesis & Abort -----------------

private let inputLock = NSLock()
private var heldKeyCodes = Set<CGKeyCode>()
private var heldMouseButtons = Set<CGMouseButton>()
private var inputAborted = false

private func postTaggedEvent(_ event: CGEvent?) {
    guard let ev = event else { return }
    ev.setIntegerValueField(.eventSourceUserData, value: FLOWSHIP_SYNTHETIC_TAG)
    ev.post(tap: .cghidEventTap)
}

private func abortAllInput() -> [String: Any] {
    inputLock.lock()
    inputAborted = true
    let keys = heldKeyCodes
    let buttons = heldMouseButtons
    heldKeyCodes.removeAll()
    heldMouseButtons.removeAll()
    inputLock.unlock()

    let src = CGEventSource(stateID: .hidSystemState)
    for kc in keys {
        postTaggedEvent(CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: false))
    }
    let pt = CGEvent(source: nil)?.location ?? .zero
    for btn in buttons {
        let upType: CGEventType = (btn == .right) ? .rightMouseUp : .leftMouseUp
        postTaggedEvent(CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn))
    }
    return ["aborted": true, "releasedKeys": keys.count, "releasedButtons": buttons.count]
}

private func resetAbortFlag() {
    inputLock.lock()
    inputAborted = false
    inputLock.unlock()
}

private func isAborted() -> Bool {
    inputLock.lock()
    defer { inputLock.unlock() }
    return inputAborted
}

private func invokeElement(observationId: String?, ref: String, action: String?) -> Result<[String: Any], HelperError> {
    if isScreenLocked() { return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定")) }
    guard let (el, _, _) = obsStore.lookup(observationId: observationId, ref: ref) else {
        return .failure(HelperError(code: "STALE_OBSERVATION", message: "控件引用已失效，请先重新 observe"))
    }
    let role = axString(el, kAXRoleAttribute) ?? ""
    let subrole = axString(el, kAXSubroleAttribute) ?? ""
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return .failure(HelperError(code: "SENSITIVE_FIELD_BLOCKED", message: "禁止自动操作密码/敏感输入框，请由用户接管"))
    }
    let act = (action?.isEmpty == false) ? action! : (kAXPressAction as String)
    let err = AXUIElementPerformAction(el, act as CFString)
    if err == .success {
        return .success(["invoked": true, "ref": ref, "action": act, "method": "ax"])
    }
    if let rect = axBounds(el), rect.width > 1, rect.height > 1 {
        let cx = rect.midX
        let cy = rect.midY
        return clickPoint(x: cx, y: cy, button: "left", clickCount: 1).map { res in
            var merged = res
            merged["ref"] = ref
            merged["method"] = "ax_bounds_click"
            return merged
        }
    }
    return .failure(HelperError(code: "AX_INVOKE_FAILED", message: "控件操作失败 (AXError \(err.rawValue))"))
}

private func clickPoint(x: Double, y: Double, button: String, clickCount: Int) -> Result<[String: Any], HelperError> {
    if isScreenLocked() { return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定")) }
    resetAbortFlag()
    let pt = CGPoint(x: x, y: y)
    let src = CGEventSource(stateID: .hidSystemState)
    let isRight = button.lowercased() == "right"
    let mouseBtn: CGMouseButton = isRight ? .right : .left
    let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp

    postTaggedEvent(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: mouseBtn))
    usleep(25_000)

    let count = max(1, min(3, clickCount))
    for i in 1...count {
        if isAborted() { return .failure(HelperError(code: "ABORTED", message: "操作已被中断")) }
        let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: mouseBtn)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: mouseBtn)
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        inputLock.lock(); heldMouseButtons.insert(mouseBtn); inputLock.unlock()
        postTaggedEvent(down)
        usleep(35_000)
        postTaggedEvent(up)
        inputLock.lock(); heldMouseButtons.remove(mouseBtn); inputLock.unlock()
        if i < count { usleep(60_000) }
    }
    return .success(["clicked": true, "x": x, "y": y, "button": button, "clickCount": count])
}

private func scrollAt(x: Double, y: Double, deltaX: Int32, deltaY: Int32) -> Result<[String: Any], HelperError> {
    if isScreenLocked() { return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定")) }
    resetAbortFlag()
    let pt = CGPoint(x: x, y: y)
    let src = CGEventSource(stateID: .hidSystemState)
    postTaggedEvent(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
    usleep(20_000)
    if let ev = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) {
        postTaggedEvent(ev)
    }
    return .success(["scrolled": true, "x": x, "y": y, "deltaX": Int(deltaX), "deltaY": Int(deltaY)])
}

private func dragPoints(fromX: Double, fromY: Double, toX: Double, toY: Double, steps: Int) -> Result<[String: Any], HelperError> {
    if isScreenLocked() { return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定")) }
    resetAbortFlag()
    let src = CGEventSource(stateID: .hidSystemState)
    let start = CGPoint(x: fromX, y: fromY)
    let end = CGPoint(x: toX, y: toY)
    let n = max(4, min(40, steps))

    postTaggedEvent(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left))
    usleep(30_000)
    inputLock.lock(); heldMouseButtons.insert(.left); inputLock.unlock()
    postTaggedEvent(CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left))
    usleep(40_000)

    for i in 1...n {
        if isAborted() {
            _ = abortAllInput()
            return .failure(HelperError(code: "ABORTED", message: "拖拽已被中断"))
        }
        let t = Double(i) / Double(n)
        let cur = CGPoint(x: fromX + (toX - fromX) * t, y: fromY + (toY - fromY) * t)
        postTaggedEvent(CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left))
        usleep(16_000)
    }

    postTaggedEvent(CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left))
    inputLock.lock(); heldMouseButtons.remove(.left); inputLock.unlock()
    return .success(["dragged": true, "fromX": fromX, "fromY": fromY, "toX": toX, "toY": toY])
}

private func performTypeText(observationId: String?, ref: String?, text: String, clearFirst: Bool) -> Result<[String: Any], HelperError> {
    if isScreenLocked() { return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定")) }
    resetAbortFlag()

    if let r = ref, !r.isEmpty {
        guard let (el, _, _) = obsStore.lookup(observationId: observationId, ref: r) else {
            return .failure(HelperError(code: "STALE_OBSERVATION", message: "输入框引用已失效，请重新 observe"))
        }
        let role = axString(el, kAXRoleAttribute) ?? ""
        let subrole = axString(el, kAXSubroleAttribute) ?? ""
        let title = axString(el, kAXTitleAttribute) ?? ""
        let desc = axString(el, kAXDescriptionAttribute) ?? ""
        if isSensitiveElement(role: role, subrole: subrole, title: title, desc: desc) {
            return .failure(HelperError(code: "SENSITIVE_FIELD_BLOCKED", message: "禁止向密码或敏感输入框自动输入，请由用户接管"))
        }
        AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        usleep(50_000)

        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue {
            let newVal: String
            if clearFirst {
                newVal = text
            } else {
                let existing = axString(el, kAXValueAttribute) ?? ""
                newVal = existing + text
            }
            if AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, newVal as CFTypeRef) == .success {
                return .success(["typed": true, "method": "ax_value", "length": text.count])
            }
        }
    }

    // Fallback: Unicode CGEvent typing (never overwrites user clipboard!)
    let src = CGEventSource(stateID: .hidSystemState)
    if clearFirst {
        let aDown = CGEvent(keyboardEventSource: src, virtualKey: 0x00, keyDown: true)
        aDown?.flags = .maskCommand
        let aUp = CGEvent(keyboardEventSource: src, virtualKey: 0x00, keyDown: false)
        aUp?.flags = .maskCommand
        postTaggedEvent(aDown); usleep(20_000); postTaggedEvent(aUp); usleep(25_000)
        postTaggedEvent(CGEvent(keyboardEventSource: src, virtualKey: 0x33, keyDown: true))
        postTaggedEvent(CGEvent(keyboardEventSource: src, virtualKey: 0x33, keyDown: false))
        usleep(30_000)
    }

    let utf16 = Array(text.utf16)
    let chunkSize = 16
    var idx = 0
    while idx < utf16.count {
        if isAborted() { return .failure(HelperError(code: "ABORTED", message: "输入已被中断")) }
        var end = min(idx + chunkSize, utf16.count)
        // 避免在 UTF-16 高低代理对中间截断（如 emoji 等补充平面字符）
        if end < utf16.count && end > idx && (0xD800...0xDBFF).contains(utf16[end - 1]) {
            end -= 1
            if end == idx { end = min(idx + 2, utf16.count) }
        }
        let slice = Array(utf16[idx..<end])
        let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true)
        let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
        slice.withUnsafeBufferPointer { buf in
            if let base = buf.baseAddress {
                down?.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: base)
                up?.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: base)
            }
        }
        postTaggedEvent(down)
        usleep(12_000)
        postTaggedEvent(up)
        usleep(12_000)
        idx = end
    }
    return .success(["typed": true, "method": "cgevent_unicode", "length": text.count])
}

private let KEY_MAP: [String: CGKeyCode] = [
    "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07,
    "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10,
    "t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18,
    "9": 0x19, "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D, "]": 0x1E, "o": 0x1F, "u": 0x20,
    "[": 0x21, "i": 0x22, "p": 0x23, "enter": 0x24, "return": 0x24, "l": 0x25, "j": 0x26,
    "'": 0x27, "k": 0x28, ";": 0x29, "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E,
    ".": 0x2F, "tab": 0x30, "space": 0x31, "`": 0x32, "backspace": 0x33, "delete": 0x33,
    "escape": 0x35, "esc": 0x35, "forwarddelete": 0x75,
    "left": 0x7B, "arrowleft": 0x7B, "right": 0x7C, "arrowright": 0x7C,
    "down": 0x7D, "arrowdown": 0x7D, "up": 0x7E, "arrowup": 0x7E,
    "home": 0x73, "end": 0x77, "pageup": 0x74, "pagedown": 0x79,
]

private func pressKey(key: String, modifiers: [String]) -> Result<[String: Any], HelperError> {
    if isScreenLocked() { return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定")) }
    resetAbortFlag()
    guard let code = KEY_MAP[key.lowercased()] else {
        return .failure(HelperError(code: "UNSUPPORTED_KEY", message: "不支持的按键: \(key)"))
    }
    var flags: CGEventFlags = []
    for m in modifiers {
        switch m.lowercased() {
        case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: break
        }
    }
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true)
    let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)
    down?.flags = flags
    up?.flags = flags
    inputLock.lock(); heldKeyCodes.insert(code); inputLock.unlock()
    postTaggedEvent(down)
    usleep(30_000)
    postTaggedEvent(up)
    inputLock.lock(); heldKeyCodes.remove(code); inputLock.unlock()
    return .success(["pressed": true, "key": key, "modifiers": modifiers])
}

// ----------------- ScreenCaptureKit Window-Scoped Capture -----------------

private func analyzeFrame(_ image: CGImage) -> (isBlack: Bool, isBlank: Bool) {
    let w = image.width
    let h = image.height
    if w == 0 || h == 0 { return (true, true) }
    let sw = min(32, w)
    let sh = min(32, h)
    var buf = [UInt8](repeating: 0, count: sw * sh * 4)
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: &buf,
        width: sw,
        height: sh,
        bitsPerComponent: 8,
        bytesPerRow: sw * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return (false, false)
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: sw, height: sh))

    var maxLum: Int = 0
    var minLum: Int = 255
    for i in stride(from: 0, to: buf.count, by: 4) {
        let r = Int(buf[i])
        let g = Int(buf[i + 1])
        let b = Int(buf[i + 2])
        let lum = (r * 299 + g * 587 + b * 114) / 1000
        if lum > maxLum { maxLum = lum }
        if lum < minLum { minLum = lum }
    }
    let isBlack = maxLum <= 3
    let isBlank = (maxLum - minLum) <= 3
    return (isBlack, isBlank)
}

@available(macOS 14.0, *)
private func captureWindowSCK(windowId: Int, targetPid: Int32, maxWidth: Int = 1920) -> Result<CGImage, HelperError> {
    let sem = DispatchSemaphore(value: 0)
    var result: Result<CGImage, HelperError> = .failure(HelperError(code: "CAPTURE_TIMEOUT", message: "窗口截图超时"))

    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let scWin = content.windows.first(where: { Int($0.windowID) == windowId }) else {
                result = .failure(HelperError(code: "WINDOW_NOT_FOUND", message: "ScreenCaptureKit 未找到目标窗口"))
                sem.signal()
                return
            }
            // 默认按 1x 逻辑分辨率截取（像素与逻辑坐标 1:1 对应、体积降为 1/4、大幅提速并消除 2x 缩放错点）
            let logicalW = max(2.0, Double(scWin.frame.width))
            let logicalH = max(2.0, Double(scWin.frame.height))
            let downscale = logicalW > Double(maxWidth) ? Double(maxWidth) / logicalW : 1.0
            let cfg = SCStreamConfiguration()
            cfg.width = max(2, Int((logicalW * downscale).rounded()))
            cfg.height = max(2, Int((logicalH * downscale).rounded()))
            cfg.showsCursor = false
            cfg.capturesAudio = false

            // 优先使用同应用显示器裁剪过滤（同时捕获微信搜索下拉框/右键菜单/弹窗等同进程子浮窗，
            // 同时依然严格排除其他应用、桌面通知与 Flowship 悬浮条）；跨屏或找不到显示器时回落单窗过滤。
            let winCenter = CGPoint(x: scWin.frame.midX, y: scWin.frame.midY)
            let matchedDisplay = content.displays.first(where: { $0.frame.contains(winCenter) })
            let matchedApp = scWin.owningApplication
                ?? content.applications.first(where: { $0.processID == targetPid })

            let img: CGImage
            if let disp = matchedDisplay, let scApp = matchedApp {
                let inter = scWin.frame.intersection(disp.frame)
                if !inter.isNull && inter.width >= scWin.frame.width * 0.9 && inter.height >= scWin.frame.height * 0.9 {
                    let appFilter = SCContentFilter(display: disp, including: [scApp], exceptingWindows: [])
                    cfg.sourceRect = CGRect(
                        x: scWin.frame.origin.x - disp.frame.origin.x,
                        y: scWin.frame.origin.y - disp.frame.origin.y,
                        width: scWin.frame.width,
                        height: scWin.frame.height
                    )
                    cfg.scalesToFit = true
                    if let appImg = try? await SCScreenshotManager.captureImage(contentFilter: appFilter, configuration: cfg),
                       !analyzeFrame(appImg).isBlack {
                        img = appImg
                    } else {
                        let winCfg = SCStreamConfiguration()
                        winCfg.width = cfg.width
                        winCfg.height = cfg.height
                        winCfg.showsCursor = false
                        winCfg.capturesAudio = false
                        img = try await SCScreenshotManager.captureImage(
                            contentFilter: SCContentFilter(desktopIndependentWindow: scWin),
                            configuration: winCfg
                        )
                    }
                } else {
                    img = try await SCScreenshotManager.captureImage(
                        contentFilter: SCContentFilter(desktopIndependentWindow: scWin),
                        configuration: cfg
                    )
                }
            } else {
                img = try await SCScreenshotManager.captureImage(
                    contentFilter: SCContentFilter(desktopIndependentWindow: scWin),
                    configuration: cfg
                )
            }
            result = .success(img)
        } catch {
            result = .failure(HelperError(code: "CAPTURE_FAILED", message: error.localizedDescription))
        }
        sem.signal()
    }

    _ = sem.wait(timeout: .now() + 8.0)
    return result
}

private func captureWindow(windowId: Int, region: [String: Double]?, outputPath: String) -> Result<[String: Any], HelperError> {
    if isScreenLocked() {
        return .failure(HelperError(code: "SCREEN_LOCKED", message: "屏幕已锁定，停止截屏"))
    }
    if !CGPreflightScreenCaptureAccess() {
        return .failure(HelperError(code: "PERMISSION_DENIED_SCREEN_RECORDING", message: "缺少屏幕录制权限，请在系统设置中授权 Flowship"))
    }
    let wins = listWindows(pidFilter: nil, bundleIdFilter: nil)
    guard let win = wins.first(where: { ($0["windowId"] as? Int) == windowId }),
          let b = win["bounds"] as? [String: Double]
    else {
        return .failure(HelperError(code: "WINDOW_NOT_FOUND", message: "目标窗口不存在或不可见"))
    }
    let scale = (win["scaleFactor"] as? Double) ?? 2.0
    let targetPid = Int32((win["pid"] as? Int) ?? 0)
    let logicalW = b["width"] ?? 0
    let logicalH = b["height"] ?? 0

    let fullImg: CGImage
    if #available(macOS 14.0, *) {
        switch captureWindowSCK(windowId: windowId, targetPid: targetPid) {
        case .success(let img): fullImg = img
        case .failure(let err): return .failure(err)
        }
    } else {
        // macOS 13 降级：通过 dlsym 动态调用 CGWindowListCreateImage（兼容 macOS 15+ SDK 编译）
        typealias LegacyCaptureFn = @convention(c) (CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption) -> Unmanaged<CGImage>?
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGWindowListCreateImage") else {
            return .failure(HelperError(code: "UNSUPPORTED_OS", message: "当前系统缺少窗口截图接口，请升级至 macOS 14.0 及以上"))
        }
        let fn = unsafeBitCast(sym, to: LegacyCaptureFn.self)
        guard let unmanagedImg = fn(.null, .optionIncludingWindow, CGWindowID(windowId), [.boundsIgnoreFraming, .nominalResolution]) else {
            return .failure(HelperError(code: "CAPTURE_FAILED", message: "macOS 13 降级窗口截图失败，请检查屏幕录制权限"))
        }
        fullImg = unmanagedImg.takeRetainedValue()
    }

    var finalImg = fullImg
    if let reg = region,
       let rx = reg["x"], let ry = reg["y"], let rw = reg["width"], let rh = reg["height"],
       rw > 2, rh > 2 {
        let sx = Double(fullImg.width) / max(1.0, logicalW)
        let sy = Double(fullImg.height) / max(1.0, logicalH)
        let cropRect = CGRect(
            x: max(0, rx * sx),
            y: max(0, ry * sy),
            width: min(Double(fullImg.width) - max(0, rx * sx), rw * sx),
            height: min(Double(fullImg.height) - max(0, ry * sy), rh * sy)
        ).integral
        if cropRect.width >= 2, cropRect.height >= 2, let cropped = fullImg.cropping(to: cropRect) {
            finalImg = cropped
        }
    }

    let (isBlack, isBlank) = analyzeFrame(finalImg)
    let rep = NSBitmapImageRep(cgImage: finalImg)
    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        return .failure(HelperError(code: "CAPTURE_ENCODE_FAILED", message: "PNG 编码失败"))
    }

    let outURL = URL(fileURLWithPath: outputPath)
    do {
        try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try pngData.write(to: outURL, options: .atomic)
    } catch {
        return .failure(HelperError(code: "CAPTURE_WRITE_FAILED", message: error.localizedDescription))
    }

    let digest = SHA256.hash(data: pngData)
    let sha256 = digest.map { String(format: "%02x", $0) }.joined()
    let imageScale = logicalW > 0 ? Double(finalImg.width) / logicalW : 1.0

    return .success([
        "windowId": windowId,
        "appName": (win["appName"] as? String) ?? "",
        "windowTitle": (win["title"] as? String) ?? "",
        "windowBounds": b,
        "outputPath": outputPath,
        "width": finalImg.width,
        "height": finalImg.height,
        "logicalWidth": logicalW,
        "logicalHeight": logicalH,
        "scaleFactor": scale,
        "imageScale": (imageScale * 1000).rounded() / 1000,
        "blackFrame": isBlack,
        "isBlackFrame": isBlack,
        "isBlankFrame": isBlank,
        "bytes": pngData.count,
        "byteSize": pngData.count,
        "sha256": sha256,
    ])
}

// ----------------- Emergency Stop Hotkey Monitor (CGEventTap) -----------------

private final class UserInputMonitor {
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var monitorRunLoop: CFRunLoop?
    private var running = false
    private let lock = NSLock()
    private var lastEmitMs: Int64 = 0

    func start() -> Bool {
        lock.lock()
        if running {
            lock.unlock()
            return true
        }
        running = true
        lock.unlock()

        let sem = DispatchSemaphore(value: 0)
        var started = false

        let thread = Thread {
            // 仅监听键盘事件以响应全局急停快捷键 Cmd+Shift+Esc；日常动鼠标/点击/滚动/打字不自动触发接管
            let mask: CGEventMask = (1 << CGEventType.keyDown.rawValue)

            let refcon = Unmanaged.passUnretained(self).toOpaque()
            guard let eventTap = CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .listenOnly,
                eventsOfInterest: mask,
                callback: { _, type, event, userInfo in
                    guard let info = userInfo else { return Unmanaged.passUnretained(event) }
                    let mon = Unmanaged<UserInputMonitor>.fromOpaque(info).takeUnretainedValue()
                    mon.handleEvent(type: type, event: event)
                    return Unmanaged.passUnretained(event)
                },
                userInfo: refcon
            ) else {
                started = false
                sem.signal()
                return
            }

            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, eventTap, 0)
            let rl = CFRunLoopGetCurrent()
            self.lock.lock()
            self.tap = eventTap
            self.runLoopSource = source
            self.monitorRunLoop = rl
            self.lock.unlock()

            CFRunLoopAddSource(rl, source, .commonModes)
            CGEvent.tapEnable(tap: eventTap, enable: true)
            started = true
            sem.signal()
            CFRunLoopRun()
        }
        thread.start()
        _ = sem.wait(timeout: .now() + 2.0)
        if !started {
            lock.lock(); running = false; lock.unlock()
        }
        return started
    }

    func stop() {
        lock.lock()
        let rl = monitorRunLoop
        let t = tap
        let s = runLoopSource
        monitorRunLoop = nil
        tap = nil
        runLoopSource = nil
        running = false
        lock.unlock()

        if let t = t { CGEvent.tapEnable(tap: t, enable: false) }
        if let rl = rl, let s = s {
            CFRunLoopRemoveSource(rl, s, .commonModes)
            CFRunLoopStop(rl)
        }
    }

    private func handleEvent(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            lock.lock()
            let t = tap
            lock.unlock()
            if let t = t { CGEvent.tapEnable(tap: t, enable: true) }
            return
        }
        let tag = event.getIntegerValueField(.eventSourceUserData)
        if tag == FLOWSHIP_SYNTHETIC_TAG {
            return
        }
        guard type == .keyDown else { return }

        let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
        let flags = event.flags
        guard keyCode == 0x35 && flags.contains(.maskCommand) && flags.contains(.maskShift) else {
            return
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        lock.lock()
        if nowMs - lastEmitMs < 250 {
            lock.unlock()
            return
        }
        lastEmitMs = nowMs
        lock.unlock()

        emitJSON([
            "event": "emergency_stop",
            "kind": "keyboard",
            "ts": nowMs,
        ])
    }
}

private let userMonitor = UserInputMonitor()

// ----------------- Main JSON-Lines RPC Loop -----------------

private enum AppPidFilter {
    case none
    case matched(Int32)
    case notRunning(String)
}

private func resolveAppFilter(_ appName: String?) -> AppPidFilter {
    guard let q = appName?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty else { return .none }
    let matches = findApps(query: q, bundleId: nil, runningOnly: true)
    if let first = matches.first, let p = first["pid"] as? Int {
        return .matched(Int32(p))
    }
    return .notRunning(q)
}

private func setClipboardFile(_ filePath: String) -> Result<[String: Any], HelperError> {
    guard FileManager.default.fileExists(atPath: filePath) else {
        return .failure(HelperError(code: "FILE_NOT_FOUND", message: "附件文件不存在: \(filePath)"))
    }
    let url = URL(fileURLWithPath: filePath)
    let pb = NSPasteboard.general
    pb.clearContents()
    let wrote = pb.writeObjects([url as NSURL])
    if !wrote {
        return .failure(HelperError(code: "CLIPBOARD_ERROR", message: "写入系统剪贴板失败"))
    }
    return .success(["ok": true, "filePath": filePath])
}

private func handleCommand(_ req: [String: Any]) {
    let id = req["id"]
    guard let cmd = req["cmd"] as? String else {
        replyError(id, "INVALID_REQUEST", "missing cmd")
        return
    }
    let params = (req["args"] as? [String: Any]) ?? (req["params"] as? [String: Any]) ?? [:]

    switch cmd {
    case "ping":
        replyOK(id, ["version": "1", "platform": "darwin", "pid": Int(ProcessInfo.processInfo.processIdentifier)])

    case "check_permissions":
        replyOK(id, checkPermissions())

    case "find_app":
        let query = (params["query"] as? String) ?? (params["app"] as? String)
        let bid = params["bundleId"] as? String
        let runningOnly = (params["runningOnly"] as? Bool) ?? false
        let apps = findApps(query: query, bundleId: bid, runningOnly: runningOnly)
        replyOK(id, ["apps": apps])

    case "open_app":
        let bid = params["bundleId"] as? String
        let appPath = params["appPath"] as? String
        let query = (params["query"] as? String) ?? (params["app"] as? String)
        switch openApp(bundleId: bid, appPath: appPath, query: query) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "list_windows":
        let explicitPid = (params["pid"] as? NSNumber)?.int32Value
        let bid = params["bundleId"] as? String
        if explicitPid == nil {
            if case .notRunning = resolveAppFilter(params["app"] as? String) {
                replyOK(id, ["windows": [], "frontmostApp": frontmostAppInfo()])
                return
            }
        }
        let pidVal: Int32?
        if let ep = explicitPid {
            pidVal = ep
        } else if case .matched(let p) = resolveAppFilter(params["app"] as? String) {
            pidVal = p
        } else {
            pidVal = nil
        }
        let wins = listWindows(pidFilter: pidVal, bundleIdFilter: bid)
        replyOK(id, ["windows": wins, "frontmostApp": frontmostAppInfo()])

    case "focus_window":
        let explicitPid = (params["pid"] as? NSNumber)?.int32Value
        let bid = params["bundleId"] as? String
        let wid = (params["windowId"] as? NSNumber)?.intValue
        var pidVal: Int32? = explicitPid
        if pidVal == nil && wid == nil {
            switch resolveAppFilter(params["app"] as? String) {
            case .matched(let p): pidVal = p
            case .notRunning(let name):
                replyError(id, "WINDOW_NOT_FOUND", "目标应用 \(name) 当前未运行或没有可见窗口")
                return
            case .none: pidVal = nil
            }
        }
        switch focusWindow(pid: pidVal, bundleId: bid, windowId: wid) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "observe":
        let explicitPid = (params["pid"] as? NSNumber)?.int32Value
        let bid = params["bundleId"] as? String
        let wid = (params["windowId"] as? NSNumber)?.intValue
        var pidVal: Int32? = explicitPid
        if pidVal == nil && wid == nil {
            switch resolveAppFilter(params["app"] as? String) {
            case .matched(let p): pidVal = p
            case .notRunning(let name):
                replyError(id, "WINDOW_NOT_FOUND", "目标应用 \(name) 当前未运行或没有可见窗口")
                return
            case .none: pidVal = nil
            }
        }
        let maxDepth = (params["maxDepth"] as? NSNumber)?.intValue ?? 6
        let maxNodes = (params["maxNodes"] as? NSNumber)?.intValue ?? 120
        switch observeWindow(pid: pidVal, bundleId: bid, windowId: wid, maxDepth: maxDepth, maxNodes: maxNodes) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "invoke", "invoke_element":
        let oid = params["observationId"] as? String
        guard let ref = params["ref"] as? String, !ref.isEmpty else {
            replyError(id, "INVALID_PARAMS", "ref is required")
            return
        }
        let act = params["action"] as? String
        switch invokeElement(observationId: oid, ref: ref, action: act) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "click":
        guard let x = (params["x"] as? NSNumber)?.doubleValue,
              let y = (params["y"] as? NSNumber)?.doubleValue
        else {
            replyError(id, "INVALID_PARAMS", "x and y are required")
            return
        }
        let button = (params["button"] as? String) ?? "left"
        let defaultCount = button.lowercased() == "double" ? 2 : 1
        let clickCount = (params["clickCount"] as? NSNumber)?.intValue ?? defaultCount
        switch clickPoint(x: x, y: y, button: button, clickCount: clickCount) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "scroll":
        let cur = CGEvent(source: nil)?.location ?? .zero
        let x = (params["x"] as? NSNumber)?.doubleValue ?? Double(cur.x)
        let y = (params["y"] as? NSNumber)?.doubleValue ?? Double(cur.y)
        let dx = (params["deltaX"] as? NSNumber)?.int32Value ?? 0
        let dy = (params["deltaY"] as? NSNumber)?.int32Value ?? -3
        switch scrollAt(x: x, y: y, deltaX: dx, deltaY: dy) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "drag":
        guard let fx = ((params["fromX"] ?? params["x"]) as? NSNumber)?.doubleValue,
              let fy = ((params["fromY"] ?? params["y"]) as? NSNumber)?.doubleValue,
              let tx = ((params["toX"] ?? params["endX"]) as? NSNumber)?.doubleValue,
              let ty = ((params["toY"] ?? params["endY"]) as? NSNumber)?.doubleValue
        else {
            replyError(id, "INVALID_PARAMS", "fromX/x, fromY/y, toX/endX, toY/endY are required")
            return
        }
        let steps = (params["steps"] as? NSNumber)?.intValue ?? 12
        switch dragPoints(fromX: fx, fromY: fy, toX: tx, toY: ty, steps: steps) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "type_text":
        guard let text = params["text"] as? String else {
            replyError(id, "INVALID_PARAMS", "text is required")
            return
        }
        let oid = params["observationId"] as? String
        let ref = params["ref"] as? String
        let clearFirst = (params["clearFirst"] as? Bool) ?? false
        switch performTypeText(observationId: oid, ref: ref, text: text, clearFirst: clearFirst) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "key", "press_key":
        guard let key = params["key"] as? String, !key.isEmpty else {
            replyError(id, "INVALID_PARAMS", "key is required")
            return
        }
        let mods = (params["modifiers"] as? [String]) ?? []
        switch pressKey(key: key, modifiers: mods) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "capture", "capture_window":
        guard let outputPath = params["outputPath"] as? String, !outputPath.isEmpty else {
            replyError(id, "INVALID_PARAMS", "outputPath is required")
            return
        }
        var wid = (params["windowId"] as? NSNumber)?.intValue
        if wid == nil {
            let pidVal: Int32?
            switch resolveAppFilter(params["app"] as? String) {
            case .matched(let p): pidVal = p
            case .notRunning(let name):
                replyError(id, "WINDOW_NOT_FOUND", "目标应用 \(name) 当前未运行或没有可截取窗口")
                return
            case .none: pidVal = nil
            }
            let wins = listWindows(pidFilter: pidVal, bundleIdFilter: nil)
            wid = (wins.first(where: { ($0["isFocused"] as? Bool) == true }) ?? wins.first)?["windowId"] as? Int
        }
        guard let targetWid = wid else {
            replyError(id, "WINDOW_NOT_FOUND", "未找到可截取的目标窗口")
            return
        }
        var region: [String: Double]? = nil
        if let rawReg = params["region"] as? [String: Any],
           let rx = (rawReg["x"] as? NSNumber)?.doubleValue,
           let ry = (rawReg["y"] as? NSNumber)?.doubleValue,
           let rw = (rawReg["width"] as? NSNumber)?.doubleValue,
           let rh = (rawReg["height"] as? NSNumber)?.doubleValue {
            region = ["x": rx, "y": ry, "width": rw, "height": rh]
        }
        switch captureWindow(windowId: targetWid, region: region, outputPath: outputPath) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "clipboard_set_file":
        guard let fp = params["filePath"] as? String, !fp.isEmpty else {
            replyError(id, "INVALID_PARAMS", "filePath is required")
            return
        }
        switch setClipboardFile(fp) {
        case .success(let res): replyOK(id, res)
        case .failure(let err): replyError(id, err.code, err.message)
        }

    case "set_input_monitoring":
        let enabled = (params["enabled"] as? Bool) ?? false
        if enabled {
            let ok = userMonitor.start()
            replyOK(id, ["monitoring": ok])
        } else {
            userMonitor.stop()
            replyOK(id, ["monitoring": false])
        }

    case "start_monitor":
        let ok = userMonitor.start()
        replyOK(id, ["monitoring": ok])

    case "stop_monitor":
        userMonitor.stop()
        replyOK(id, ["monitoring": false])

    case "abort_input":
        obsStore.clear()
        replyOK(id, abortAllInput())

    case "quit":
        userMonitor.stop()
        _ = abortAllInput()
        replyOK(id, ["bye": true])
        exit(0)

    default:
        replyError(id, "UNKNOWN_COMMAND", "未知命令: \(cmd)")
    }
}

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
        replyError(nil, "INVALID_JSON", "无法解析 JSON 请求")
        continue
    }
    handleCommand(obj)
}
userMonitor.stop()
_ = abortAllInput()
