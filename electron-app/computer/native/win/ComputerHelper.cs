using System;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;
#if NET8_0_OR_GREATER
using System.Text.Json;
#else
using System.Web.Script.Serialization;
#endif

namespace FlowshipComputerHelper
{
    public static class Program
    {
        private const long FLOWSHIP_SYNTHETIC_TAG = 0x464C5753; // "FLWS"
        private static readonly object StdoutLock = new object();
        private static readonly object ObsLock = new object();
        private static readonly object InputLock = new object();

        private static string _obsId = "";
        private static int _obsPid = 0;
        private static long _obsHwnd = 0;
        private static Dictionary<string, AutomationElement> _obsElements = new Dictionary<string, AutomationElement>();
        private static volatile bool _inputAborted = false;
        private static readonly HashSet<ushort> _heldKeys = new HashSet<ushort>();
        private static readonly HashSet<string> _heldButtons = new HashSet<string>();

        private static readonly UserInputMonitor _monitor = new UserInputMonitor();

        private static readonly Dictionary<string, string[]> CommonAppAliases = new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase)
        {
            { "微信", new[] { "WeChat", "Weixin" } },
            { "wechat", new[] { "WeChat", "Weixin" } },
            { "cursor", new[] { "Cursor" } },
            { "vscode", new[] { "Code", "Visual Studio Code" } },
            { "vs code", new[] { "Code", "Visual Studio Code" } },
            { "visual studio code", new[] { "Code", "Visual Studio Code" } },
            { "trae", new[] { "Trae" } },
            { "windsurf", new[] { "Windsurf" } },
            { "记事本", new[] { "notepad", "Notepad" } },
            { "notepad", new[] { "notepad", "Notepad" } },
            { "资源管理器", new[] { "explorer", "Explorer" } },
            { "explorer", new[] { "explorer", "Explorer" } },
            { "终端", new[] { "WindowsTerminal", "wt", "cmd", "powershell" } },
            { "terminal", new[] { "WindowsTerminal", "wt", "cmd", "powershell" } },
            { "chrome", new[] { "chrome", "Google Chrome" } },
            { "edge", new[] { "msedge", "Microsoft Edge" } },
            { "飞书", new[] { "Feishu", "Lark" } },
            { "feishu", new[] { "Feishu", "Lark" } }
        };

        private static readonly string[] SensitiveKeywords = new[]
        {
            "password", "passcode", "密码", "口令", "验证码", "支付密码", "otp", "2fa", "token", "secret"
        };

        [STAThread]
        public static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            RunLoop();
        }

        private static long UtcNowMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        public static void RunLoop()
        {
            try
            {
                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    string trimmed = line.Trim();
                    if (trimmed.Length == 0) continue;
                    Dictionary<string, object> req;
                    try
                    {
                        req = ParseJsonObject(trimmed);
                    }
                    catch
                    {
                        ReplyError(null, "INVALID_JSON", "无法解析 JSON 请求");
                        continue;
                    }
                    if (req == null)
                    {
                        ReplyError(null, "INVALID_JSON", "无法解析 JSON 请求");
                        continue;
                    }
                    HandleCommand(req);
                }
            }
            finally
            {
                _monitor.Stop();
                AbortAllInput();
            }
        }

        // ----------------- JSON Helpers (.NET Framework & .NET 8) -----------------

        private static Dictionary<string, object> ParseJsonObject(string json)
        {
#if NET8_0_OR_GREATER
            using (JsonDocument doc = JsonDocument.Parse(json))
            {
                if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;
                return (Dictionary<string, object>)ConvertJsonElement(doc.RootElement);
            }
#else
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            return ser.Deserialize<Dictionary<string, object>>(json);
#endif
        }

#if NET8_0_OR_GREATER
        private static object ConvertJsonElement(JsonElement el)
        {
            switch (el.ValueKind)
            {
                case JsonValueKind.Object:
                    var d = new Dictionary<string, object>();
                    foreach (JsonProperty p in el.EnumerateObject())
                    {
                        d[p.Name] = ConvertJsonElement(p.Value);
                    }
                    return d;
                case JsonValueKind.Array:
                    var list = new List<object>();
                    foreach (JsonElement item in el.EnumerateArray())
                    {
                        list.Add(ConvertJsonElement(item));
                    }
                    return list;
                case JsonValueKind.String:
                    return el.GetString();
                case JsonValueKind.Number:
                    long l;
                    if (el.TryGetInt64(out l)) return l;
                    return el.GetDouble();
                case JsonValueKind.True:
                    return true;
                case JsonValueKind.False:
                    return false;
                default:
                    return null;
            }
        }
