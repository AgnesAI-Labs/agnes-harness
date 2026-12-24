using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using ShapePath = System.Windows.Shapes.Path;

// Owned by the helper dispatcher. Frame coordinates are physical screen pixels.
internal sealed class ActionOverlay : IDisposable
{
    private const int ExtendedStyle = -20;
    private const int Flags = 0x08000000 | 0x80000 | 0x80 | 0x20; // no activate, layered, tool, transparent
    [DllImport("user32.dll")] private static extern int GetWindowLongW(IntPtr window, int index);
    [DllImport("user32.dll")] private static extern int SetWindowLongW(IntPtr window, int index, int value);
    [DllImport("user32.dll")] private static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    private readonly DispatcherTimer timeout = new();
    private readonly ShapePath marker = new() { Stroke = Brushes.RoyalBlue };
    private readonly ShapePath outline = new() { Stroke = Brushes.White };
    private readonly Window panel = new() {
        WindowStyle = WindowStyle.None, AllowsTransparency = true, Background = Brushes.Transparent,
        ShowActivated = false, ShowInTaskbar = false, Focusable = false, IsHitTestVisible = false,
        ResizeMode = ResizeMode.NoResize
    };
    private readonly IntPtr handle;
    private bool disposed;

    internal ActionOverlay()
    {
        panel.Content = new System.Windows.Controls.Grid { ClipToBounds = true, Children = { outline, marker } };
        handle = new WindowInteropHelper(panel).EnsureHandle();
        SetWindowLongW(handle, ExtendedStyle, GetWindowLongW(handle, ExtendedStyle) | Flags);
        timeout.Tick += (_, _) => Clear();
    }

    internal void Draw(int x, int y, int width, int height, Geometry path, double opacity,
                       double remainingMs, Func<IntPtr, uint, bool> verified)
    {
        if (disposed) return;
        try {
            if (!(remainingMs > 0 && remainingMs <= 650 && opacity >= 0 && opacity <= 1) ||
                width <= 0 || height <= 0 || (GetWindowLongW(handle, ExtendedStyle) & Flags) != Flags ||
                !SetWindowDisplayAffinity(handle, 0x11) ||
                !SetWindowPos(handle, new IntPtr(-1), x, y, width, height, 0x10)) { Clear(); return; }
            uint dpi = GetDpiForWindow(handle);
            if (dpi == 0 || !verified(handle, dpi)) { Clear(); return; }
            double scale = 96.0 / dpi;
            var geometry = path.Clone();
            geometry.Transform = new ScaleTransform(scale, scale);
            marker.StrokeThickness = 2 * scale;
            outline.StrokeThickness = 4 * scale;
            marker.Data = outline.Data = geometry;
            panel.Opacity = opacity;
            timeout.Stop();
            timeout.Interval = TimeSpan.FromMilliseconds(remainingMs);
            timeout.Start();
            panel.Show();
        } catch { Clear(); }
    }

    internal void Clear()
    {
        timeout.Stop();
        if (!disposed) panel.Hide();
        marker.Data = outline.Data = null;
    }

    public void Dispose()
    {
        if (disposed) return;
        Clear();
        disposed = true;
        panel.Close();
    }
}
