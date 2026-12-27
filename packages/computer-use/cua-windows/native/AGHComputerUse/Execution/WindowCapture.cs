using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Agnes.ComputerUse.Execution;

internal sealed record CapturedWindow(byte[] Png, int PixelWidth, int PixelHeight, WindowGeometry Geometry)
{
    internal string Digest => Convert.ToHexString(SHA256.HashData(Png)).ToLowerInvariant();
}

internal sealed class WindowCapture
{
    internal static bool IsSupported => true;

    internal async Task<object> Capture(AppState app, WindowState window, RequestContext context,
        Action<CapturedWindow>? onCaptured = null)
    {
        var captured = await CapturePng(app, window, context, observe: true);
        // Capture pixels can differ from the visible window bounds; the Host maps screenshot pixels to those bounds.
        if (4 * ((captured.Png.Length + 2L) / 3) > context.Config.MaxResponseBytes)
            throw new NativeFailure("NATIVE_RESPONSE_LIMIT", "The screenshot exceeds the configured response byte limit");
        onCaptured?.Invoke(captured);
        return new
        {
            mimeType = "image/png", data = Convert.ToBase64String(captured.Png),
            pixelWidth = captured.PixelWidth, pixelHeight = captured.PixelHeight,
            windowId = window.Id.ToString(CultureInfo.InvariantCulture),
            bounds = captured.Geometry.Bounds, coordinateSpace = "screenshot-pixels",
        };
    }

    internal async Task<CapturedWindow> CapturePng(AppState app, WindowState window, RequestContext context, bool observe)
    {
        var geometry = window.Geometry(app, context);
        using var bitmap = await CaptureBitmap(window.Handle, geometry, context);
        using var stream = new MemoryStream();
        context.Check();
        bitmap.Save(stream, ImageFormat.Png);
        context.Check();
        var bytes = stream.ToArray();
        DesktopSession.RequireInteractive();
        var current = window.Geometry(app, context);
        if (current.Pixels.Width != geometry.Pixels.Width || current.Pixels.Height != geometry.Pixels.Height || current.Dpi != geometry.Dpi)
            throw new NativeFailure("WINDOW_CHANGED", "The window size or display scale changed during capture; capture the window again");
        if (observe) window.Observe(current);
        return new(bytes, bitmap.Width, bitmap.Height, current);
    }

    private static Task<Bitmap> CaptureBitmap(nint hwnd, WindowGeometry geometry, RequestContext context)
    {
        context.Check();
        if (!IsSupported)
            throw new NativeFailure("UNSUPPORTED", "Window capture is not supported on this system");
        if (Win32.IsIconic(hwnd))
            throw new NativeFailure("WINDOW_MINIMIZED", "Cannot capture a minimized window");
        var width = geometry.Pixels.Width;
        var height = geometry.Pixels.Height;
        if (width <= 0 || height <= 0)
            throw new NativeFailure("WINDOW_CHANGED", "The window has no usable capture size");

        var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        try
        {
            using var graphics = Graphics.FromImage(bitmap);
            var hdc = graphics.GetHdc();
            bool captured;
            try
            {
                // PW_RENDERFULLCONTENT includes DirectComposition content on supported Windows versions.
                captured = PrintWindow(hwnd, hdc, 2);
            }
            finally { graphics.ReleaseHdc(hdc); }
            if (!captured)
            {
                context.Check();
                if (Win32.IsIconic(hwnd))
                    throw new NativeFailure("WINDOW_MINIMIZED", "Cannot capture a minimized window");
                graphics.CopyFromScreen(geometry.Pixels.Left, geometry.Pixels.Top, 0, 0,
                    new Size(width, height), CopyPixelOperation.SourceCopy);
            }
            context.Check();
            return Task.FromResult(bitmap);
        }
        catch
        {
            bitmap.Dispose();
            throw;
        }
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PrintWindow(nint window, nint hdc, uint flags);
}
