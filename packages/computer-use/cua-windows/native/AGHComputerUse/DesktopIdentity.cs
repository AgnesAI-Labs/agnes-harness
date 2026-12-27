using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Agnes.ComputerUse;

// Copies of an observation share the same lifetime. Retiring it also invalidates
// results that were already sampled but have not yet been reconciled or delivered.
internal sealed class IdentityGeneration
{
    private volatile bool retired;
    internal bool Current => !retired;
    internal void Retire() => retired = true;
}

internal readonly record struct WindowIdentity(
    nint Handle, int Pid, long Created, int Session, uint Thread, string Desktop,
    IdentityGeneration DesktopGeneration, IdentityGeneration WindowGeneration)
{
    internal bool Current =>
        Handle != 0 && Pid > 0 && Created > 0 && Session > 0 && Thread > 0 &&
        Desktop == "Default" && DesktopGeneration is { Current: true } && WindowGeneration is { Current: true };

    internal bool StillOwns(WindowIdentity live) => this == live && Current;

    internal void Validate()
    {
        if (!Current || !StillOwns(DesktopIdentity.Resolve(Handle)))
            throw new InvalidOperationException("STALE_TARGET");
    }
}

internal readonly record struct DesktopWindow(WindowIdentity Owner, string Title, string ClassName,
    long ExtendedStyle, int X, int Y, int Width, int Height, bool Visible, bool Minimized, bool Cloaked)
{
    internal bool Selectable => Listed(null);

    internal bool Listed(WindowIdentity? bound) =>
        Owner.Current && (bound?.StillOwns(Owner) ?? Visible) && Width > 0 && Height > 0 &&
        (ExtendedStyle & 0x80) == 0 && !string.IsNullOrEmpty(ClassName) &&
        !string.Equals(ClassName, "Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase);

    internal bool OnScreen => Owner.Current && Visible && !Minimized && !Cloaked;
}

internal readonly record struct WindowInventory(IReadOnlyList<DesktopWindow> Windows, int Unavailable, int Denied,
    IdentityGeneration DesktopGeneration)
{
    internal bool Complete
    {
        get
        {
            if (DesktopGeneration is not { Current: true } || Unavailable != 0 || Denied != 0 || Windows == null)
                return false;
            foreach (var window in Windows)
                if (window.Owner.DesktopGeneration != DesktopGeneration || !window.Owner.Current)
                    return false;
            return true;
        }
    }
}

// Process-local observation history. Even an empty inventory belongs to one desktop generation.
internal sealed class DesktopContinuity
{
    // Native reads can block. The event thread only takes this short-lived lock,
    // never the lock serializing enumeration and resolution.
    private readonly object gate = new();
    private readonly Dictionary<nint, (WindowIdentity Owner, long ThreadCreated, string Class)> windows = new();
    private IdentityGeneration? generation;
    private EventStream? active;

    internal IdentityGeneration Generation
    {
        get { lock (gate) return generation ?? throw new InvalidOperationException("DESKTOP_UNAVAILABLE"); }
    }

    internal EventStream BeginMonitoring()
    {
        lock (gate)
        {
            if (active != null) throw new InvalidOperationException("DESKTOP_ALREADY_MONITORED");
            generation = new();
            return active = new EventStream(this);
        }
    }

    internal sealed class EventStream(DesktopContinuity history) : IDisposable
    {
        internal void Notify(uint kind, nint hwnd, int objectId, int childId)
        {
            lock (history.gate)
            {
                if (history.active != this) return;
                if (kind == DesktopEvents.DesktopSwitch) history.Interrupt();
                else if (kind == DesktopEvents.Destroy && hwnd != 0 && objectId == 0 && childId == 0)
                    history.Forget(hwnd); // OBJID_WINDOW, CHILDID_SELF
            }
        }

        public void Dispose()
        {
            lock (history.gate)
            {
                if (history.active != this) return;
                history.active = null;
                history.Interrupt();
            }
        }
    }

    internal void Interrupt()
    {
        lock (gate)
        {
            generation?.Retire();
            windows.Clear();
            generation = active == null ? null : new();
        }
    }

    internal void Forget(nint handle)
    {
        lock (gate)
            if (windows.Remove(handle, out var prior)) prior.Owner.WindowGeneration.Retire();
    }

    internal bool Tracks(nint handle)
    {
        lock (gate) return windows.ContainsKey(handle);
    }

    internal void Retain(IReadOnlySet<nint> enumerated)
    {
        lock (gate)
            foreach (var handle in windows.Keys)
                if (!enumerated.Contains(handle)) Forget(handle);
    }

    internal WindowIdentity Observe(nint handle, int pid, long created, int session, uint thread,
        long threadCreated, string className)
    {
        lock (gate)
        {
            windows.TryGetValue(handle, out var prior);
            var owner = new WindowIdentity(handle, pid, created, session, thread, "Default", Generation,
                prior.Owner.WindowGeneration);
            if (prior.ThreadCreated == threadCreated && prior.Class == className && prior.Owner.StillOwns(owner))
                return owner;
            Forget(handle);
            owner = owner with { WindowGeneration = new() };
            if (!owner.Current || threadCreated <= 0 || string.IsNullOrEmpty(className))
                throw new InvalidOperationException("WINDOW_UNAVAILABLE");
            windows[handle] = (owner, threadCreated, className);
            return owner;
        }
    }
}

internal static class DesktopIdentity
{
    private static readonly DesktopContinuity Continuity = new();

    // The desktop owner runs this on its own thread for the entire observation lifetime.
    // The diagnostic probe neither starts this loop nor issues window identities.
    internal static void MonitorChanges(ManualResetEventSlim ready, CancellationToken cancel) =>
        DesktopEvents.Listen(Continuity, ready, cancel);

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }
    private delegate bool Visitor(nint handle, nint data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visitor visitor, nint data);
    [DllImport("user32.dll")] internal static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] private static extern nint GetThreadDesktop(uint thread);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(nint hwnd, out Rect bounds);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW", SetLastError = true)]
    private static extern nint GetWindowLongPtr(nint hwnd, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(nint hwnd, StringBuilder name, int capacity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(nint hwnd, StringBuilder name, int capacity);
    [DllImport("user32.dll")] private static extern nint OpenInputDesktop(uint flags, bool inherit, uint rights);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(nint handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(nint obj, int index, StringBuilder name, uint size, out uint needed);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint hwnd, out int pid);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(nint hwnd);
    [DllImport("user32.dll")] private static extern nint GetAncestor(nint hwnd, uint flags);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint hwnd, uint attribute, out int result, int size);

    private static bool DefaultDesktop(nint handle)
    {
        var name = new StringBuilder(256);
        return handle != 0 && GetUserObjectInformation(handle, 2, name, 512, out _) &&
            string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool IsDefaultInputDesktop()
    {
        lock (Continuity)
        {
            if (ReadDefaultDesktop()) return true;
            Continuity.Interrupt();
            return false;
        }
    }

    internal static IdentityGeneration RequireDesktop()
    {
        lock (Continuity)
        {
            var generation = Continuity.Generation;
            if (!IsDefaultInputDesktop() || !generation.Current) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
            return generation;
        }
    }

    private static bool ReadDefaultDesktop()
    {
        if (!Environment.UserInteractive) return false;
        nint desktop = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
        if (desktop == 0) return false;
        try { return DefaultDesktop(desktop); }
        finally { CloseDesktop(desktop); }
    }

    private static long ThreadCreated(Process app, uint thread)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        foreach (ProcessThread candidate in app.Threads)
        {
            if (candidate.Id != thread) continue;
            return candidate.StartTime.ToUniversalTime().Ticks;
        }
        throw new InvalidOperationException("WINDOW_UNAVAILABLE");
    }

    private static WindowIdentity? Owner(nint hwnd, int session, out string className)
    {
        className = "";
        if (hwnd == 0 || GetAncestor(hwnd, 2) != hwnd) return null;
        var thread = GetWindowThreadProcessId(hwnd, out int pid);
        if (thread == 0 || pid <= 0 || pid == Environment.ProcessId) return null;
        using var app = Process.GetProcessById(pid);
        if (app.SessionId != session || session <= 0) throw new InvalidOperationException("WRONG_SESSION");
        if (!DefaultDesktop(GetThreadDesktop(thread)))
        {
            Continuity.Interrupt();
            throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
        }
        var name = new StringBuilder(257);
        if (GetClassName(hwnd, name, name.Capacity) <= 0) return null;
        className = name.ToString();
        var created = app.StartTime.ToUniversalTime().Ticks;
        var threadCreated = ThreadCreated(app, thread);
        if (created <= 0 || app.HasExited || GetWindowThreadProcessId(hwnd, out int lastPid) != thread ||
            lastPid != pid) return null;
        return Continuity.Observe(hwnd, pid, created, session, thread, threadCreated, className);
    }

    // Read the owner on both sides of the sample. A title or rectangle never binds an HWND.
    private static DesktopWindow? Sample(nint hwnd, int session, WindowIdentity? bound)
    {
        if (Owner(hwnd, session, out var className) is not { } owner || !GetWindowRect(hwnd, out var bounds)) return null;
        var style = GetWindowLongPtr(hwnd, -20);
        if (style == 0 && Marshal.GetLastPInvokeError() != 0) return null;
        if (DwmGetWindowAttribute(hwnd, 14, out int cloaked, 4) != 0) return null;
        var caption = new StringBuilder(1025);
        // Discovery has no title grant. Only an already bound window can supply a caption.
        if (bound?.StillOwns(owner) == true) GetWindowText(hwnd, caption, caption.Capacity);
        var row = new DesktopWindow(owner, caption.ToString(), className, style, bounds.Left, bounds.Top,
            checked(bounds.Right - bounds.Left), checked(bounds.Bottom - bounds.Top),
            IsWindowVisible(hwnd), IsIconic(hwnd), cloaked != 0);
        return Owner(hwnd, session, out _) is { } current && owner.StillOwns(current) ? row : null;
    }

    internal static WindowIdentity Resolve(nint hwnd)
    {
        lock (Continuity)
        {
            using var self = Process.GetCurrentProcess();
            var generation = RequireDesktop();
            DesktopWindow? sample;
            try { sample = Sample(hwnd, self.SessionId, null); }
            catch { Continuity.Forget(hwnd); throw; }
            if (sample == null) Continuity.Forget(hwnd);
            if (generation != RequireDesktop() || sample is not { Selectable: true, OnScreen: true } row)
                throw new InvalidOperationException("WINDOW_UNAVAILABLE");
            return row.Owner;
        }
    }

    internal static WindowInventory Discover(CancellationToken cancel,
        IReadOnlyDictionary<nint, WindowIdentity>? known = null)
    {
        cancel.ThrowIfCancellationRequested();
        lock (Continuity)
        {
            try { return Enumerate(cancel, known, RequireDesktop()); }
            catch { Continuity.Interrupt(); throw; }
        }
    }

    private static WindowInventory Enumerate(CancellationToken cancel,
        IReadOnlyDictionary<nint, WindowIdentity>? known, IdentityGeneration generation)
    {
        using var self = Process.GetCurrentProcess();
        var handles = new List<nint>();
        var complete = EnumWindows((handle, _) =>
        {
            if (cancel.IsCancellationRequested) return false;
            handles.Add(handle);
            return true;
        }, 0);
        cancel.ThrowIfCancellationRequested();
        if (!complete) throw new InvalidOperationException("WINDOW_UNAVAILABLE");
        // EnumWindows includes hidden windows. An unlisted but still present HWND may keep its binding.
        Continuity.Retain(new HashSet<nint>(handles));
        var windows = new List<DesktopWindow>();
        int unavailable = 0, denied = 0;
        var session = self.SessionId;
        foreach (var handle in handles)
        {
            cancel.ThrowIfCancellationRequested();
            WindowIdentity? bound = known != null && known.TryGetValue(handle, out var prior) ? prior : null;
            if (bound == null && !Continuity.Tracks(handle) && !IsWindowVisible(handle)) continue;
            if (GetWindowThreadProcessId(handle, out int pid) != 0 && pid == Environment.ProcessId)
            {
                Continuity.Forget(handle);
                continue;
            }
            try
            {
                var sample = Sample(handle, session, bound);
                if (sample is not { } row || bound?.StillOwns(row.Owner) == false) unavailable++;
                else if (row.Listed(bound)) windows.Add(row);
            }
            catch (ArgumentException) { unavailable++; }
            catch (InvalidOperationException) { unavailable++; }
            catch (Win32Exception error) when (error.NativeErrorCode == 5) { denied++; }
            catch (Win32Exception) { unavailable++; }
        }
        cancel.ThrowIfCancellationRequested();
        if (generation != RequireDesktop()) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
        var inventory = new WindowInventory(windows, unavailable, denied, generation);
        if (!inventory.Complete) Continuity.Interrupt();
        return inventory;
    }
}
