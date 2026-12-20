param([switch]$SelfTest, [switch]$SendMouse)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Threading;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class DesktopInput {
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse {
        public int x, y, data;
        public uint flags, time;
        public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Keyboard {
        public ushort key, scan;
        public uint flags, time;
        public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Explicit)]
    struct Payload {
        [FieldOffset(0)] public Mouse mouse;
        [FieldOffset(0)] public Keyboard keyboard;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Input {
        public uint type;
        public Payload payload;
    }
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);

    const int SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;
    const uint MOUSEEVENTF_MOVE = 1, MOUSEEVENTF_VIRTUALDESK = 0x4000, MOUSEEVENTF_ABSOLUTE = 0x8000;
    static int width, height;
    static bool testing;
    static Mouse lastMouse;
    static HashSet<int> keys = new HashSet<int>();
    static HashSet<int> buttons = new HashSet<int>();

    static void Send(Input input) {
        if (testing) { lastMouse = input.payload.mouse; return; }
        if (SendInput(1, new Input[] { input }, Marshal.SizeOf(typeof(Input))) != 1)
            throw new Exception("Windows blocked input. Use a normal desktop window.");
    }
    static void MouseEvent(uint flags, int data, int x, int y) {
        Input input = new Input();
        input.payload.mouse = new Mouse { flags = flags, data = data, x = x, y = y };
        Send(input);
    }
    static void Button(int button, bool down) {
        if (button < 0 || button > 2) throw new ArgumentException();
        if (!down && !buttons.Contains(button)) return;
        MouseEvent((down ? 2u : 4u) << (button * 2), 0, 0, 0);
        if (down) buttons.Add(button); else buttons.Remove(button);
    }
    static void Key(int code, bool down) {
        if (code < 8 || code > 254) throw new ArgumentException();
        if (!down && !keys.Contains(code)) return;
        bool extended = (code >= 33 && code <= 46) || code == 91 || code == 111;
        Input input = new Input();
        input.type = 1;
        input.payload.keyboard = new Keyboard {
            key = (ushort)code, flags = (extended ? 1u : 0u) | (down ? 0u : 2u)
        };
        Send(input);
        if (down) keys.Add(code); else keys.Remove(code);
    }
    static void Release() {
        foreach (int b in new List<int>(buttons)) { try { Button(b, false); } catch {} }
        foreach (int k in new List<int>(keys)) { try { Key(k, false); } catch {} }
    }
    static void Apply(string line) {
        if (line == "release") { Release(); return; }
        string[] parts = line.Split(' ');
        int a = int.Parse(parts[1]), b = int.Parse(parts[2]);
        switch (parts[0]) {
            case "move":
                if (a < 0 || a >= width || b < 0 || b >= height) throw new ArgumentException();
                // Windows maps (0,0) to the virtual desktop's top left, even at a negative origin.
                MouseEvent(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, 0,
                    (int)((a + 0.5) * 65536 / width), (int)((b + 0.5) * 65536 / height));
                break;
            case "button": Button(a, b == 1); break;
            case "key": Key(a, b == 1); break;
            case "scroll":
                if (a != 0) MouseEvent(0x1000, a, 0, 0);
                if (b != 0) MouseEvent(0x0800, b, 0, 0);
                break;
            default: throw new ArgumentException();
        }
    }
    public static void Run(bool selfTest) {
        testing = selfTest;
        if (testing) {
            width = 3 * 1920; height = 1080;
            if (Marshal.SizeOf(typeof(Input)) != (IntPtr.Size == 8 ? 40 : 28)) throw new Exception("INPUT layout");
            foreach (int x in new int[] { 0, 1919, 1920, 3839, 3840, 5759 }) {
                Apply("move " + x + " 1079");
                if (lastMouse.flags != 0xC001 || lastMouse.x * width / 65536 != x || lastMouse.y * height / 65536 != 1079)
                    throw new Exception("Virtual desktop move at " + x);
            }
            Apply("scroll -120 120"); Apply("button 2 1"); Apply("key 17 1");
            if (buttons.Count != 1 || keys.Count != 1) throw new Exception("Missing press");
            Apply("release");
            if (buttons.Count != 0 || keys.Count != 0) throw new Exception("Missing release");
            Console.WriteLine("PASS: Windows input layout, commands and release (simulated)");
            return;
        }
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // Per-monitor DPI aware v2.
        width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        Console.WriteLine("screen " + width + " " + height);
        try {
            string line;
            while ((line = Console.ReadLine()) != null) Apply(line);
        } finally { Release(); }
    }
}

