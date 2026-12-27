// Window placement extensions operate on the admitted HWND and invalidate its observation.
using System.Globalization;
using System.Text.Json;

namespace Agnes.ComputerUse.Execution;

internal sealed partial class DesktopExecutor
{
    private ResolvedOperation ResolveWindowOperation(NativeRequest request, ClientState state, RequestContext context,
        Action<WindowState?> record)
    {
        DesktopSession.RequireInteractive();
        var parameters = request.Params;
        var app = state.App(String(parameters, "appHandle"));
        var target = Selected(app, parameters, context);
        return new(async () => await sta.Invoke(_ =>
        {
            context.Check();
            var foregroundBefore = Win32.GetForegroundWindow();
            var focusBefore = WaitSamples.Focus(target).Receiver;
            var method = request.Method;
            Bounds? bounds = null;
            if (method == "moveWindow")
            {
                var x = parameters.GetProperty("x").GetInt32();
                var y = parameters.GetProperty("y").GetInt32();
                if (!Win32.SetWindowPos(target.Handle, 0, x, y, 0, 0,
                        Win32.SWP_NOSIZE | Win32.SWP_NOZORDER | Win32.SWP_NOACTIVATE))
                    throw new NativeFailure("UNSUPPORTED", "Windows refused to move the window");
                bounds = target.TryGeometry(out var geometry) ? geometry.Bounds : new Bounds(x, y, 0, 0);
            }
            else if (method == "resizeWindow")
            {
                var width = parameters.GetProperty("width").GetInt32();
                var height = parameters.GetProperty("height").GetInt32();
                if (!Win32.SetWindowPos(target.Handle, 0, 0, 0, width, height,
                        Win32.SWP_NOMOVE | Win32.SWP_NOZORDER | Win32.SWP_NOACTIVATE))
                    throw new NativeFailure("UNSUPPORTED", "Windows refused to resize the window");
                bounds = target.TryGeometry(out var geometry) ? geometry.Bounds : new Bounds(0, 0, width, height);
            }
            else if (method == "minimizeWindow")
            {
                if (!Win32.ShowWindowAsync(target.Handle, Win32.SW_MINIMIZE))
                    throw new NativeFailure("UNSUPPORTED", "Windows refused to minimize the window");
            }
            else if (method == "restoreWindow")
            {
                if (!Win32.ShowWindowAsync(target.Handle, Win32.SW_RESTORE))
                    throw new NativeFailure("UNSUPPORTED", "Windows refused to restore the window");
                bounds = target.TryGeometry(out var geometry) ? geometry.Bounds : new Bounds(0, 0, 0, 0);
            }
            else if (method == "closeWindow")
            {
                if (!Win32.PostMessage(target.Handle, Win32.WM_CLOSE, 0, 0))
                    throw new NativeFailure("UNSUPPORTED", "Windows refused to close the window");
            }
            else throw new NativeFailure("UNSUPPORTED", "Unknown window operation");
            target.InvalidateObservation();
            record(target);
            return WindowExtensionResult(target, foregroundBefore, focusBefore, bounds);
        }, context.Cancellation));
    }

    private static object WindowExtensionResult(WindowState target, nint foregroundBefore, nint focusBefore, Bounds? bounds)
    {
        var foregroundAfter = Win32.GetForegroundWindow();
        var focusAfter = WaitSamples.Focus(target).Receiver;
        var foregroundChanged = foregroundBefore == 0 || foregroundAfter == 0
            ? (bool?)null : foregroundBefore != foregroundAfter;
        var focusChanged = focusBefore == 0 || focusAfter == 0 ? (bool?)null : focusBefore != focusAfter;
        var windowId = target.Id.ToString(CultureInfo.InvariantCulture);
        return bounds is { } value
            ? new { dispatched = true, foregroundChanged, windowId, focusChanged, onCurrentSpace = (bool?)null, bounds = value }
            : new { dispatched = true, foregroundChanged, windowId, focusChanged, onCurrentSpace = (bool?)null };
    }
}
