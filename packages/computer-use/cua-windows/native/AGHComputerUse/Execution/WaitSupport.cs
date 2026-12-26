// Wait baselines and samples remain private to one lease; wire results carry no sampled content.
using System.Globalization;

namespace Agnes.ComputerUse.Execution;

internal sealed record StateSample(Bounds Bounds, string Visibility);
internal sealed record FocusSample(bool Active, nint Receiver);
internal sealed record WaitWindowRow(StateSample State, FocusSample Focus);
internal sealed record WaitTreeSample(IReadOnlyList<(string ElementId, string Row)> Rows, bool Complete);

internal sealed record WaitPixelBaseline(string Token, string AppHandle, nint WindowHandle, Bounds Bounds,
    int PixelWidth, int PixelHeight, string Digest);

internal sealed record WaitWindowsBaseline(string Token, string AppHandle, HashSet<string> Members,
    Dictionary<string, WaitWindowRow> Rows);

internal static class WaitSamples
{
    internal static string WindowToken(nint handle) => handle.ToString(CultureInfo.InvariantCulture);

    internal static StateSample State(WindowState window, WindowGeometry geometry)
    {
        var visibility = !Win32.IsWindowVisible(window.Handle) ? "hidden"
            : Win32.IsIconic(window.Handle) ? "minimized"
            : Win32.DwmGetWindowAttribute(window.Handle, 14, out int cloaked, sizeof(int)) == 0 && cloaked != 0 ? "cloaked"
            : "onscreen";
        return new(geometry.Bounds, visibility);
    }

    internal static StateSample State(WindowState window)
    {
        if (!window.TryGeometry(out var geometry)) throw new NativeFailure("WINDOW_CHANGED", "The selected window geometry is unavailable");
        return State(window, geometry);
    }

    internal static FocusSample Focus(WindowState window)
    {
        var foreground = Win32.GetForegroundWindow();
        var active = foreground != 0 && Win32.GetAncestor(foreground, 2) == window.Handle;
        nint receiver = 0;
        var thread = Win32.GetWindowThreadProcessId(window.Handle, out _);
        if (thread != 0)
        {
            var info = new Win32.GuiThreadInfo { Size = (uint)System.Runtime.InteropServices.Marshal.SizeOf<Win32.GuiThreadInfo>() };
            if (Win32.GetGUIThreadInfo(thread, ref info))
                receiver = info.Focus != 0 ? info.Focus : info.Active;
        }
        return new(active, receiver);
    }

    internal static WaitWindowsBaseline FromWindows(string token, AppState app, WindowState[] windows)
    {
        var members = new HashSet<string>(StringComparer.Ordinal);
        var rows = new Dictionary<string, WaitWindowRow>(StringComparer.Ordinal);
        foreach (var window in windows)
        {
            var id = WindowToken(window.Id);
            members.Add(id);
            if (window.TryGeometry(out var geometry))
                rows[id] = new(State(window, geometry), Focus(window));
        }
        return new(token, app.Handle, members, rows);
    }
}
