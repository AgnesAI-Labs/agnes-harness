// Turns Host-authorized visual feedback events into drawing instructions for the standalone animator.
using System.Globalization;
using System.Text.Json;

namespace Agnes.ComputerUse.Execution;

internal sealed class VisualFeedback(Action<object> send)
{
    private readonly object gate = new();
    private string? owner;
    private bool enabled;
    private long until;
    private int sequence;

    private static long Now => Environment.TickCount64;

    private void Emit(object payload)
    {
        try { send(payload); }
        catch (Exception error) { NativeLog.Report("NATIVE_VISUAL_SEND", error); }
    }

    private static string WindowId(WindowState window) => window.Id.ToString(CultureInfo.InvariantCulture);

    internal void Handle(string method, JsonElement payload)
    {
        var turn = payload.GetProperty("turn").GetString()!;
        string? clearOwner = null;
        var clearAll = false;
        lock (gate)
        {
            switch (method)
            {
                case "turn.begin":
                    if (owner is { } previous && previous != turn) clearOwner = previous;
                    owner = turn;
                    enabled = payload.GetProperty("animation").GetBoolean();
                    until = Now + 650;
                    if (!enabled) clearAll = true;
                    break;
                case "feedback.preference":
                    if (owner != turn) return;
                    enabled = payload.GetProperty("animation").GetBoolean();
                    if (!enabled) clearAll = true;
                    break;
                case "feedback.keepAlive":
                    if (owner == turn) until = Now + 650;
                    break;
                case "turn.end":
                    if (owner != turn) return;
                    owner = null;
                    clearOwner = turn;
                    break;
            }
        }
        if (clearAll) Emit(new { kind = "clearAll" });
        else if (clearOwner is { } cleared) Emit(new { kind = "clear", owner = cleared });
    }

    private string? Current()
    {
        lock (gate) return owner is { } current && enabled && Now < until ? current : null;
    }

    internal void Light(WindowState window)
    {
        if (Current() is not { } active) return;
        if (!window.IsCurrent || !WindowState.IsOnScreen(window.Id) || DesktopSession.Locked() != false) return;
        if (!window.TryGeometry(out _)) return;
        Emit(new { kind = "light", owner = active, window = WindowId(window) });
    }

    internal void Point(WindowState window, double x, double y, PointerGesture gesture)
    {
        if (Current() is not { } active) return;
        if (!window.IsCurrent || !WindowState.IsOnScreen(window.Id) || DesktopSession.Locked() != false) return;
        if (!double.IsFinite(x) || !double.IsFinite(y) || !window.TryGeometry(out var geometry)) return;
        if (x < 0 || y < 0 || x >= geometry.Pixels.Width || y >= geometry.Pixels.Height) return;
        object body = gesture switch
        {
            PointerGesture.Click click => new { kind = "click", count = click.Count, holdMs = click.HoldMs },
            PointerGesture.Drag drag when double.IsFinite(drag.ToX) && double.IsFinite(drag.ToY) =>
                new { kind = "drag", toX = drag.ToX, toY = drag.ToY, durationMs = drag.DurationMs },
            _ => new { kind = "move" },
        };
        int next;
        lock (gate) next = ++sequence;
        Emit(new { kind = "light", owner = active, window = WindowId(window) });
        Emit(new { kind = "point", owner = active, window = WindowId(window), sequence = next, x, y, gesture = body });
    }
}
