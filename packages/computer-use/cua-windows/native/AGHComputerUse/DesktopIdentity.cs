using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Agnes.ComputerUse;

internal readonly record struct WindowIdentity(nint Handle, int Pid, long Created, int Session)
{
    internal bool StillOwns(WindowIdentity live) =>
        Handle != 0 && Pid > 0 && Created > 0 && Session > 0 && this == live;

    internal void Validate()
    {
        if (!StillOwns(DesktopIdentity.Resolve(Handle)))
            throw new InvalidOperationException("STALE_TARGET");
    }
}

internal static class DesktopIdentity
{
    [DllImport("user32.dll")] private static extern nint OpenInputDesktop(uint flags, bool inherit, uint rights);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(nint handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(nint obj, int index, StringBuilder name, uint size, out uint needed);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint hwnd, out int pid);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(nint hwnd);
    [DllImport("user32.dll")] private static extern nint GetAncestor(nint hwnd, uint flags);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint hwnd, uint attribute, out int result, int size);

    internal static bool IsDefaultInputDesktop()
    {
        if (!Environment.UserInteractive) return false;
        nint desktop = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
        if (desktop == 0) return false;
        try
        {
            var name = new StringBuilder(256);
            return GetUserObjectInformation(desktop, 2, name, 512, out _) &&
                string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(desktop); }
    }

    internal static WindowIdentity Resolve(nint hwnd)
    {
        if (!IsDefaultInputDesktop() || hwnd == 0 || GetAncestor(hwnd, 2) != hwnd ||
            !IsWindowVisible(hwnd) || IsIconic(hwnd) ||
            DwmGetWindowAttribute(hwnd, 14, out int cloaked, 4) != 0 || cloaked != 0 ||
            GetWindowThreadProcessId(hwnd, out int pid) == 0)
            throw new InvalidOperationException("WINDOW_UNAVAILABLE");
        using var app = Process.GetProcessById(pid);
        using var self = Process.GetCurrentProcess();
        if (app.SessionId != self.SessionId || app.HasExited)
            throw new InvalidOperationException("WRONG_SESSION");
        return new WindowIdentity(hwnd, pid, app.StartTime.ToUniversalTime().Ticks, app.SessionId);
    }
}
