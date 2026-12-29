using System;
using System.Runtime.InteropServices;
using System.ComponentModel;

using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Windows.Automation;
using System.Collections.Generic;

// Runs under the built-in .NET Framework UIA client for standard Win32
// controls. Only control handles of the freshly started preview are valid.
public static class Smoke {
    static void Check(bool ok, string label) {
        if (!ok) throw new InvalidOperationException("Failed: " + label);
        Console.WriteLine("OK " + label);
    }
    static void Until(Func<bool> ready, string label) {
        for (int n=0; n<100; n++) {
            if (ready()) { Check(true,label); return; }
            Thread.Sleep(50);
        }
        throw new TimeoutException(label);
    }
    static AutomationElement Element(IntPtr hwnd) {
        var el = AutomationElement.FromHandle(hwnd);
        if (el.Current.ProcessId != OwnPreview.Owner)
            throw new InvalidOperationException("Wrong UIA process");
        return el;
    }
    static void Key(IntPtr hwnd, int key) {
        OwnPreview.Post(hwnd,0x100,key,1);
        OwnPreview.Post(hwnd,0x101,key,unchecked((int)0xc0000001));
    }
    static void Run(IntPtr parent) {
        var edit = OwnPreview.Child(parent,"Edit");
        var list = OwnPreview.Child(parent,"ListBox");
        int dpi = OwnPreview.Dpi(parent);
        Check(dpi >= 96, "window DPI " + dpi);
        foreach (var size in new[] { new[] {780,560}, new[] {1240,780} }) {
            OwnPreview.Resize(parent,size[0]*dpi/96,size[1]*dpi/96);
            Check(OwnPreview.Contained(parent,list) && OwnPreview.Contained(parent,edit),
                "control bounds " + size[0] + "x" + size[1] + " DIP");
        }
        OwnPreview.CheckDisplays(parent,edit,list);
        Check(OwnPreview.Send(parent,0x8169,0,0) == 1 &&
              OwnPreview.Contained(parent,list) && OwnPreview.Contained(parent,edit),
              "three WM_DPICHANGED size and restore pairs, same physical DPI");
        string before = Element(edit).Current.Name;
        Key(parent,0x71); // F2, English
        Key(parent,0x77); // F8
        Until(() => OwnPreview.Send(list,0x18b,0,0) == 4, "4 list items");
        var outline = Element(list);
        var editor = Element(edit);
        var items = outline.FindAll(TreeScope.Children, new PropertyCondition(
            AutomationElement.ControlTypeProperty, ControlType.ListItem));
        Console.WriteLine("UIA Edit '{0}', List '{1}', children {2}",
            editor.Current.Name, outline.Current.Name, items.Count);
        Check(items.Count == 4 && items[1].Current.Name.Contains("Codex"), "named UIA list items");
        var selection = (SelectionPattern)outline.GetCurrentPattern(SelectionPattern.Pattern);
        Check(selection.Current.GetSelection()[0].Current.Name == items[1].Current.Name, "initial UIA selection");
        // UIA mutation patterns can force foreground activation. Drive only
        // our own LISTBOX, then independently observe its standard UIA state.
        Key(list,0x28); // VK_DOWN
        Until(() => selection.Current.GetSelection()[0].Current.Name == items[2].Current.Name,
            "UIA selection changed");
        var role = editor.Current.Name;
        Key(list,0x0d);
        Until(() => Element(edit).Current.Name.Contains("Test"), "selected role in EDIT name");
        Check(before.Length > 0 && before != role && role.Contains("Local echo") &&
              outline.Current.Name.Contains("Workflow nodes"), "labels and language");
        var value = (ValuePattern)editor.GetCurrentPattern(ValuePattern.Pattern);
        const string sample = "\ud55c\uae00 \ud83d\ude00";
        foreach (char unit in sample) OwnPreview.Post(edit,0x102,unit,1);
        Until(() => value.Current.Value == sample, "UIA UTF-16 round trip");
        OwnPreview.Send(edit,0xb1,-1,-1); // EM_SETSEL, move caret to end
        OwnPreview.Post(edit,0x10d,0,0); // WM_IME_STARTCOMPOSITION
        OwnPreview.Post(edit,0x100,0x0d,1);
        OwnPreview.Post(edit,0x10e,0,0); // WM_IME_ENDCOMPOSITION
        OwnPreview.Post(edit,0x100,0x0d,1); // Enter before key up
        OwnPreview.Post(edit,0x101,0x0d,unchecked((int)0xc0000001));
        OwnPreview.Post(edit,0x100,0x0d,0x40000001); // stale repeat
        OwnPreview.Post(edit,0x101,0x0d,unchecked((int)0xc0000001));
        OwnPreview.Post(edit,0x102,33,1); // queued '!' as processing barrier
        Until(() => value.Current.Value.Contains("!"), "queued marker");
        Check(value.Current.Value.Contains(sample), "IME confirm and repeats do not submit");
        Key(edit,0x0d);
        Until(() => value.Current.Value.Length == 0, "fresh Enter clears draft");
        Key(parent,0x77);
        Until(() => {
            var selected = ((SelectionPattern)Element(list).GetCurrentPattern(SelectionPattern.Pattern)).Current.GetSelection();
            return selected.Length == 1 && selected[0].Current.Name.EndsWith("local echo 1");
        }, "exactly one local echo");
        Check(OwnPreview.Background(parent), "preview remains in background");
    }
    [MTAThread]
    public static int Main(string[] args) {
        string binary = Path.GetFullPath(args[0]);
        var start = new ProcessStartInfo(binary,"--uia-smoke") {
            UseShellExecute = false, WindowStyle = ProcessWindowStyle.Hidden, CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(binary), RedirectStandardError = true
        };
        using (var process = Process.Start(start)) {
            IntPtr parent = IntPtr.Zero;
            try {
                OwnPreview.Owner = (uint)process.Id;
                Until(() => {
                    process.Refresh();
                    if (process.HasExited)
                        throw new InvalidOperationException("Startup failed " + process.ExitCode + ": " + process.StandardError.ReadToEnd());
                    foreach (ProcessThread thread in process.Threads) {
                        parent = OwnPreview.Parent((uint)thread.Id);
                        if (parent != IntPtr.Zero) return OwnPreview.Background(parent);
                    }
                    return false;
                }, "own preview in background");
                Run(parent);
                var list = OwnPreview.Child(parent,"ListBox");
                var edit = OwnPreview.Child(parent,"Edit");
                OwnPreview.Post(parent,0x10,0,0);
                Check(process.WaitForExit(3000) && process.ExitCode == 0 &&
                    !OwnPreview.Attached(parent) && !OwnPreview.Attached(list) && !OwnPreview.Attached(edit),
                    "clean exit, no test HWND remains attached");
                return 0;
            } catch (Exception e) {
                Console.Error.WriteLine(e);
                return 1;
            } finally {
                if (!process.HasExited) {
                    if (parent != IntPtr.Zero) OwnPreview.Post(parent,0x10,0,0);
                    if (!process.WaitForExit(3000)) process.Kill();
                }
            }
        }
    }
}

