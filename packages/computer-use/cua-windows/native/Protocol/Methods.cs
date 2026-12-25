using System.Text.Json;
using static Agnes.ComputerUse.Protocol.Rules;

namespace Agnes.ComputerUse.Protocol;

internal static partial class Methods
{
    private sealed record Definition(bool Native, Rule Parameters, Rule Result);

    // As in validateOperation, JSON values inside dynamic arguments are bounded too.
    private static bool Bounded(JsonElement value, int depth = 0) => value.ValueKind switch
    {
        JsonValueKind.Array => depth <= 32 && value.EnumerateArray().All(item => Bounded(item, depth + 1)),
        JsonValueKind.Object => depth <= 32 && value.EnumerateObject().All(field => Bounded(field.Value, depth + 1)),
        _ => true
    };

    internal static bool Accepts(JsonElement op, bool nativeOnly = false,
        IReadOnlySet<string>? systemInput = null, bool directedScroll = true)
    {
        if (!JsonObject(op) || op.EnumerateObject().Count() != 2 ||
            !op.TryGetProperty("method", out var name) || name.ValueKind != JsonValueKind.String ||
            !Definitions.TryGetValue(name.GetString()!, out var definition) ||
            (nativeOnly && !definition.Native) || !op.TryGetProperty("params", out var p) ||
            !definition.Parameters(p) || !Bounded(op)) return false;
        if (p.TryGetProperty("useSystemInput", out var system) && systemInput?.Contains(name.GetString()!) != true)
            return false;

        // Cross-field restrictions in @agnes/cua/tool are outside TypeBox.
        switch (name.GetString())
        {
            case "wait":
                return !p.TryGetProperty("quietMs", out var quiet) ||
                    quiet.GetInt32() <= p.GetProperty("timeoutMs").GetInt32();
            case "click":
                return !p.TryGetProperty("clickCount", out var count) || count.GetInt32() != 2 ||
                    !p.TryGetProperty("mouseButton", out var button) || button.ValueEquals("left");
            case "scroll":
                // As in branchFor, an omitted flag and false both select directed scrolling.
                if (!directedScroll && system.ValueKind != JsonValueKind.True) return false;
                return p.GetProperty("deltaLinesX").GetInt32() != 0 || p.GetProperty("deltaLinesY").GetInt32() != 0;
            case "drag":
                return p.GetProperty("fromX").GetDouble() != p.GetProperty("toX").GetDouble() ||
                    p.GetProperty("fromY").GetDouble() != p.GetProperty("toY").GetDouble();
            case "pressKey":
                if (!p.TryGetProperty("modifiers", out var mods)) return true;
                var keys = mods.EnumerateArray().Select(m => m.GetString()!.ToLowerInvariant());
                return p.GetProperty("key").GetString()!.ToLowerInvariant() switch
                {
                    "v" or "keyv" => !keys.Any(k => k is "command" or "control" or "ctrl" or "meta"),
                    "ins" or "insert" => !keys.Contains("shift"),
                    _ => true
                };
            default:
                return true;
        }
    }

    // Select the result schema from the original operation, never from the reply.
    internal static bool AcceptsResult(JsonElement op, JsonElement result,
        IReadOnlySet<string>? systemInput = null, bool directedScroll = true)
    {
        if (!Accepts(op, systemInput: systemInput, directedScroll: directedScroll)) return false;
        var method = op.GetProperty("method").GetString()!;
        if (!Definitions[method].Result(result) || !Bounded(result)) return false;
        var p = op.GetProperty("params");
        if (method == "wait" && result.TryGetProperty("delta", out var delta))
        {
            // Omitting condition selects tree. A stable wait with source tree is still a stable wait.
            if (p.TryGetProperty("condition", out var condition) && !condition.ValueEquals("tree")) return false;
            var structural = delta.GetProperty("added").GetInt32() != 0 ||
                delta.GetProperty("removed").GetInt32() != 0 || delta.GetProperty("reordered").GetBoolean();
            if (structural && delta.GetProperty("partial").GetBoolean()) return false;
            return result.GetProperty("changed").GetBoolean() ||
                (!structural && delta.GetProperty("updated").GetArrayLength() == 0);
        }
        if (JsonObject(result))
        {
            foreach (var key in new[] { "appHandle", "windowId" })
                if (p.TryGetProperty(key, out var expected) && result.TryGetProperty(key, out var actual) &&
                    actual.GetString() != expected.GetString()) return false;
            if (method == "getState" && !p.TryGetProperty("windowId", out _) &&
                !Null(result.GetProperty("windowId"))) return false;
        }
        if (method is "listWindows" or "getState")
        {
            var rows = method == "getState" ? result.GetProperty("windows") : result;
            var ids = new HashSet<string>(StringComparer.Ordinal);
            return rows.EnumerateArray().All(row => ids.Add(row.GetProperty("windowId").GetString()!));
        }
        return true;
    }
}