// One low-level hook routes the PC mouse to the paired Mac at each outside edge.
public static class MouseSender {
    [StructLayout(LayoutKind.Sequential)]
    struct Point {
        public int x, y;
        public Point(int x, int y) { this.x = x; this.y = y; }
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Rect {
        public int left, top, right, bottom;
        public Rect(int l, int t, int r, int b) { left = l; top = t; right = r; bottom = b; }
        public bool Contains(Point p) { return p.x >= left && p.x < right && p.y >= top && p.y < bottom; }
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MouseInfo {
        public Point point;
        public uint data, flags, time;
        public UIntPtr extra;
    }
    delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
    delegate bool MonitorProc(IntPtr monitor, IntPtr dc, ref Rect bounds, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int type, Hook callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] static extern int GetMessage(IntPtr msg, IntPtr window, uint first, uint last);
    [DllImport("user32.dll")] static extern UIntPtr SetTimer(IntPtr window, UIntPtr id, uint ms, IntPtr callback);
    [DllImport("user32.dll")] static extern bool KillTimer(IntPtr window, UIntPtr id);

    class Screen {
        public string id, edge, name;
        public bool paste, shortcuts, keyboard;
        public int width, height;
        public bool horizontal { get { return edge == "left" || edge == "right"; } }
        public bool forward { get { return edge == "right" || edge == "bottom"; } }
        public int extent { get { return (horizontal ? width : height) - 1; } }
        public int length { get { return (horizontal ? height : width) - 1; } }
    }
    static List<Screen> screens = new List<Screen>();
    static List<Rect> monitors = new List<Rect>();
    static Screen active;
    static HashSet<int> hotkeys = new HashSet<int>();
    static Rect source;
    static int depth, offset, section, count;
    static Hook callback = Handle;
    static Hook keyboardCallback = HandleKeyboard;
    static IntPtr keyboardHook;
    static HashSet<int> pressed = new HashSet<int>();
    static bool pasting;
    static ConcurrentQueue<string> commands = new ConcurrentQueue<string>();
    static BlockingCollection<string> output = new BlockingCollection<string>(4096);
    static volatile bool stopping;

    static void Emit(string id, string line) {
        // Never wait on a pipe inside the hook. A stalled reader must release the PC.
        if (!output.TryAdd(id + " " + line)) stopping = true;
    }
    static void Configure(string line) {
        string[] args = line.Split(' ');
        if (args[0] == "remove") {
            if (active != null && active.id == args[1]) Leave();
            screens.RemoveAll(s => s.id == args[1]);
        } else if (args[0] == "add") {
            Screen screen = new Screen { id = args[1], edge = args[2], name = args[3],
                width = int.Parse(args[4]), height = int.Parse(args[5]), paste = args.Length >= 7 && args[6] == "paste",
                shortcuts = args.Length >= 8 && args[7] == "shortcuts",
                keyboard = args.Length == 9 && args[8] == "keyboard" };
            screens.Add(screen);
            screens.Sort((a,b) => StringComparer.Ordinal.Compare(a.name, b.name));
            Emit(screen.id, screen.keyboard ? "ready keyboard" : "ready");
        }
    }

    // Use physical monitor rectangles, including negative origins. A seam or
    // a gap before another display in this row/column is never a remote edge.
    static bool Enter(Point p, int dx, int dy) {
        // A fast move can be reported beyond the last pixel before Windows clips it.
        if (!monitors.Exists(m => m.Contains(p))) {
            Point previous = new Point(p.x-dx, p.y-dy);
            Rect origin = monitors.Find(m => m.Contains(previous));
            if (!origin.Contains(previous)) return false;
            p.x = Math.Max(origin.left, Math.Min(origin.right-1, p.x));
            p.y = Math.Max(origin.top, Math.Min(origin.bottom-1, p.y));
        }
        foreach (Rect r in monitors) {
            if (!r.Contains(p)) continue;
            if (dx < 0 && p.x == r.left && !monitors.Exists(m => m.right <= p.x && p.y >= m.top && p.y < m.bottom)
                && Target("left", r, p)) return true;
            if (dx > 0 && p.x == r.right-1 && !monitors.Exists(m => m.left > p.x && p.y >= m.top && p.y < m.bottom)
                && Target("right", r, p)) return true;
            if (dy < 0 && p.y == r.top && !monitors.Exists(m => m.bottom <= p.y && p.x >= m.left && p.x < m.right)
                && Target("top", r, p)) return true;
            if (dy > 0 && p.y == r.bottom-1 && !monitors.Exists(m => m.top > p.y && p.x >= m.left && p.x < m.right)
                && Target("bottom", r, p)) return true;
            return false;
        }
        return false;
    }
    static bool Target(string edge, Rect r, Point p) {
        List<Screen> targets = screens.FindAll(s => s.edge == edge);
        if (targets.Count == 0) return false;
        source = r;
        count = targets.Count;
        double scaled = targets[0].horizontal ? (double)(p.y-r.top)/(r.bottom-r.top) : (double)(p.x-r.left)/(r.right-r.left);
        scaled *= count;
        section = (int)scaled;
        active = targets[section];
        offset = (int)((scaled-section)*active.length);
        depth = Math.Min(3, active.extent);
        return true;
    }
    static string Position() {
        int pos = active.forward ? depth : active.extent-depth;
        return active.horizontal ? "move " + pos + " " + offset : "move " + offset + " " + pos;
    }
    static bool Move(int dx, int dy) {
        depth = Math.Min(active.extent, depth + (active.horizontal ? dx : dy) * (active.forward ? 1 : -1));
        offset = Math.Max(0, Math.Min(active.length, offset + (active.horizontal ? dy : dx)));
        return depth >= 0;
    }
    static Point Restore() {
        double ratio = (section + (double)offset/Math.Max(1, active.length))/count;
        if (active.horizontal) return new Point(active.forward ? source.right-12 : source.left+12,
            source.top + (int)(ratio*(source.bottom-source.top-1)));
        return new Point(source.left + (int)(ratio*(source.right-source.left-1)),
            active.forward ? source.bottom-12 : source.top+12);
    }
    static void Leave() {
        if (active == null) return;
        if (keyboardHook != IntPtr.Zero) UnhookWindowsHookEx(keyboardHook);
        keyboardHook = IntPtr.Zero;
        if (pad != null) pad.Reset();
        mouseButtons = 0;
        pressed.Clear();
        pasting = false;
        foreach (int id in hotkeys) UnregisterHotKey(IntPtr.Zero, id);
        hotkeys.Clear();
        Point p = Restore();
        Emit(active.id, "release");
        active = null;
        SetCursorPos(p.x, p.y);
    }

    static bool Capture(int message, MouseInfo info) {
        if ((info.flags & 1) != 0 || stopping) return false; // Ignore injected events.
        if (message == 0x200) { // WM_MOUSEMOVE
            if (dragging) return true;
            Point previous;
            if (!GetCursorPos(out previous)) return false;
            int dx = info.point.x-previous.x, dy = info.point.y-previous.y;
            if (active == null) {
                if (GetAsyncKeyState(1) < 0 || GetAsyncKeyState(2) < 0 || GetAsyncKeyState(4) < 0 ||
                    !Enter(info.point, dx, dy)) return false;
                // Leave locally held modifiers and their eventual key-ups together.
                if (active.keyboard && (GetAsyncKeyState(16) < 0 || GetAsyncKeyState(17) < 0 ||
                    GetAsyncKeyState(18) < 0 || GetAsyncKeyState(91) < 0 || GetAsyncKeyState(92) < 0)) {
                    active = null;
                    return false;
                }
                // Suppressed moves are relative to the stationary Windows cursor.
                // Park it away from clipping at the edge in either direction.
                if (!SetCursorPos((source.left+source.right)/2, (source.top+source.bottom)/2)) {
                    active = null;
                    return false;
                }
                if (active.keyboard) {
                    keyboardHook = SetWindowsHookEx(13, keyboardCallback, GetModuleHandle(null), 0);
                    if (keyboardHook == IntPtr.Zero) {
                        Emit(active.id, "keyboard-unavailable");
                        Leave();
                        return true;
                    }
                } else if (active.paste) RegisterShortcuts();
            } else if (!Move(dx, dy)) { Leave(); return true; }
            Emit(active.id, Position());
            return true;
        }
        if (active == null) return false;
        if (message == 0x20A || message == 0x20E) {
            if (tracking) return true;
            int delta = (int)info.data >> 16;
            Emit(active.id, message == 0x20A ? "scroll 0 " + delta : "scroll " + delta + " 0");
            return true;
        }
        int button = (message-0x201)/3;
        if (message < 0x201 || button > 2 || (message-0x201)%3 > 1) return false;
        bool down = (message-0x201)%3 == 0;
        if (down) { EndDrag(); mouseButtons |= 1 << button; }
        else mouseButtons &= ~(1 << button);
        Emit(active.id, "button " + button + (down ? " 1" : " 0"));
        return true;
    }
    static IntPtr Handle(int code, IntPtr message, IntPtr data) {
        if (code >= 0 && Capture(message.ToInt32(), (MouseInfo)Marshal.PtrToStructure(data, typeof(MouseInfo))))
            return new IntPtr(1);
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }
    static int LogicalKey(int key) {
        if (key >= 160 && key <= 165) return 16 + (key-160)/2; // left/right Shift, Ctrl, Alt
        return key == 92 ? 91 : key;
    }
    static bool Held(int key) {
        foreach (int physical in pressed) if (LogicalKey(physical) == key) return true;
        return false;
    }
    static bool CaptureKey(int physical, bool down) {
        int key = LogicalKey(physical);
        bool modifier = key == 16 || key == 17 || key == 18 || key == 91;
        if (!modifier && !ShortcutKey(key) && key != 123) return false;
        if (down) {
            bool alreadyHeld = Held(key);
            pressed.Add(physical);
            if (modifier && alreadyHeld) return true;
            if (key == 86 && !alreadyHeld && Held(17) && !Held(16) && !Held(18) && !Held(91)) {
                pasting = true;
                Emit(active.id, "paste");
            }
            if (key == 86 && pasting) return true;
        } else {
            if (!pressed.Remove(physical)) return false;
            if (modifier && Held(key)) return true;
            if (key == 86 && pasting) { pasting = false; return true; }
        }
        Emit(active.id, "key " + key + (down ? " 1" : " 0"));
        return true;
    }
    static IntPtr HandleKeyboard(int code, IntPtr message, IntPtr data) {
        if (code >= 0 && !stopping && active != null && active.keyboard) {
            int flags = Marshal.ReadInt32(data, 8);
            if ((flags & 0x10) == 0) { // Ignore injected input.
                int key = Marshal.ReadInt32(data);
                bool down = (flags & 0x80) == 0;
                if (key == 27 && down) { Leave(); return new IntPtr(1); }
                if (CaptureKey(key, down)) return new IntPtr(1);
            }
        }
        return CallNextHookEx(IntPtr.Zero, code, message, data);
    }
    // Only reserve combinations with a corresponding Mac key in Control.swift.
    static bool ShortcutKey(int key) {
        return key == 8 || key == 9 || key == 13 || (key >= 32 && key <= 40) || key == 46 ||
            (key >= 48 && key <= 57) || (key >= 65 && key <= 90) ||
            (key >= 96 && key <= 122 && key != 108) || // keypad and F1-F11 (F12 is reserved)
            (key >= 186 && key <= 192) || (key >= 219 && key <= 222);
    }
    static void RegisterShortcuts() {
        // Use the low byte of the hotkey ID for the virtual key and bit 8 for Shift.
        for (int key = 0; key < 256; key++) {
            if (key != 86 && (!active.shortcuts || !ShortcutKey(key))) continue;
            uint modifiers = key == 86 ? 0x4002u : 2u; // Ctrl, no repeat for paste
            if (RegisterHotKey(IntPtr.Zero, key, modifiers, (uint)key)) hotkeys.Add(key);
            else if (key == 86) Emit(active.id, "paste-unavailable");
            if (active.shortcuts && RegisterHotKey(IntPtr.Zero, key + 256, 6, (uint)key))
                hotkeys.Add(key + 256); // Ctrl+Shift
        }
    }
    static void HandleHotKey(int id) {
        if (!hotkeys.Contains(id)) return;
        // Plain Ctrl+V must still wait for clipboard synchronization.
        Emit(active.id, id == 86 ? "paste" : "shortcut " + (id & 255) + " " + (id >> 8));
    }
    // A Precision Touchpad reports contacts separately from ordinary mouse motion.
    // Read them on the hook thread so a drag can never outlive its target screen.
    [StructLayout(LayoutKind.Sequential)]
    struct RawDevice {
        public ushort page, usage;
        public uint flags;
        public IntPtr window;
    }
    [StructLayout(LayoutKind.Explicit, Size=72)]
    struct ValueCaps {
        [FieldOffset(2)] public byte report;
        [FieldOffset(6)] public ushort link;
        [FieldOffset(40)] public int min;
        [FieldOffset(44)] public int max;
    }
    [DllImport("user32.dll")] static extern IntPtr CreateWindowEx(int ex, string cls, string name, int style,
        int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr window, int msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(ref RawDevice device, uint count, int size);
    [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr input, uint cmd, IntPtr data, ref uint size, uint header);
    [DllImport("user32.dll")] static extern uint GetRawInputDeviceInfo(IntPtr device, uint cmd, [Out] byte[] data, ref uint size);
    [DllImport("hid.dll")] static extern int HidP_GetSpecificValueCaps(int type, ushort page, ushort link, ushort usage,
        [Out] ValueCaps[] caps, ref ushort count, byte[] preparsed);
    [DllImport("hid.dll")] static extern int HidP_GetUsageValue(int type, ushort page, ushort link, ushort usage,
        out uint value, byte[] preparsed, IntPtr report, uint size);
    [DllImport("hid.dll")] static extern int HidP_GetUsages(int type, ushort page, ushort link, [Out] ushort[] usages,
        ref uint count, byte[] preparsed, IntPtr report, uint size);

    static bool dragging, tracking;
    static int lastX, lastY, mouseButtons;
    static void EndDrag() {
        if (dragging) Emit(active.id, "button 0 0");
        dragging = tracking = false;
    }
    static void TouchFrame(int fingers, int x, int y) {
        if (fingers != 3 || mouseButtons != 0) { EndDrag(); return; }
        if (tracking) {
            int dx = x-lastX, dy = y-lastY;
            if (dx == 0 && dy == 0) return;
            if (!dragging) {
                if (dx*dx + dy*dy < 25) return; // Ignore taps and resting fingers.
                Emit(active.id, "button 0 1");
                dragging = true;
            }
            if (!Move(dx, dy)) { Leave(); return; }
            Emit(active.id, Position());
        }
        tracking = true;
        lastX = x;
        lastY = y;
    }

    class Touchpad {
        public IntPtr device;
        byte[] descriptor;
        ValueCaps[] slots = new ValueCaps[16];
        ushort slotCount;
        ushort[] usages = new ushort[16];
        double scaleX, scaleY;
        int remaining, fingers;
        double x, y;

        public bool Open(IntPtr handle) {
            device = handle;
            uint size = 0;
            GetRawInputDeviceInfo(handle, 0x20000005, null, ref size); // RIDI_PREPARSEDDATA
            if (size == 0 || size > 65536) return false;
            descriptor = new byte[size];
            if (GetRawInputDeviceInfo(handle, 0x20000005, descriptor, ref size) == uint.MaxValue) return false;
            ushort count = (ushort)slots.Length;
            if (HidP_GetSpecificValueCaps(0, 1, 0, 0x31, slots, ref count, descriptor) < 0 || count == 0) return false;
            scaleY = 1200.0 / Math.Max(1, slots[0].max-slots[0].min);
            slotCount = (ushort)slots.Length;
            if (HidP_GetSpecificValueCaps(0, 1, 0, 0x30, slots, ref slotCount, descriptor) < 0 || slotCount == 0) return false;
            scaleX = 1800.0 / Math.Max(1, slots[0].max-slots[0].min);
            return true;
        }
        public void Reset() {
            remaining = 0;
            EndDrag();
        }
        public void Report(IntPtr report, uint size) {
            uint contacts;
            if (HidP_GetUsageValue(0, 13, 0, 0x54, out contacts, descriptor, report, size) < 0) return;
            // Hybrid devices split a frame across reports. Only the first carries a count.
            if (contacts != 0) {
                remaining = (int)contacts;
                fingers = 0;
                x = y = 0;
            }
            if (remaining <= 0 || remaining > 16) { Reset(); return; }
            for (int i = 0; i < slotCount && remaining > 0; i++) {
                if (slots[i].report != 0 && slots[i].report != Marshal.ReadByte(report)) continue;
                ushort link = slots[i].link;
                uint count = (uint)usages.Length;
                if (HidP_GetUsages(0, 13, link, usages, ref count, descriptor, report, size) < 0) { Reset(); return; }
                remaining--;
                if (Array.IndexOf(usages, (ushort)0x42, 0, (int)count) < 0) continue; // Tip switch off
                uint px, py;
                if (HidP_GetUsageValue(0, 1, link, 0x30, out px, descriptor, report, size) < 0 ||
                    HidP_GetUsageValue(0, 1, link, 0x31, out py, descriptor, report, size) < 0) { Reset(); return; }
                fingers++;
                x += px;
                y += py;
            }
            if (remaining == 0) TouchFrame(fingers, (int)(x*scaleX/3), (int)(y*scaleY/3));
        }
    }
    static Touchpad pad;
    static void ReadTouchpad(IntPtr input) {
        uint header = (uint)(8 + 2*IntPtr.Size), bytes = 0;
        GetRawInputData(input, 0x10000003, IntPtr.Zero, ref bytes, header); // RID_INPUT
        if (bytes <= header+8 || bytes > 65536) return;
        IntPtr data = Marshal.AllocHGlobal((int)bytes);
        try {
            if (GetRawInputData(input, 0x10000003, data, ref bytes, header) != bytes || Marshal.ReadInt32(data) != 2) return;
            IntPtr device = Marshal.ReadIntPtr(data, 8);
            if (pad == null || pad.device != device) {
                EndDrag();
                pad = new Touchpad();
                if (!pad.Open(device)) { pad = null; return; }
            }
            int size = Marshal.ReadInt32(data, (int)header), count = Marshal.ReadInt32(data, (int)header+4);
            if (size <= 0 || count <= 0 || (long)size*count > bytes-header-8) return;
            for (int i = 0; i < count && active != null; i++)
                pad.Report(IntPtr.Add(data, (int)header+8+i*size), (uint)size);
        } finally { Marshal.FreeHGlobal(data); }
    }

    static void RefreshMonitors() {
        monitors.Clear();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero,
            delegate(IntPtr monitor, IntPtr dc, ref Rect bounds, IntPtr data) { monitors.Add(bounds); return true; }, IntPtr.Zero);
    }
    public static void Run() {
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // Per-monitor DPI aware v2.
        RefreshMonitors();
        IntPtr hook = SetWindowsHookEx(14, callback, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero) throw new Exception("Cannot capture the Windows mouse.");
        UIntPtr timer = SetTimer(IntPtr.Zero, UIntPtr.Zero, 16, IntPtr.Zero);
        IntPtr msg = Marshal.AllocHGlobal(64);
        IntPtr window = CreateWindowEx(0, "STATIC", null, 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        try {
            // Message-only window, RIDEV_INPUTSINK | RIDEV_DEVNOTIFY, digitizer / touchpad.
            RawDevice device = new RawDevice { page = 13, usage = 5, flags = 0x2100, window = window };
            if (window == IntPtr.Zero || !RegisterRawInputDevices(ref device, 1, Marshal.SizeOf(typeof(RawDevice))))
                Console.Error.WriteLine("Three-finger drag unavailable. Cannot register the Windows touchpad.");
            if (timer == UIntPtr.Zero) throw new Exception("Cannot start the Windows mouse timer.");
            ThreadPool.QueueUserWorkItem(delegate {
                try {
                    string line;
                    while ((line = Console.ReadLine()) != null) commands.Enqueue(line);
                } finally { stopping = true; }
            });
            ThreadPool.QueueUserWorkItem(delegate {
                try { foreach (string line in output.GetConsumingEnumerable()) Console.WriteLine(line); }
                catch (System.IO.IOException) { stopping = true; }
            });
            int ticks = 0;
            while (!stopping && GetMessage(msg, IntPtr.Zero, 0, 0) > 0) {
                int message = Marshal.ReadInt32(msg, IntPtr.Size);
                IntPtr w = Marshal.ReadIntPtr(msg, 2*IntPtr.Size), l = Marshal.ReadIntPtr(msg, 3*IntPtr.Size);
                if (message == 0x0312) HandleHotKey(w.ToInt32());
                if (message == 0x00FF) { // WM_INPUT
                    if (active != null) ReadTouchpad(l);
                    DefWindowProc(window, message, w, l);
                }
                if (message == 0x00FE && pad != null && pad.device == l) { pad.Reset(); pad = null; }
                string line;
                while (commands.TryDequeue(out line)) Configure(line);
                if (active != null && GetAsyncKeyState(27) < 0) Leave();
                if (message == 0x0113 && ++ticks % 60 == 0) RefreshMonitors();
            }
        } finally {
            UnhookWindowsHookEx(hook);
            KillTimer(IntPtr.Zero, timer);
            if (window != IntPtr.Zero) DestroyWindow(window);
            Marshal.FreeHGlobal(msg);
            Leave();
            output.CompleteAdding();
        }
    }

    public static void Test() {
        monitors.Add(new Rect(-1920,-100,0,980));
        monitors.Add(new Rect(0,0,1920,1080));
        monitors.Add(new Rect(1920,0,3840,1080));
        Configure("add 1 left left 1921 1081");
        Configure("add 2 right right 1921 1081");
        Configure("add 3 top top 1921 1081");
        Configure("add 4 bottom bottom 1921 1081");
        if (Enter(new Point(0,500),-1,0) || Enter(new Point(1919,500),1,0) ||
            Enter(new Point(-1,500),1,0) || Enter(new Point(1920,500),-1,0)) throw new Exception("Internal seam");
        if (!Enter(new Point(-1920,440),-1,0) || Position() != "move 1917 540" ||
            !Move(-20,10) || Position() != "move 1897 550" || Move(24,0) || Restore().x != -1908)
            throw new Exception("Left crossing and return");
        if (!Enter(new Point(3839,540),1,0) || Position() != "move 3 540" ||
            !Enter(new Point(960,0),0,-1) || Position() != "move 960 1077" ||
            !Enter(new Point(960,1079),0,1) || Position() != "move 960 3") throw new Exception("Outside edges");
        Configure("add 5 left left2 1921 1081");
        if (!Enter(new Point(-1920,710),-1,0) || active.id != "5" || Position() != "move 1917 540")
            throw new Exception("Shared edge");
        // Three stacked displays, with the upper one offset to the left.
        monitors.Clear();
        monitors.Add(new Rect(-320,-1440,2240,0));
        monitors.Add(new Rect(0,0,1920,1080));
        monitors.Add(new Rect(0,1080,1920,2160));
        if (Enter(new Point(960,0),0,-1) || Enter(new Point(960,-1),0,1) ||
            Enter(new Point(960,1079),0,1) || Enter(new Point(960,1080),0,-1))
            throw new Exception("Vertical seam");
        if (Enter(new Point(960,-1440),0,1) || !Enter(new Point(960,-1440),0,-1) ||
            Position() != "move 960 1077" || !Move(120,-10) || Position() != "move 1080 1067" ||
            !Move(0,13) || Move(0,1) || Restore().y != -1428 || Restore().x != 1119)
            throw new Exception("Top crossing and return");
        if (Enter(new Point(960,2159),0,-1) || !Enter(new Point(960,2159),0,1) ||
            Position() != "move 960 3" || !Move(-120,10) || Position() != "move 840 13" ||
            !Move(0,-13) || Move(0,-1) || Restore().y != 2148 || Restore().x != 839)
            throw new Exception("Bottom crossing and return");
        if (!Enter(new Point(960,-1450),0,-25) || Position() != "move 960 1077" ||
            !Enter(new Point(960,2170),0,25) || Position() != "move 960 3")
            throw new Exception("Fast vertical crossings");
        Configure("add 6 top top2 1921 1081 paste shortcuts");
        if (!Enter(new Point(1600,-1440),0,-1) || active.id != "6" || !active.paste || !active.shortcuts || Position() != "move 960 1077")
            throw new Exception("Shared top edge");
        string line;
        while (output.TryTake(out line)) {}
        if (!ShortcutKey(90) || ShortcutKey(27)) throw new Exception("Shortcut keys");
        hotkeys.UnionWith(new int[] { 86, 90, 90 + 256 });
        HandleHotKey(86);
        HandleHotKey(90);
        HandleHotKey(90 + 256);
        hotkeys.Clear();
        HandleHotKey(90);
        if (!output.TryTake(out line) || line != "6 paste" ||
            !output.TryTake(out line) || line != "6 shortcut 90 0" ||
            !output.TryTake(out line) || line != "6 shortcut 90 1" || output.Count != 0) throw new Exception("Shortcut routing");
        Configure("add 7 right right2 1921 1081 paste shortcuts keyboard");
        if (!Enter(new Point(1919,810),1,0) || !active.keyboard || active.id != "7") throw new Exception("Keyboard target");
        CaptureKey(160, true); CaptureKey(161, true); CaptureKey(160, false);
        CaptureKey(65, true); CaptureKey(65, true); CaptureKey(65, false); CaptureKey(161, false);
        CaptureKey(162, true); CaptureKey(86, true); CaptureKey(86, true); CaptureKey(162, false); CaptureKey(86, false);
        TouchFrame(3, 100, 300); TouchFrame(3, 102, 301); TouchFrame(0, 0, 0);
        TouchFrame(3, 100, 300); TouchFrame(3, 120, 290); TouchFrame(3, 141, 310); TouchFrame(2, 141, 310);
        foreach (string expected in new string[] { "ready keyboard", "key 16 1", "key 65 1", "key 65 1", "key 65 0",
            "key 16 0", "key 17 1", "paste", "key 17 0", "button 0 1", "move 23 530", "move 44 550", "button 0 0" })
            if (!output.TryTake(out line) || line != "7 " + expected) throw new Exception("Expected " + expected + ", got " + line);
        if (output.Count != 0 || pressed.Count != 0 || pasting || dragging) throw new Exception("Stuck input");
        Console.WriteLine("PASS: Windows monitor routing, shortcuts, typing, paste and three-finger drag (simulated)");
    }
}
'@
if ($SelfTest) {
    [DesktopInput]::Run($true)
    [MouseSender]::Test()
} elseif ($SendMouse) {
    [MouseSender]::Run()
} else {
    [DesktopInput]::Run($false)
}