public static class OwnPreview {
    const string Lib = "user32.dll";
    delegate bool Callback(IntPtr window, IntPtr data);
    [DllImport(Lib)] static extern bool EnumThreadWindows(uint thread, Callback check, IntPtr data);
    [DllImport(Lib, CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w, System.Text.StringBuilder text, int size);
    [DllImport(Lib)] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
    [DllImport(Lib, CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr p, IntPtr prev, string type, string name);
    [DllImport(Lib, SetLastError=true)] static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [DllImport(Lib, SetLastError=true)] static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr value);
    [DllImport(Lib)] static extern bool SetWindowPos(IntPtr w, IntPtr z, int x, int y, int width, int height, uint flags);
    [DllImport(Lib)] static extern bool GetWindowRect(IntPtr w, out Rect r);
    [DllImport(Lib)] static extern uint GetDpiForWindow(IntPtr w);
    [DllImport(Lib)] static extern IntPtr GetForegroundWindow();
    [DllImport(Lib)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    delegate bool MonitorCallback(IntPtr monitor,IntPtr dc,ref Rect bounds,IntPtr param);
    [DllImport(Lib)] static extern bool EnumDisplayMonitors(IntPtr dc,IntPtr clip,MonitorCallback callback,IntPtr data);
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor,int mode,out uint x,out uint y);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    public static uint Owner;
    public static bool Attached(IntPtr hwnd) {
        uint pid;
        return GetWindowThreadProcessId(hwnd,out pid) != 0 && pid == Owner;
    }
    static void Verify(IntPtr hwnd) {
        uint pid;
        if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out pid) == 0 || pid != Owner)
            throw new InvalidOperationException("Refusing to touch another process");
    }
    public static IntPtr Parent(uint thread) {
        IntPtr result = IntPtr.Zero;
        EnumThreadWindows(thread, delegate(IntPtr hwnd, IntPtr ignored) {
            var name = new System.Text.StringBuilder(128);
            GetClassName(hwnd, name, name.Capacity);
            if (name.ToString() != "DayDream.Native.Preview") return true;
            result = hwnd;
            return false;
        }, IntPtr.Zero);
        if (result != IntPtr.Zero) Verify(result);
        return result;
    }
    public static IntPtr Child(IntPtr parent, string name) {
        Verify(parent);
        var hwnd = FindWindowEx(parent, IntPtr.Zero, name, null);
        Verify(hwnd);
        return hwnd;
    }
    public static void Post(IntPtr hwnd, uint msg, int w, int l) {
        Verify(hwnd);
        if (!PostMessageW(hwnd,msg,(IntPtr)w,(IntPtr)l)) throw new Win32Exception();
    }
    public static int Send(IntPtr hwnd, uint msg, int w, int l) {
        Verify(hwnd);
        IntPtr result;
        if (SendMessageTimeoutW(hwnd,msg,(IntPtr)w,(IntPtr)l,2,2000,out result) == IntPtr.Zero) throw new Win32Exception();
        return result.ToInt32();
    }
    public static int Dpi(IntPtr parent) {
        Verify(parent);
        return (int)GetDpiForWindow(parent);
    }
    public static bool Background(IntPtr parent) {
        Verify(parent);
        return GetForegroundWindow() != parent;
    }
    public static void Resize(IntPtr parent, int width, int height) {
        Verify(parent);
        // HWND_BOTTOM, NOMOVE | NOACTIVATE | SHOWWINDOW | NOOWNERZORDER
        if (!SetWindowPos(parent, (IntPtr)1, 0, 0, width, height, 0x252)) throw new Win32Exception();
    }
    public static bool Contained(IntPtr parent, IntPtr child) {
        Verify(parent);
        Verify(child);
        Rect a, b;
        return GetWindowRect(parent, out a) && GetWindowRect(child, out b)
            && b.left >= a.left && b.right <= a.right && b.top >= a.top && b.bottom <= a.bottom
            && b.right > b.left && b.bottom > b.top;
    }
    static void Position(IntPtr parent, Rect target) {
        Verify(parent);
        // Only this process's preview moves. Remain at HWND_BOTTOM without activation.
        if (!SetWindowPos(parent,(IntPtr)1,target.left,target.top,
            target.right-target.left,target.bottom-target.top,0x210)) throw new Win32Exception();
    }
    public static void CheckDisplays(IntPtr parent, IntPtr edit, IntPtr list) {
        Verify(parent);
        // Per-monitor coordinates only on this temporary inspection thread.
        var previous = SetThreadDpiAwarenessContext((IntPtr)(-4));
        if (previous == IntPtr.Zero) throw new Win32Exception();
        try {
            var active = new List<KeyValuePair<IntPtr,Rect>>();
            if (!EnumDisplayMonitors(IntPtr.Zero,IntPtr.Zero,
                delegate(IntPtr monitor, IntPtr dc, ref Rect bounds, IntPtr unused) {
                    active.Add(new KeyValuePair<IntPtr,Rect>(monitor,bounds));
                    return true;
                },IntPtr.Zero) || active.Count == 0) throw new Win32Exception();
            Console.WriteLine("Active desktop displays: {0}",active.Count);
            Rect original;
            if (!GetWindowRect(parent,out original)) throw new Win32Exception();
            int originalDpi = Dpi(parent);
            try {
                foreach (var item in active) {
                    uint x, y;
                    int status = GetDpiForMonitor(item.Key,0,out x,out y);
                    if (status != 0) Marshal.ThrowExceptionForHR(status);
                    Console.WriteLine("Effective DPI {0}x{1} ({2}%)",x,y,x*100/96);
                    if (active.Count > 1) {
                        var bounds = item.Value;
                        int width = (int)(800*x/96), height = (int)(580*y/96);
                        int left = (bounds.left + bounds.right - width)/2;
                        int top = (bounds.top + bounds.bottom - height)/2;
                        Position(parent,new Rect {left=left,top=top,right=left+width,bottom=top+height});
                    }
                    if (Dpi(parent) != x || !Contained(parent,edit) || !Contained(parent,list))
                        throw new InvalidOperationException("Monitor scale or layout mismatch");
                }
            } finally {
                if (active.Count > 1) {
                    Position(parent,original);
                    // The first move can apply a DPI suggested rectangle.
                    Position(parent,original);
                }
            }
            if (Dpi(parent) != originalDpi) throw new InvalidOperationException("DPI restore failed");
        } finally {
            SetThreadDpiAwarenessContext(previous);
        }
    }
}