#endif

        private static string SerializeJson(object obj)
        {
#if NET8_0_OR_GREATER
            return JsonSerializer.Serialize(obj);
#else
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            return ser.Serialize(obj);
#endif
        }

        internal static void EmitJson(Dictionary<string, object> obj)
        {
            lock (StdoutLock)
            {
                Console.WriteLine(SerializeJson(obj));
                Console.Out.Flush();
            }
        }

        private static void ReplyOk(object id, Dictionary<string, object> result)
        {
            var payload = new Dictionary<string, object>
            {
                { "ok", true },
                { "result", result ?? new Dictionary<string, object>() }
            };
            if (id != null) payload["id"] = id;
            EmitJson(payload);
        }

        private static void ReplyError(object id, string code, string message)
        {
            var err = new Dictionary<string, object>
            {
                { "code", code },
                { "message", message }
            };
            var payload = new Dictionary<string, object>
            {
                { "ok", false },
                { "error", err }
            };
            if (id != null) payload["id"] = id;
            EmitJson(payload);
        }

        // ----------------- Arg Extraction Helpers -----------------

        private static string GetStr(Dictionary<string, object> map, params string[] keys)
        {
            if (map == null) return null;
            foreach (string k in keys)
            {
                object v;
                if (map.TryGetValue(k, out v) && v != null)
                {
                    string s = Convert.ToString(v);
                    if (!string.IsNullOrEmpty(s)) return s;
                }
            }
            return null;
        }

        private static bool GetBool(Dictionary<string, object> map, string key, bool fallback)
        {
            if (map == null) return fallback;
            object v;
            if (!map.TryGetValue(key, out v) || v == null) return fallback;
            if (v is bool) return (bool)v;
            bool parsed;
            if (bool.TryParse(Convert.ToString(v), out parsed)) return parsed;
            return fallback;
        }

        private static double? GetDouble(Dictionary<string, object> map, params string[] keys)
        {
            if (map == null) return null;
            foreach (string k in keys)
            {
                object v;
                if (map.TryGetValue(k, out v) && v != null)
                {
                    double d;
                    if (double.TryParse(Convert.ToString(v), out d)) return d;
                }
            }
            return null;
        }

        private static long? GetLong(Dictionary<string, object> map, params string[] keys)
        {
            if (map == null) return null;
            foreach (string k in keys)
            {
                object v;
                if (map.TryGetValue(k, out v) && v != null)
                {
                    long l;
                    if (long.TryParse(Convert.ToString(v), out l)) return l;
                }
            }
            return null;
        }

        private static List<string> GetStringList(Dictionary<string, object> map, string key)
        {
            var res = new List<string>();
            if (map == null) return res;
            object v;
            if (!map.TryGetValue(key, out v) || v == null) return res;
            IEnumerable arr = v as IEnumerable;
            if (arr != null && !(v is string))
            {
                foreach (object item in arr)
                {
                    if (item != null) res.Add(Convert.ToString(item));
                }
            }
            return res;
        }

        // ----------------- Lock Screen & Permissions -----------------

        private static bool IsWorkstationLocked()
        {
            IntPtr hDesktop = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
            if (hDesktop == IntPtr.Zero)
            {
                return true;
            }
            CloseDesktop(hDesktop);
            return false;
        }

        private static Dictionary<string, object> CheckPermissions()
        {
            bool locked = IsWorkstationLocked();
            return new Dictionary<string, object>
            {
                { "platform", "win32" },
                { "accessibility", true },
                { "screenRecording", true },
                { "sessionLocked", locked },
                { "onConsole", !locked }
            };
        }

        // ----------------- App Discovery & Launch -----------------

        private static List<string> ExpandTerms(string query)
        {
            var terms = new List<string>();
            if (string.IsNullOrWhiteSpace(query)) return terms;
            string q = query.Trim().ToLowerInvariant();
            terms.Add(q);
            string[] aliases;
            if (CommonAppAliases.TryGetValue(q, out aliases))
            {
                foreach (string a in aliases)
                {
                    terms.Add(a.ToLowerInvariant());
                }
            }
            return terms;
        }

        private static List<Dictionary<string, object>> FindApps(string query, bool runningOnly)
        {
            var terms = ExpandTerms(query);
            var outList = new List<Dictionary<string, object>>();
            var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            IntPtr fgHwnd = GetForegroundWindow();
            uint fgPid = 0;
            if (fgHwnd != IntPtr.Zero) GetWindowThreadProcessId(fgHwnd, out fgPid);

            foreach (Process p in Process.GetProcesses())
            {
                try
                {
                    if (p.MainWindowHandle == IntPtr.Zero) continue;
                    string name = p.ProcessName ?? "";
                    string title = p.MainWindowTitle ?? "";
                    string exePath = "";
                    try { exePath = p.MainModule != null ? p.MainModule.FileName : ""; } catch { }

                    bool match = terms.Count == 0 || terms.Any(t =>
                        name.ToLowerInvariant().Contains(t) ||
                        title.ToLowerInvariant().Contains(t) ||
                        exePath.ToLowerInvariant().Contains(t));

                    if (!match) continue;
                    if (seenNames.Contains(name)) continue;
                    seenNames.Add(name);

                    outList.Add(new Dictionary<string, object>
                    {
                        { "name", name },
                        { "localizedName", string.IsNullOrEmpty(title) ? name : title },
                        { "bundleId", name },
                        { "bundlePath", exePath },
                        { "pid", p.Id },
                        { "running", true },
                        { "active", (uint)p.Id == fgPid }
                    });
                }
                catch { }
            }

            if (!runningOnly && terms.Count > 0)
            {
                // Scan Start Menu shortcuts for installed apps
                string[] startDirs = new[]
                {
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu),
                    Environment.GetFolderPath(Environment.SpecialFolder.StartMenu)
                };
                foreach (string dir in startDirs)
                {
                    if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) continue;
                    try
                    {
                        foreach (string lnk in Directory.GetFiles(dir, "*.lnk", SearchOption.AllDirectories))
                        {
                            string baseName = Path.GetFileNameWithoutExtension(lnk) ?? "";
                            if (seenNames.Contains(baseName)) continue;
                            bool match = terms.Any(t => baseName.ToLowerInvariant().Contains(t));
                            if (!match) continue;
                            seenNames.Add(baseName);
                            outList.Add(new Dictionary<string, object>
                            {
                                { "name", baseName },
                                { "localizedName", baseName },
                                { "bundleId", baseName },
                                { "bundlePath", lnk },
                                { "running", false },
                                { "active", false }
                            });
                            if (outList.Count >= 30) break;
                        }
                    }
                    catch { }
                }
            }

            return outList;
        }

        private static Dictionary<string, object> OpenApp(string appQuery, string appPath)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");

            // First check if already running
            if (!string.IsNullOrWhiteSpace(appQuery))
            {
                var running = FindApps(appQuery, true);
                if (running.Count > 0)
                {
                    var first = running[0];
                    int pid = Convert.ToInt32(first["pid"]);
                    FocusWindow(pid, null, null);
                    return first;
                }
            }

            string target = appPath;
            if (string.IsNullOrWhiteSpace(target) && !string.IsNullOrWhiteSpace(appQuery))
            {
                var found = FindApps(appQuery, false);
                if (found.Count > 0)
                {
                    target = Convert.ToString(found[0]["bundlePath"]);
                }
            }

            if (string.IsNullOrWhiteSpace(target) && !string.IsNullOrWhiteSpace(appQuery))
            {
                // Try direct executable name for common built-in apps (notepad, calc, mspaint, explorer)
                var terms = ExpandTerms(appQuery);
                string candidate = terms.Count > 1 ? terms[1] : appQuery.Trim();
                if (IsSafeExecutableName(candidate))
                {
                    target = candidate;
                }
            }

            if (string.IsNullOrWhiteSpace(target))
            {
                throw new HelperException("APP_NOT_FOUND", "未找到目标应用，请先确认已安装");
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = target;
            psi.UseShellExecute = true;
            Process proc = Process.Start(psi);
            Thread.Sleep(350);

            int launchedPid = proc != null ? proc.Id : 0;
            return new Dictionary<string, object>
            {
                { "appName", appQuery ?? Path.GetFileNameWithoutExtension(target) },
                { "localizedName", appQuery ?? Path.GetFileNameWithoutExtension(target) },
                { "bundlePath", target },
                { "pid", launchedPid },
                { "running", true },
                { "active", true }
            };
        }

        private static bool IsSafeExecutableName(string name)
        {
            if (string.IsNullOrWhiteSpace(name) || name.Length > 64) return false;
            foreach (char c in name)
            {
                if (!char.IsLetterOrDigit(c) && c != '-' && c != '_' && c != '.') return false;
            }
            return true;
        }

        // ----------------- Windows & Focus -----------------

        private static Dictionary<string, object> FrontmostAppInfo()
        {
            IntPtr fg = GetForegroundWindow();
            if (fg == IntPtr.Zero) return new Dictionary<string, object>();
            uint pid;
            GetWindowThreadProcessId(fg, out pid);
            string procName = "";
            try { procName = Process.GetProcessById((int)pid).ProcessName; } catch { }
            return new Dictionary<string, object>
            {
                { "pid", (int)pid },
                { "bundleId", procName },
                { "localizedName", procName },
                { "windowId", fg.ToInt64() }
            };
        }

        private static List<Dictionary<string, object>> ListWindows(int? pidFilter, string appFilter)
        {
            var terms = ExpandTerms(appFilter);
            IntPtr fg = GetForegroundWindow();
            var list = new List<Dictionary<string, object>>();

            EnumWindows((hwnd, lParam) =>
            {
                if (!IsWindowVisible(hwnd)) return true;
                RECT rect;
                if (!GetWindowRect(hwnd, out rect)) return true;
                int w = rect.Right - rect.Left;
                int h = rect.Bottom - rect.Top;
                if (w < 20 || h < 20) return true;

                uint pid;
                GetWindowThreadProcessId(hwnd, out pid);
                if (pidFilter.HasValue && (int)pid != pidFilter.Value) return true;

                string title = GetWindowTitle(hwnd);
                string procName = "";
                try { procName = Process.GetProcessById((int)pid).ProcessName; } catch { }

                if (terms.Count > 0)
                {
                    bool matched = terms.Any(t =>
                        procName.ToLowerInvariant().Contains(t) ||
                        title.ToLowerInvariant().Contains(t));
                    if (!matched) return true;
                }

                list.Add(new Dictionary<string, object>
                {
                    { "windowId", hwnd.ToInt64() },
                    { "pid", (int)pid },
                    { "bundleId", procName },
                    { "appName", procName },
                    { "title", title },
                    { "bounds", new Dictionary<string, object> { { "x", rect.Left }, { "y", rect.Top }, { "width", w }, { "height", h } } },
                    { "scaleFactor", 1.0 },
                    { "isOnScreen", !IsIconic(hwnd) },
                    { "isFocused", hwnd == fg }
                });
                return true;
            }, IntPtr.Zero);

            return list;
        }

        private static Dictionary<string, object> FocusWindow(int? pidFilter, string appFilter, long? windowId)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");
            var wins = ListWindows(pidFilter, appFilter);
            Dictionary<string, object> target = null;
            if (windowId.HasValue)
            {
                target = wins.FirstOrDefault(w => Convert.ToInt64(w["windowId"]) == windowId.Value);
            }
            if (target == null)
            {
                target = wins.FirstOrDefault();
            }
            if (target == null)
            {
                throw new HelperException("WINDOW_NOT_FOUND", "未找到目标应用窗口");
            }

            IntPtr hwnd = new IntPtr(Convert.ToInt64(target["windowId"]));
            if (IsIconic(hwnd))
            {
                ShowWindow(hwnd, SW_RESTORE);
            }
            SetForegroundWindow(hwnd);
            Thread.Sleep(150);

            return new Dictionary<string, object>
            {
                { "focused", GetForegroundWindow() == hwnd },
                { "frontmostApp", FrontmostAppInfo() },
                { "window", target }
            };
        }

        // ----------------- UI Automation Observation -----------------

        private static bool IsSensitiveElement(AutomationElement.AutomationElementInformation info)
        {
            if (info.IsPassword) return true;
            string combined = ((info.Name ?? "") + " " + (info.AutomationId ?? "") + " " + (info.HelpText ?? "")).ToLowerInvariant();
            foreach (string kw in SensitiveKeywords)
            {
                if (combined.Contains(kw)) return true;
            }
            return false;
        }

        private static Dictionary<string, object> ObserveWindow(int? pidFilter, string appFilter, long? windowId, int maxDepth, int maxNodes)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定，停止观察与操作");

            var wins = ListWindows(pidFilter, appFilter);
            Dictionary<string, object> target = null;
            if (windowId.HasValue)
            {
                target = wins.FirstOrDefault(w => Convert.ToInt64(w["windowId"]) == windowId.Value);
            }
            if (target == null)
            {
                target = wins.FirstOrDefault(w => Convert.ToBoolean(w["isFocused"])) ?? wins.FirstOrDefault();
            }
            if (target == null)
            {
                throw new HelperException("WINDOW_NOT_FOUND", "未找到可观察的目标窗口");
            }

            long hwndVal = Convert.ToInt64(target["windowId"]);
            int targetPid = Convert.ToInt32(target["pid"]);
            string appName = Convert.ToString(target["appName"]) ?? "";
            string winTitle = Convert.ToString(target["title"]) ?? "";
            string obsId = "obs_" + Guid.NewGuid().ToString("N").Substring(0, 12);

            var nodes = new List<Dictionary<string, object>>();
            var refMap = new Dictionary<string, AutomationElement>();
            bool sensitiveDetected = false;
            bool axAvailable = true;

            try
            {
                AutomationElement root = AutomationElement.FromHandle(new IntPtr(hwndVal));
                if (root != null)
                {
                    int counter = 0;
                    WalkAutomationTree(root, 0, maxDepth, maxNodes, ref counter, nodes, refMap, ref sensitiveDetected);
                }
                else
                {
                    axAvailable = false;
                }
            }
            catch
            {
                axAvailable = false;
            }

            lock (ObsLock)
            {
                _obsId = obsId;
                _obsPid = targetPid;
                _obsHwnd = hwndVal;
                _obsElements = refMap;
            }

            return new Dictionary<string, object>
            {
                { "observationId", obsId },
                { "ts", UtcNowMs() },
                { "appName", appName },
                { "bundleId", appName },
                { "windowId", hwndVal },
                { "windowTitle", winTitle },
                { "windowBounds", target["bounds"] },
                { "frontmostApp", FrontmostAppInfo() },
                { "window", target },
                { "axAvailable", axAvailable },
                { "sensitiveFieldDetected", sensitiveDetected },
                { "elementCount", nodes.Count },
                { "elements", nodes }
            };
        }

        private static void WalkAutomationTree(
            AutomationElement el,
            int depth,
            int maxDepth,
            int maxNodes,
            ref int counter,
            List<Dictionary<string, object>> nodes,
            Dictionary<string, AutomationElement> refMap,
            ref bool sensitiveDetected)
        {
            if (el == null || depth > maxDepth || nodes.Count >= maxNodes) return;

            try
            {
                var info = el.Current;
                string role = info.ControlType != null ? info.ControlType.ProgrammaticName : "";
                string title = info.Name ?? "";
                bool sensitive = IsSensitiveElement(info);
                if (sensitive) sensitiveDetected = true;

                string valuePreview = "";
                if (sensitive)
                {
                    valuePreview = "[已隐藏敏感输入]";
                }
                else
                {
                    object vpObj;
                    if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vpObj))
                    {
                        ValuePattern vp = vpObj as ValuePattern;
                        if (vp != null)
                        {
                            valuePreview = vp.Current.Value ?? "";
                            if (valuePreview.Length > 240) valuePreview = valuePreview.Substring(0, 240) + "…";
                        }
                    }
                }

                Rect r = info.BoundingRectangle;
                bool hasBounds = !r.IsEmpty && !double.IsInfinity(r.X) && !double.IsInfinity(r.Y) && r.Width > 0 && r.Height > 0;
                bool interesting = !string.IsNullOrEmpty(title) || !string.IsNullOrEmpty(valuePreview) ||
                    role.EndsWith("Button") || role.EndsWith("Edit") || role.EndsWith("Document") ||
                    role.EndsWith("MenuItem") || role.EndsWith("TabItem") || role.EndsWith("ListItem") ||
                    role.EndsWith("CheckBox") || role.EndsWith("RadioButton") || role.EndsWith("Hyperlink");

                if (interesting && hasBounds)
                {
                    counter++;
                    string rId = "el_" + counter;
                    refMap[rId] = el;
                    var item = new Dictionary<string, object>
                    {
                        { "ref", rId },
                        { "role", role },
                        { "title", title },
                        { "depth", depth },
                        { "enabled", info.IsEnabled },
                        { "focused", info.HasKeyboardFocus },
                        { "sensitive", sensitive },
                        { "bounds", new Dictionary<string, object>
                            {
                                { "x", Math.Round(r.X) },
                                { "y", Math.Round(r.Y) },
                                { "width", Math.Round(r.Width) },
                                { "height", Math.Round(r.Height) }
                            }
                        }
                    };
                    if (!string.IsNullOrEmpty(valuePreview)) item["valuePreview"] = valuePreview;
                    nodes.Add(item);
                }

                TreeWalker walker = TreeWalker.ControlViewWalker;
                AutomationElement child = walker.GetFirstChild(el);
                while (child != null && nodes.Count < maxNodes)
                {
                    WalkAutomationTree(child, depth + 1, maxDepth, maxNodes, ref counter, nodes, refMap, ref sensitiveDetected);
                    child = walker.GetNextSibling(child);
                }
            }
            catch { }
        }

        // ----------------- Tagged Input Synthesis (SendInput) -----------------

        private static Dictionary<string, object> InvokeElement(string obsId, string refId)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");
            AutomationElement el = LookupObservedElement(obsId, refId);
            if (el == null) throw new HelperException("STALE_OBSERVATION", "控件引用已失效，请先重新 observe");

            if (IsSensitiveElement(el.Current))
            {
                throw new HelperException("SENSITIVE_FIELD_BLOCKED", "禁止自动操作密码/敏感输入框，请由用户接管");
            }

            object ipObj;
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out ipObj) && ipObj is InvokePattern)
            {
                ((InvokePattern)ipObj).Invoke();
                return new Dictionary<string, object> { { "invoked", true }, { "ref", refId }, { "method", "uia_invoke" } };
            }

            Rect r = el.Current.BoundingRectangle;
            if (!r.IsEmpty && r.Width > 1 && r.Height > 1)
            {
                var res = ClickPoint(r.X + r.Width / 2.0, r.Y + r.Height / 2.0, "left", 1);
                res["ref"] = refId;
                res["method"] = "uia_bounds_click";
                return res;
            }
            throw new HelperException("AX_INVOKE_FAILED", "控件不支持直接触发且无有效坐标");
        }

        private static AutomationElement LookupObservedElement(string obsId, string refId)
        {
            lock (ObsLock)
            {
                if (!string.IsNullOrEmpty(obsId) && obsId != _obsId) return null;
                AutomationElement el;
                if (_obsElements.TryGetValue(refId, out el)) return el;
                return null;
            }
        }

        private static Dictionary<string, object> ClickPoint(double x, double y, string button, int clickCount)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");
            _inputAborted = false;

            string btn = (button ?? "left").ToLowerInvariant();
            int count = btn == "double" ? 2 : Math.Max(1, Math.Min(3, clickCount));
            bool isRight = btn == "right";

            MoveMouseAbsolute(x, y);
            Thread.Sleep(25);

            for (int i = 0; i < count; i++)
            {
                if (_inputAborted) throw new HelperException("ABORTED", "操作已被中断");
                uint downFlag = isRight ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
                uint upFlag = isRight ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;

                lock (InputLock) { _heldButtons.Add(isRight ? "right" : "left"); }
                SendMouseFlag(downFlag, 0);
                Thread.Sleep(35);
                SendMouseFlag(upFlag, 0);
                lock (InputLock) { _heldButtons.Remove(isRight ? "right" : "left"); }
                if (i + 1 < count) Thread.Sleep(60);
            }

            return new Dictionary<string, object>
            {
                { "clicked", true },
                { "x", x },
                { "y", y },
                { "button", button ?? "left" },
                { "clickCount", count }
            };
        }

        private static Dictionary<string, object> ScrollAt(double? x, double? y, int deltaX, int deltaY)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");
            _inputAborted = false;

            if (x.HasValue && y.HasValue)
            {
                MoveMouseAbsolute(x.Value, y.Value);
                Thread.Sleep(20);
            }
            if (deltaY != 0)
            {
                SendMouseFlag(MOUSEEVENTF_WHEEL, deltaY * 120);
            }
            if (deltaX != 0)
            {
                SendMouseFlag(MOUSEEVENTF_HWHEEL, deltaX * 120);
            }
            return new Dictionary<string, object>
            {
                { "scrolled", true },
                { "deltaX", deltaX },
                { "deltaY", deltaY }
            };
        }

        private static Dictionary<string, object> DragPoints(double fx, double fy, double tx, double ty, int steps)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");
            _inputAborted = false;
            int n = Math.Max(4, Math.Min(40, steps));

            MoveMouseAbsolute(fx, fy);
            Thread.Sleep(30);
            lock (InputLock) { _heldButtons.Add("left"); }
            SendMouseFlag(MOUSEEVENTF_LEFTDOWN, 0);
            Thread.Sleep(40);

            for (int i = 1; i <= n; i++)
            {
                if (_inputAborted)
                {
                    AbortAllInput();
                    throw new HelperException("ABORTED", "拖拽已被中断");
                }
                double t = (double)i / n;
                MoveMouseAbsolute(fx + (tx - fx) * t, fy + (ty - fy) * t);
                Thread.Sleep(16);
            }

            SendMouseFlag(MOUSEEVENTF_LEFTUP, 0);
            lock (InputLock) { _heldButtons.Remove("left"); }
            return new Dictionary<string, object>
            {
                { "dragged", true },
                { "fromX", fx },
                { "fromY", fy },
                { "toX", tx },
                { "toY", ty }
            };
        }

        private static Dictionary<string, object> PerformTypeText(string obsId, string refId, string text, bool clearFirst)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");
            _inputAborted = false;

            if (!string.IsNullOrEmpty(refId))
            {
                AutomationElement el = LookupObservedElement(obsId, refId);
                if (el == null) throw new HelperException("STALE_OBSERVATION", "输入框引用已失效，请重新 observe");
                if (IsSensitiveElement(el.Current))
                {
                    throw new HelperException("SENSITIVE_FIELD_BLOCKED", "禁止向密码或敏感输入框自动输入，请由用户接管");
                }
                try { el.SetFocus(); } catch { }
                Thread.Sleep(40);

                object vpObj;
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vpObj) && vpObj is ValuePattern)
                {
                    ValuePattern vp = (ValuePattern)vpObj;
                    if (!vp.Current.IsReadOnly)
                    {
                        string nextVal = clearFirst ? text : ((vp.Current.Value ?? "") + text);
                        vp.SetValue(nextVal);
                        return new Dictionary<string, object> { { "typed", true }, { "method", "uia_value" }, { "length", text.Length } };
                    }
                }
            }

            if (clearFirst)
            {
                PressKey("a", new List<string> { "ctrl" });
                Thread.Sleep(25);
                PressKey("backspace", new List<string>());
                Thread.Sleep(25);
            }

            // Unicode SendInput typing (never overwrites user clipboard)
            foreach (char ch in text)
            {
                if (_inputAborted) throw new HelperException("ABORTED", "输入已被中断");
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    PressKey("return", new List<string> { "shift" });
                    continue;
                }
                SendUnicodeChar(ch);
                Thread.Sleep(8);
            }

            return new Dictionary<string, object>
            {
                { "typed", true },
                { "method", "sendinput_unicode" },
                { "length", text.Length }
            };
        }

        private static readonly Dictionary<string, ushort> VkMap = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
        {
            { "return", 0x0D }, { "enter", 0x0D },
            { "tab", 0x09 }, { "space", 0x20 },
            { "backspace", 0x08 }, { "delete", 0x2E }, { "forwarddelete", 0x2E },
            { "escape", 0x1B }, { "esc", 0x1B },
            { "left", 0x25 }, { "arrowleft", 0x25 },
            { "up", 0x26 }, { "arrowup", 0x26 },
            { "right", 0x27 }, { "arrowright", 0x27 },
            { "down", 0x28 }, { "arrowdown", 0x28 },
            { "home", 0x24 }, { "end", 0x23 },
            { "pageup", 0x21 }, { "pagedown", 0x22 }
        };

        private static ushort ResolveVk(string key)
        {
            ushort vk;
            if (VkMap.TryGetValue(key, out vk)) return vk;
            if (key.Length == 1)
            {
                char c = char.ToUpperInvariant(key[0]);
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
            }
            return 0;
        }

        private static Dictionary<string, object> PressKey(string key, List<string> modifiers)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定");
            _inputAborted = false;

            ushort vk = ResolveVk(key);
            if (vk == 0) throw new HelperException("UNSUPPORTED_KEY", "不支持的按键: " + key);

            var modVks = new List<ushort>();
            foreach (string m in modifiers ?? new List<string>())
            {
                string ml = m.ToLowerInvariant();
                if (ml == "ctrl" || ml == "control" || ml == "cmd" || ml == "command") modVks.Add(0x11); // VK_CONTROL
                else if (ml == "alt" || ml == "option" || ml == "opt") modVks.Add(0x12); // VK_MENU
                else if (ml == "shift") modVks.Add(0x10); // VK_SHIFT
                else if (ml == "win" || ml == "meta" || ml == "super") modVks.Add(0x5B); // VK_LWIN
            }

            foreach (ushort mv in modVks)
            {
                lock (InputLock) { _heldKeys.Add(mv); }
                SendVk(mv, false);
            }
            lock (InputLock) { _heldKeys.Add(vk); }
            SendVk(vk, false);
            Thread.Sleep(30);
            SendVk(vk, true);
            lock (InputLock) { _heldKeys.Remove(vk); }

            for (int i = modVks.Count - 1; i >= 0; i--)
            {
                SendVk(modVks[i], true);
                lock (InputLock) { _heldKeys.Remove(modVks[i]); }
            }

            return new Dictionary<string, object>
            {
                { "pressed", true },
                { "key", key },
                { "modifiers", modifiers ?? new List<string>() }
            };
        }

        private static Dictionary<string, object> AbortAllInput()
        {
            _inputAborted = true;
            ushort[] keys;
            string[] buttons;
            lock (InputLock)
            {
                keys = _heldKeys.ToArray();
                buttons = _heldButtons.ToArray();
                _heldKeys.Clear();
                _heldButtons.Clear();
            }
            foreach (ushort k in keys) SendVk(k, true);
            foreach (string b in buttons)
            {
                SendMouseFlag(b == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP, 0);
            }
            return new Dictionary<string, object>
            {
                { "aborted", true },
                { "releasedKeys", keys.Length },
                { "releasedButtons", buttons.Length }
            };
        }

        // ----------------- Window-Scoped Capture -----------------

        private static Dictionary<string, object> CaptureWindow(string appFilter, long? windowId, string outputPath)
        {
            if (IsWorkstationLocked()) throw new HelperException("SCREEN_LOCKED", "屏幕已锁定，停止截屏");

            var wins = ListWindows(null, appFilter);
            Dictionary<string, object> target = null;
            if (windowId.HasValue)
            {
                target = wins.FirstOrDefault(w => Convert.ToInt64(w["windowId"]) == windowId.Value);
            }
            if (target == null)
            {
                target = wins.FirstOrDefault(w => Convert.ToBoolean(w["isFocused"])) ?? wins.FirstOrDefault();
            }
            if (target == null)
            {
                throw new HelperException("WINDOW_NOT_FOUND", "目标窗口不存在或不可见");
            }

            long hwndVal = Convert.ToInt64(target["windowId"]);
            IntPtr hwnd = new IntPtr(hwndVal);
            RECT rect;
            if (!GetWindowRect(hwnd, out rect))
            {
                throw new HelperException("WINDOW_NOT_FOUND", "无法获取窗口边界");
            }
            int w = Math.Max(2, rect.Right - rect.Left);
            int h = Math.Max(2, rect.Bottom - rect.Top);

            using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    IntPtr hdc = g.GetHdc();
                    bool printed = false;
                    try
                    {
                        printed = PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT);
                    }
                    finally
                    {
                        g.ReleaseHdc(hdc);
                    }
                    if (!printed)
                    {
                        g.CopyFromScreen(rect.Left, rect.Top, 0, 0, new System.Drawing.Size(w, h), CopyPixelOperation.SourceCopy);
                    }
                }

                bool isBlack;
                bool isBlank;
                AnalyzeBitmap(bmp, out isBlack, out isBlank);

                string dir = Path.GetDirectoryName(outputPath);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                string tmp = outputPath + ".tmp";
                bmp.Save(tmp, ImageFormat.Png);
                if (File.Exists(outputPath)) File.Delete(outputPath);
                File.Move(tmp, outputPath);

                byte[] pngBytes = File.ReadAllBytes(outputPath);
                string sha256;
                using (SHA256 sha = SHA256.Create())
                {
                    sha256 = BitConverter.ToString(sha.ComputeHash(pngBytes)).Replace("-", "").ToLowerInvariant();
                }

                return new Dictionary<string, object>
                {
                    { "windowId", hwndVal },
                    { "appName", Convert.ToString(target["appName"]) ?? "" },
                    { "windowTitle", Convert.ToString(target["title"]) ?? "" },
                    { "outputPath", outputPath },
                    { "width", bmp.Width },
                    { "height", bmp.Height },
                    { "bytes", pngBytes.Length },
                    { "byteSize", pngBytes.Length },
                    { "sha256", sha256 },
                    { "blackFrame", isBlack },
                    { "isBlackFrame", isBlack },
                    { "isBlankFrame", isBlank }
                };
            }
        }

        private static void AnalyzeBitmap(Bitmap bmp, out bool isBlack, out bool isBlank)
        {
            int stepX = Math.Max(1, bmp.Width / 32);
            int stepY = Math.Max(1, bmp.Height / 32);
            int maxLum = 0;
            int minLum = 255;
            for (int y = 0; y < bmp.Height; y += stepY)
            {
                for (int x = 0; x < bmp.Width; x += stepX)
                {
                    Color c = bmp.GetPixel(x, y);
                    int lum = (c.R * 299 + c.G * 587 + c.B * 114) / 1000;
                    if (lum > maxLum) maxLum = lum;
                    if (lum < minLum) minLum = lum;
                }
            }
            isBlack = maxLum <= 3;
            isBlank = (maxLum - minLum) <= 3;
        }

        // ----------------- Clipboard File Attachment -----------------

        private static Dictionary<string, object> SetClipboardFile(string filePath)
        {
            if (string.IsNullOrWhiteSpace(filePath) || !File.Exists(filePath))
            {
                throw new HelperException("FILE_NOT_FOUND", "附件文件不存在: " + filePath);
            }
            Exception staErr = null;
            Thread t = new Thread(() =>
            {
                try
                {
                    StringCollection files = new StringCollection();
                    files.Add(Path.GetFullPath(filePath));
                    System.Windows.Forms.Clipboard.SetFileDropList(files);
                }
                catch (Exception ex)
                {
                    staErr = ex;
                }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join(4000);
            if (staErr != null)
            {
                throw new HelperException("CLIPBOARD_ERROR", staErr.Message);
            }
            return new Dictionary<string, object> { { "ok", true }, { "filePath", filePath } };
        }

        // ----------------- Command Dispatcher -----------------

        private static void HandleCommand(Dictionary<string, object> req)
        {
            object id = req.ContainsKey("id") ? req["id"] : null;
            string cmd = GetStr(req, "cmd");
            if (string.IsNullOrEmpty(cmd))
            {
                ReplyError(id, "INVALID_REQUEST", "missing cmd");
                return;
            }
            Dictionary<string, object> args = null;
            object rawArgs;
            if ((req.TryGetValue("args", out rawArgs) || req.TryGetValue("params", out rawArgs)) && rawArgs is Dictionary<string, object>)
            {
                args = (Dictionary<string, object>)rawArgs;
            }
            if (args == null) args = new Dictionary<string, object>();

            try
            {
                switch (cmd)
                {
                    case "ping":
                        ReplyOk(id, new Dictionary<string, object>
                        {
                            { "version", "1" },
                            { "platform", "win32" },
                            { "pid", Process.GetCurrentProcess().Id }
                        });
                        break;

                    case "check_permissions":
                        ReplyOk(id, CheckPermissions());
                        break;

                    case "find_app":
                        ReplyOk(id, new Dictionary<string, object>
                        {
                            { "apps", FindApps(GetStr(args, "query", "app"), GetBool(args, "runningOnly", false)) }
                        });
                        break;

                    case "open_app":
                        ReplyOk(id, OpenApp(GetStr(args, "app", "query", "bundleId"), GetStr(args, "appPath")));
                        break;

                    case "list_windows":
                    {
                        long? pidVal = GetLong(args, "pid");
                        string app = GetStr(args, "app", "bundleId");
                        ReplyOk(id, new Dictionary<string, object>
                        {
                            { "windows", ListWindows(pidVal.HasValue ? (int?)pidVal.Value : null, app) },
                            { "frontmostApp", FrontmostAppInfo() }
                        });
                        break;
                    }

                    case "focus_window":
                    {
                        long? pidVal = GetLong(args, "pid");
                        string app = GetStr(args, "app", "bundleId");
                        long? wid = GetLong(args, "windowId");
                        ReplyOk(id, FocusWindow(pidVal.HasValue ? (int?)pidVal.Value : null, app, wid));
                        break;
                    }

                    case "observe":
                    {
                        long? pidVal = GetLong(args, "pid");
                        string app = GetStr(args, "app", "bundleId");
                        long? wid = GetLong(args, "windowId");
                        int maxDepth = (int)(GetLong(args, "maxDepth") ?? 6);
                        int maxNodes = (int)(GetLong(args, "maxNodes") ?? 120);
                        ReplyOk(id, ObserveWindow(pidVal.HasValue ? (int?)pidVal.Value : null, app, wid, maxDepth, maxNodes));
                        break;
                    }

                    case "invoke":
                    case "invoke_element":
                    {
                        string refId = GetStr(args, "ref");
                        if (string.IsNullOrEmpty(refId)) throw new HelperException("INVALID_PARAMS", "ref is required");
                        ReplyOk(id, InvokeElement(GetStr(args, "observationId"), refId));
                        break;
                    }

                    case "click":
                    {
                        double? x = GetDouble(args, "x");
                        double? y = GetDouble(args, "y");
                        if (!x.HasValue || !y.HasValue) throw new HelperException("INVALID_PARAMS", "x and y are required");
                        string button = GetStr(args, "button") ?? "left";
                        int count = (int)(GetLong(args, "clickCount") ?? 1);
                        ReplyOk(id, ClickPoint(x.Value, y.Value, button, count));
                        break;
                    }

                    case "scroll":
                    {
                        double? x = GetDouble(args, "x");
                        double? y = GetDouble(args, "y");
                        int dx = (int)(GetLong(args, "deltaX") ?? 0);
                        int dy = (int)(GetLong(args, "deltaY") ?? -3);
                        ReplyOk(id, ScrollAt(x, y, dx, dy));
                        break;
                    }

                    case "drag":
                    {
                        double? fx = GetDouble(args, "x", "fromX");
                        double? fy = GetDouble(args, "y", "fromY");
                        double? tx = GetDouble(args, "endX", "toX");
                        double? ty = GetDouble(args, "endY", "toY");
                        if (!fx.HasValue || !fy.HasValue || !tx.HasValue || !ty.HasValue)
                        {
                            throw new HelperException("INVALID_PARAMS", "drag coordinates required");
                        }
                        int steps = (int)(GetLong(args, "steps") ?? 12);
                        ReplyOk(id, DragPoints(fx.Value, fy.Value, tx.Value, ty.Value, steps));
                        break;
                    }

                    case "type_text":
                    {
                        string text = GetStr(args, "text");
                        if (text == null) throw new HelperException("INVALID_PARAMS", "text is required");
                        ReplyOk(id, PerformTypeText(GetStr(args, "observationId"), GetStr(args, "ref"), text, GetBool(args, "clearFirst", false)));
                        break;
                    }

                    case "key":
                    case "press_key":
                    {
                        string key = GetStr(args, "key");
                        if (string.IsNullOrEmpty(key)) throw new HelperException("INVALID_PARAMS", "key is required");
                        ReplyOk(id, PressKey(key, GetStringList(args, "modifiers")));
                        break;
                    }

                    case "capture":
                    case "capture_window":
                    {
                        string outPath = GetStr(args, "outputPath");
                        if (string.IsNullOrEmpty(outPath)) throw new HelperException("INVALID_PARAMS", "outputPath is required");
                        ReplyOk(id, CaptureWindow(GetStr(args, "app"), GetLong(args, "windowId"), outPath));
                        break;
                    }

                    case "clipboard_set_file":
                        ReplyOk(id, SetClipboardFile(GetStr(args, "filePath")));
                        break;

                    case "set_input_monitoring":
                    {
                        bool en = GetBool(args, "enabled", false);
                        if (en) _monitor.Start(); else _monitor.Stop();
                        ReplyOk(id, new Dictionary<string, object> { { "monitoring", en } });
                        break;
                    }

                    case "start_monitor":
                        _monitor.Start();
                        ReplyOk(id, new Dictionary<string, object> { { "monitoring", true } });
                        break;

                    case "stop_monitor":
                        _monitor.Stop();
                        ReplyOk(id, new Dictionary<string, object> { { "monitoring", false } });
                        break;

                    case "abort_input":
                        lock (ObsLock) { _obsId = ""; _obsElements.Clear(); }
                        ReplyOk(id, AbortAllInput());
                        break;

                    case "quit":
                        _monitor.Stop();
                        AbortAllInput();
                        ReplyOk(id, new Dictionary<string, object> { { "bye", true } });
                        Environment.Exit(0);
                        break;

                    default:
                        ReplyError(id, "UNKNOWN_COMMAND", "未知命令: " + cmd);
                        break;
                }
            }
            catch (HelperException hex)
            {
                ReplyError(id, hex.Code, hex.Message);
            }
            catch (Exception ex)
            {
                ReplyError(id, "INTERNAL_ERROR", ex.Message);
            }
        }

        // ----------------- Low-Level Hook User Input Monitor -----------------

        private sealed class UserInputMonitor
        {
            private readonly object _lock = new object();
            private bool _running = false;
            private Thread _thread;
            private uint _threadId;
            private IntPtr _kbHook = IntPtr.Zero;
            private IntPtr _msHook = IntPtr.Zero;
            private LowLevelProc _kbProc;
            private LowLevelProc _msProc;
            private long _lastEmitMs = 0;

            public void Start()
            {
                lock (_lock)
                {
                    if (_running) return;
                    _running = true;
                    _kbProc = KbCallback;
                    _msProc = MsCallback;
                    _thread = new Thread(MessageLoop);
                    _thread.IsBackground = true;
                    _thread.Start();
                }
            }

            public void Stop()
            {
                uint tid;
                lock (_lock)
                {
                    if (!_running) return;
                    _running = false;
                    tid = _threadId;
                }
                if (tid != 0) PostThreadMessage(tid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            }

            private void MessageLoop()
            {
                uint tid = GetCurrentThreadId();
                lock (_lock)
                {
                    _threadId = tid;
                    if (!_running)
                    {
                        _threadId = 0;
                        return;
                    }
                }
                IntPtr hMod = GetModuleHandle(null);
                _kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, _kbProc, hMod, 0);
                _msHook = SetWindowsHookEx(WH_MOUSE_LL, _msProc, hMod, 0);

                MSG msg;
                while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref msg);
                    DispatchMessage(ref msg);
                }

                if (_kbHook != IntPtr.Zero) { UnhookWindowsHookEx(_kbHook); _kbHook = IntPtr.Zero; }
                if (_msHook != IntPtr.Zero) { UnhookWindowsHookEx(_msHook); _msHook = IntPtr.Zero; }
                lock (_lock) { _threadId = 0; }
            }

            private IntPtr KbCallback(int nCode, IntPtr wParam, IntPtr lParam)
            {
                if (nCode >= 0 && (wParam == (IntPtr)WM_KEYDOWN || wParam == (IntPtr)WM_SYSKEYDOWN))
                {
                    KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                    if (info.dwExtraInfo.ToInt64() != FLOWSHIP_SYNTHETIC_TAG)
                    {
                        bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
                        bool shift = (GetAsyncKeyState(0x10) & 0x8000) != 0;
                        bool emergency = (info.vkCode == 0x1B && ctrl && shift); // Ctrl+Shift+Esc
                        EmitThrottled(emergency ? "emergency_stop" : "user_input", "keyboard");
                    }
                }
                return CallNextHookEx(_kbHook, nCode, wParam, lParam);
            }

            private IntPtr MsCallback(int nCode, IntPtr wParam, IntPtr lParam)
            {
                if (nCode >= 0 && (wParam == (IntPtr)WM_LBUTTONDOWN || wParam == (IntPtr)WM_RBUTTONDOWN || wParam == (IntPtr)WM_MOUSEWHEEL))
                {
                    MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                    if (info.dwExtraInfo.ToInt64() != FLOWSHIP_SYNTHETIC_TAG)
                    {
                        EmitThrottled("user_input", wParam == (IntPtr)WM_MOUSEWHEEL ? "scroll" : "mouse");
                    }
                }
                return CallNextHookEx(_msHook, nCode, wParam, lParam);
            }

            private void EmitThrottled(string evName, string kind)
            {
                long now = UtcNowMs();
                lock (_lock)
                {
                    if (evName != "emergency_stop" && now - _lastEmitMs < 150) return;
                    _lastEmitMs = now;
                }
                EmitJson(new Dictionary<string, object>
                {
                    { "event", evName },
                    { "kind", kind },
                    { "ts", now }
                });
            }
        }

        private sealed class HelperException : Exception
        {
            public readonly string Code;
            public HelperException(string code, string message) : base(message) { Code = code; }
        }

        // ----------------- Win32 P/Invoke -----------------

        private const uint DESKTOP_SWITCHDESKTOP = 0x0100;
        private const int SW_RESTORE = 9;
        private const uint PW_RENDERFULLCONTENT = 0x00000002;
        private const int INPUT_MOUSE = 0;
        private const int INPUT_KEYBOARD = 1;
        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x1000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;
        private const int WH_KEYBOARD_LL = 13;
        private const int WH_MOUSE_LL = 14;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_LBUTTONDOWN = 0x0201;
        private const int WM_RBUTTONDOWN = 0x0204;
        private const int WM_MOUSEWHEEL = 0x020A;
        private const uint WM_QUIT = 0x0012;

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        private delegate IntPtr LowLevelProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT { public int type; public InputUnion U; }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSLLHOOKSTRUCT
        {
            public int x; public int y; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int ptX; public int ptY;
        }

        private static void MoveMouseAbsolute(double x, double y)
        {
            int vx = SystemInformation.VirtualScreen.Left;
            int vy = SystemInformation.VirtualScreen.Top;
            int vw = Math.Max(1, SystemInformation.VirtualScreen.Width);
            int vh = Math.Max(1, SystemInformation.VirtualScreen.Height);
            int nx = (int)Math.Round(((x - vx) * 65535.0) / Math.Max(1, vw - 1));
            int ny = (int)Math.Round(((y - vy) * 65535.0) / Math.Max(1, vh - 1));

            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].U.mi.dx = nx;
            inputs[0].U.mi.dy = ny;
            inputs[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            inputs[0].U.mi.dwExtraInfo = new IntPtr(FLOWSHIP_SYNTHETIC_TAG);
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseFlag(uint flag, int mouseData)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].U.mi.dwFlags = flag;
            inputs[0].U.mi.mouseData = mouseData;
            inputs[0].U.mi.dwExtraInfo = new IntPtr(FLOWSHIP_SYNTHETIC_TAG);
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendVk(ushort vk, bool keyUp)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].U.ki.wVk = vk;
            inputs[0].U.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
            inputs[0].U.ki.dwExtraInfo = new IntPtr(FLOWSHIP_SYNTHETIC_TAG);
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendUnicodeChar(char ch)
        {
            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].U.ki.wScan = ch;
            inputs[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
            inputs[0].U.ki.dwExtraInfo = new IntPtr(FLOWSHIP_SYNTHETIC_TAG);

            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].U.ki.wScan = ch;
            inputs[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            inputs[1].U.ki.dwExtraInfo = new IntPtr(FLOWSHIP_SYNTHETIC_TAG);

            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static string GetWindowTitle(IntPtr hwnd)
        {
            int len = GetWindowTextLength(hwnd);
            if (len <= 0) return "";
            StringBuilder sb = new StringBuilder(len + 1);
            GetWindowText(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
        [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
        [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr hDesktop);
        [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll")] private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
        [DllImport("user32.dll")] private static extern bool TranslateMessage(ref MSG lpMsg);
        [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref MSG lpMsg);
        [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string lpModuleName);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    }
}
