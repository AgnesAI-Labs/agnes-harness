// One Host instruction per JSON line, and the one-line answer to it.
using System.Globalization;
using System.Text.Json;
using Point = System.Windows.Point;

namespace Agnes.ComputerUse.Animations;

/// <summary>Pointer input in the target window's physical pixels: a move when <c>Count</c> is 0, otherwise
/// <c>Count</c> presses held for <c>Hold</c> ms, or a press dragged to <c>Destination</c> over <c>Duration</c> ms.</summary>
internal readonly record struct Cue(double X, double Y, int Count = 0, int Hold = 0, Point? Destination = null,
                                    int Duration = 0);

/// <summary>A flat drawing instruction: <c>light</c>, <c>point</c>, <c>clear</c> or <c>clearAll</c>.</summary>
internal sealed record Instruction(long Id, string Method, string Owner = "", nint Window = 0, Cue Cue = default,
                                   int TimeoutMs = 10_000)
{
    private static bool Finite(double value) => value is >= double.MinValue and <= double.MaxValue;

    internal static Instruction? Parse(string line, out long? id)
    {
        id = null;
        JsonDocument document;
        try { document = JsonDocument.Parse(line); }
        catch (JsonException) { return null; }
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("id", out var idValue) || idValue.ValueKind != JsonValueKind.Number ||
                !idValue.TryGetInt64(out var value))
                return null;
            id = value;
            if (!root.TryGetProperty("method", out var methodValue) || methodValue.ValueKind != JsonValueKind.String)
                return null;
            var method = methodValue.GetString();
            if (method == "clearAll") return new Instruction(value, "clearAll");
            if (!root.TryGetProperty("owner", out var ownerValue) || ownerValue.ValueKind != JsonValueKind.String ||
                ownerValue.GetString() is not { Length: > 0 and <= 1024 } owner)
                return null;
            if (method == "clear") return new Instruction(value, "clear", owner);
            if (!root.TryGetProperty("window", out var windowValue) ||
                windowValue.ValueKind != JsonValueKind.String ||
                !TryWindow(windowValue.GetString(), out var window))
                return null;
            if (method == "light") return new Instruction(value, "light", owner, window);
            if (method != "point" ||
                !root.TryGetProperty("x", out var xValue) || xValue.ValueKind != JsonValueKind.Number ||
                !xValue.TryGetDouble(out var x) || !Finite(x) ||
                !root.TryGetProperty("y", out var yValue) || yValue.ValueKind != JsonValueKind.Number ||
                !yValue.TryGetDouble(out var y) || !Finite(y) ||
                !root.TryGetProperty("gesture", out var gestureValue) ||
                !ReadGesture(gestureValue, out var gesture))
                return null;
            var timeout = 10_000;
            if (root.TryGetProperty("timeoutMs", out var timeoutValue))
            {
                if (timeoutValue.ValueKind != JsonValueKind.Number || !timeoutValue.TryGetInt32(out timeout) ||
                    timeout <= 0)
                    return null;
            }
            return new Instruction(value, "point", owner, window, new Cue(x, y, gesture.Count, gesture.Hold,
                gesture.Destination, gesture.Duration), timeout);
        }
    }

    private static bool ReadGesture(JsonElement value, out (int Count, int Hold, Point? Destination, int Duration) gesture)
    {
        gesture = default;
        if (value.ValueKind != JsonValueKind.Object ||
            !value.TryGetProperty("kind", out var kindValue) || kindValue.ValueKind != JsonValueKind.String)
            return false;
        switch (kindValue.GetString())
        {
            case "move":
                return true;
            case "click":
                if (!value.TryGetProperty("count", out var countValue) || countValue.ValueKind != JsonValueKind.Number ||
                    !countValue.TryGetInt32(out var count) || count is < 1 or > 2 ||
                    !value.TryGetProperty("holdMs", out var holdValue) || holdValue.ValueKind != JsonValueKind.Number ||
                    !holdValue.TryGetInt32(out var hold) || hold is < 0 or > 600_000) return false;
                gesture = (count, hold, null, 0);
                return true;
            case "drag":
                if (!value.TryGetProperty("toX", out var toXValue) || toXValue.ValueKind != JsonValueKind.Number ||
                    !toXValue.TryGetDouble(out var toX) || !Finite(toX) ||
                    !value.TryGetProperty("toY", out var toYValue) || toYValue.ValueKind != JsonValueKind.Number ||
                    !toYValue.TryGetDouble(out var toY) || !Finite(toY) ||
                    !value.TryGetProperty("durationMs", out var durationValue) ||
                    durationValue.ValueKind != JsonValueKind.Number || !durationValue.TryGetInt32(out var duration) ||
                    duration is < 0 or > 600_000) return false;
                gesture = (1, 0, new Point(toX, toY), duration);
                return true;
            default:
                return false;
        }
    }

    private static bool TryWindow(string? value, out nint window)
    {
        window = 0;
        if (!long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) || parsed <= 0 ||
            parsed != (nint)parsed) return false;
        window = (nint)parsed;
        return true;
    }

    /// <summary>The answer line to instruction <paramref name="id"/>; <paramref name="error"/> reports a refused instruction.</summary>
    internal static string Answer(long id, string? error = null) =>
        error is null ? JsonSerializer.Serialize(new { id }) : JsonSerializer.Serialize(new { id, error });
}
