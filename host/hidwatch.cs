// hidwatch —— dsh-grid-ui 的鼠标设备监听助手（仅 Windows）。
//
// 目的：把“是哪只鼠标点的”从浏览器外面拿到，页面 JS 碰不到。
// 输出：每行一条制表符分隔的记录，Host 侧逐行解析。
//   READY                     开始监听
//   DEV <id> <usage>          枚举到的鼠标设备（id 是 HID 设备路径）
//   CLICK <id> <injected>     <injected> 1 = 脚本注入，0 = 真人点击
//
// 编译：csc /nologo /out:hidwatch.exe hidwatch.cs
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class HidWatch
{
    [StructLayout(LayoutKind.Sequential)]
    struct RAWINPUTDEVICELIST { public IntPtr hDevice; public uint dwType; }
    [StructLayout(LayoutKind.Sequential)]
    struct RAWINPUTDEVICE { public ushort usUsagePage; public ushort usUsage; public uint dwFlags; public IntPtr hwndTarget; }
    [StructLayout(LayoutKind.Sequential)]
    struct RAWINPUTHEADER { public uint dwType; public uint dwSize; public IntPtr hDevice; public IntPtr wParam; }
    [StructLayout(LayoutKind.Sequential)]
    struct RAWMOUSE { public ushort usFlags; public ushort usAlign; public uint ulButtons; public uint ulRawButtons; public int lLastX; public int lLastY; public uint ulExtraInformation; }
    [StructLayout(LayoutKind.Sequential)]
    struct MSLLHOOKSTRUCT { public int ptX; public int ptY; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int ptX; public int ptY; }

    delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")] static extern uint GetRawInputDeviceList(IntPtr list, ref uint num, uint size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint GetRawInputDeviceInfo(IntPtr dev, uint cmd, IntPtr data, ref uint size);
    [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] devs, uint num, uint size);
    [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr hRaw, uint cmd, IntPtr data, ref uint size, uint headerSize);
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int idHook, HookProc proc, IntPtr mod, uint threadId);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint threadId, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    const int WH_MOUSE_LL = 14;
    const uint WM_INPUT = 0x00FF;
    const uint RID_INPUT = 0x10000003;
    const uint RIDI_DEVICENAME = 0x20000007;
    const uint RIDEV_INPUTSINK = 0x00000100;
    const uint LLMHF_INJECTED = 0x00000001;
    const int WM_QUIT = 0x0012;

    static readonly Dictionary<IntPtr, string> names = new Dictionary<IntPtr, string>();
    static HookProc hookProc;
    static IntPtr hook = IntPtr.Zero;
    static uint mainThread;
    static long lastInjectedTick = -10000;

    static string NameOf(IntPtr dev)
    {
        string cached;
        if (names.TryGetValue(dev, out cached)) return cached;
        uint size = 0;
        GetRawInputDeviceInfo(dev, RIDI_DEVICENAME, IntPtr.Zero, ref size);
        string name = "";
        if (size > 0)
        {
            IntPtr buf = Marshal.AllocHGlobal((int)size * 2 + 2);
            try
            {
                uint rc = GetRawInputDeviceInfo(dev, RIDI_DEVICENAME, buf, ref size);
                name = rc == unchecked((uint)-1) ? "" : Marshal.PtrToStringUni(buf);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        names[dev] = name;
        return name;
    }

    static void Emit(string line)
    {
        Console.Out.WriteLine(line);
        Console.Out.Flush();
    }

    static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        // 只关心按下/抬起，用于给 Raw Input 的点击打「注入」标记
        if (nCode >= 0 && (wParam == (IntPtr)0x0201 || wParam == (IntPtr)0x0202))
        {
            MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            if ((info.flags & LLMHF_INJECTED) != 0) lastInjectedTick = Environment.TickCount;
        }
        return CallNextHookEx(hook, nCode, wParam, lParam);
    }

    static void ListDevices()
    {
        uint count = 0;
        uint itemSize = (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICELIST));
        GetRawInputDeviceList(IntPtr.Zero, ref count, itemSize);
        if (count == 0) return;
        IntPtr buf = Marshal.AllocHGlobal((int)(count * itemSize));
        try
        {
            uint got = GetRawInputDeviceList(buf, ref count, itemSize);
            for (int i = 0; i < got; i++)
            {
                IntPtr slot = new IntPtr(buf.ToInt64() + i * itemSize);
                RAWINPUTDEVICELIST entry = (RAWINPUTDEVICELIST)Marshal.PtrToStructure(slot, typeof(RAWINPUTDEVICELIST));
                if (entry.dwType != 0) continue; // 0 = RIM_TYPEMOUSE
                Emit("DEV\t" + NameOf(entry.hDevice) + "\t" + entry.dwType);
            }
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    static void Main(string[] args)
    {
        mainThread = GetCurrentThreadId();
        IntPtr hwnd = CreateWindowEx(0, "STATIC", "hidwatch", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);

        ListDevices();

        RAWINPUTDEVICE[] targets = new RAWINPUTDEVICE[1];
        targets[0].usUsagePage = 0x01;
        targets[0].usUsage = 0x02;
        targets[0].dwFlags = RIDEV_INPUTSINK;
        targets[0].hwndTarget = hwnd;
        bool registered = RegisterRawInputDevices(targets, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));

        hookProc = HookCallback;
        hook = SetWindowsHookEx(WH_MOUSE_LL, hookProc, IntPtr.Zero, 0);

        Emit("READY\traw=" + (registered ? 1 : 0) + "\thook=" + (hook != IntPtr.Zero ? 1 : 0));

        if (args.Length > 0 && args[0] == "--seconds")
        {
            int seconds;
            if (int.TryParse(args.Length > 1 ? args[1] : "0", out seconds) && seconds > 0)
            {
                Thread killer = new Thread(delegate ()
                {
                    Thread.Sleep(seconds * 1000);
                    PostThreadMessage(mainThread, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
                });
                killer.IsBackground = true;
                killer.Start();
            }
        }

        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            if (msg.message == WM_INPUT)
            {
                uint size = 0;
                uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
                GetRawInputData(msg.lParam, RID_INPUT, IntPtr.Zero, ref size, headerSize);
                IntPtr buf = Marshal.AllocHGlobal((int)size);
                try
                {
                    uint rc = GetRawInputData(msg.lParam, RID_INPUT, buf, ref size, headerSize);
                    if (rc != unchecked((uint)-1))
                    {
                        RAWINPUTHEADER head = (RAWINPUTHEADER)Marshal.PtrToStructure(buf, typeof(RAWINPUTHEADER));
                        int mouseOffset = Marshal.SizeOf(typeof(RAWINPUTHEADER));
                        RAWMOUSE mouse = (RAWMOUSE)Marshal.PtrToStructure(new IntPtr(buf.ToInt64() + mouseOffset), typeof(RAWMOUSE));
                        // 按钮标志位在 RAWMOUSE.ulButtons 的低 16 位（RI_MOUSE_*）
                        uint transition = mouse.ulButtons & 0xFFFF;
                        bool pressed = (transition & 0x0001) != 0 || (transition & 0x0004) != 0 || (transition & 0x0010) != 0 || (transition & 0x0040) != 0;
                        if (pressed || transition != 0)
                        {
                            long injected = (Environment.TickCount - lastInjectedTick) < 120 ? 1 : 0;
                            Emit("CLICK\t" + NameOf(head.hDevice) + "\t" + injected);
                        }
                    }
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }

        if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
        Emit("BYE");
    }
}
