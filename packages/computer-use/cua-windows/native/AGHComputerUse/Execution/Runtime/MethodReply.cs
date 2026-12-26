using System.Text.Json;

namespace Agnes.ComputerUse.Execution;

// Cross-field invariants are checked against the signed request before a
// reply leaves the worker. A failed write check must never imply not_sent.
internal static class MethodReply
{
    private static void Deny(bool condition, string code = "DENIED")
    {
        if (!condition) throw new WireRefusal(code);
    }

    private static bool Flag(JsonElement value, out bool flag)
    {
        flag = value.ValueKind == JsonValueKind.True;
        return value.ValueKind is JsonValueKind.True or JsonValueKind.False;
    }

    private static void Exact(JsonElement value, string[] required, string[]? optional = null)
    {
        Deny(value.ValueKind == JsonValueKind.Object, "DENIED");
        optional ??= [];
        var names = value.EnumerateObject().Select(field => field.Name).ToHashSet(StringComparer.Ordinal);
        foreach (var name in required) Deny(names.Contains(name), "DENIED");
        Deny(names.All(name => required.Contains(name) || optional.Contains(name)), "DENIED");
    }

    private static void UniqueWindows(JsonElement value)
    {
        Deny(value.ValueKind == JsonValueKind.Array, "UNAVAILABLE");
        foreach (var row in value.EnumerateArray()) Deny(row.ValueKind == JsonValueKind.Object, "UNAVAILABLE");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in value.EnumerateArray())
        {
            if (!row.TryGetProperty("windowId", out var id) || id.ValueKind != JsonValueKind.String ||
                string.IsNullOrEmpty(id.GetString()) || !ids.Add(id.GetString()!))
                throw new WireRefusal("STALE_TARGET");
        }
    }

    internal static void Validate(string method, JsonElement parameters, JsonElement value, bool semanticHover = false)
    {
        switch (method)
        {
            case "listWindows":
                UniqueWindows(value);
                break;
            case "getState":
            {
                Deny(value.ValueKind == JsonValueKind.Object, "STALE_TARGET");
                var expectedApp = parameters.TryGetProperty("appHandle", out var appParam) &&
                    appParam.ValueKind == JsonValueKind.String ? appParam.GetString() : null;
                var actualApp = value.TryGetProperty("appHandle", out var appRow) &&
                    appRow.ValueKind == JsonValueKind.String ? appRow.GetString() : null;
                if (expectedApp is null || actualApp is null || actualApp != expectedApp)
                    throw new WireRefusal("STALE_TARGET");
                var hasWindow = parameters.TryGetProperty("windowId", out var windowParam) &&
                    windowParam.ValueKind == JsonValueKind.String;
                if (hasWindow)
                {
                    Deny(value.TryGetProperty("windowId", out var windowRow) &&
                        windowRow.ValueKind == JsonValueKind.String &&
                        windowRow.GetString() == windowParam.GetString(), "DENIED");
                }
                else
                {
                    Deny(value.TryGetProperty("windowId", out var windowRow) &&
                        windowRow.ValueKind == JsonValueKind.Null, "DENIED");
                }
                if (parameters.TryGetProperty("cursor", out _) || value.TryGetProperty("nextCursor", out _))
                {
                    Deny(value.TryGetProperty("truncated", out var truncated) && Flag(truncated, out var flag) && flag, "DENIED");
                }
                if (!value.TryGetProperty("windows", out var windows)) throw new WireRefusal("UNAVAILABLE");
                UniqueWindows(windows);
                break;
            }
            case "wait":
            {
                Deny(value.ValueKind == JsonValueKind.Object, "UNAVAILABLE");
                Exact(value, ["matched", "timedOut", "changed"], ["observationId", "snapshotId", "delta"]);
                var matched = false;
                var timedOut = false;
                var changed = false;
                Deny(Flag(value.GetProperty("matched"), out matched) &&
                    Flag(value.GetProperty("timedOut"), out timedOut) &&
                    Flag(value.GetProperty("changed"), out changed), "UNAVAILABLE");
                Deny(matched != timedOut && !(timedOut && changed));
                if (!value.TryGetProperty("delta", out var delta)) return;
                var condition = parameters.TryGetProperty("condition", out var conditionValue) &&
                    conditionValue.ValueKind == JsonValueKind.String ? conditionValue.GetString() : "tree";
                Deny(condition == "tree");
                Deny(delta.ValueKind == JsonValueKind.Object);
                Exact(delta, ["added", "removed", "updated", "reordered", "partial"]);
                if (!delta.TryGetProperty("added", out var addedValue) || addedValue.ValueKind != JsonValueKind.Number ||
                    !addedValue.TryGetInt64(out var added) ||
                    !delta.TryGetProperty("removed", out var removedValue) || removedValue.ValueKind != JsonValueKind.Number ||
                    !removedValue.TryGetInt64(out var removed))
                    throw new WireRefusal("DENIED");
                var updatedValue = delta.GetProperty("updated");
                if (updatedValue.ValueKind != JsonValueKind.Array ||
                    added is < 0 or > 200 || removed is < 0 or > 200)
                    throw new WireRefusal("UNAVAILABLE");
                var updates = new List<string>();
                foreach (var item in updatedValue.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String || string.IsNullOrEmpty(item.GetString()))
                        throw new WireRefusal("UNAVAILABLE");
                    updates.Add(item.GetString()!);
                }
                if (updates.Count > 200) throw new WireRefusal("UNAVAILABLE");
                Deny(Flag(delta.GetProperty("reordered"), out var reordered), "UNAVAILABLE");
                var structural = added > 0 || removed > 0 || reordered;
                Deny(Flag(delta.GetProperty("partial"), out var partial), "UNAVAILABLE");
                Deny(!partial || !structural);
                Deny(changed || (!structural && updates.Count == 0));
                break;
            }
            case "mouseMove":
            {
                if (value.ValueKind != JsonValueKind.Object ||
                    !HasExact(value, ["dispatched", "hoverRoute", "systemPointerMoved"], ["foregroundChanged"]) ||
                    !value.TryGetProperty("dispatched", out var dispatchedValue) || !Flag(dispatchedValue, out var sent) ||
                    !value.TryGetProperty("systemPointerMoved", out var movedValue) || !Flag(movedValue, out var moved) ||
                    !value.TryGetProperty("hoverRoute", out var routeValue) || routeValue.ValueKind != JsonValueKind.String)
                    throw new WireRefusal("UNKNOWN_OUTCOME");
                var route = routeValue.GetString()!;
                var useSystem = parameters.TryGetProperty("useSystemInput", out var system) &&
                    system.ValueKind == JsonValueKind.True;
                if (route is not ("accessibility" or "window-message" or "system-pointer") ||
                    (semanticHover && route != "accessibility") ||
                    (route == "system-pointer") != useSystem ||
                    (moved && !(sent && route == "system-pointer")))
                    throw new WireRefusal("UNKNOWN_OUTCOME");
                break;
            }
            case "scroll":
            {
                if (value.ValueKind != JsonValueKind.Object ||
                    !HasExact(value, ["dispatched"], ["foregroundChanged"]) ||
                    !value.TryGetProperty("dispatched", out var dispatchedValue) || !Flag(dispatchedValue, out _))
                    throw new WireRefusal("UNKNOWN_OUTCOME");
                break;
            }
            case "show":
            case "moveWindow":
            case "resizeWindow":
            case "minimizeWindow":
            case "restoreWindow":
            case "closeWindow":
            {
                if (!parameters.TryGetProperty("windowId", out var window) || window.ValueKind != JsonValueKind.String) return;
                if (value.ValueKind != JsonValueKind.Object ||
                    !value.TryGetProperty("windowId", out var actual) || actual.ValueKind != JsonValueKind.String ||
                    actual.GetString() != window.GetString())
                    throw new WireRefusal("UNKNOWN_OUTCOME");
                break;
            }
        }
    }

    private static bool HasExact(JsonElement value, string[] required, string[] optional)
    {
        var names = value.EnumerateObject().Select(field => field.Name).ToHashSet(StringComparer.Ordinal);
        return required.All(names.Contains) && names.All(name => required.Contains(name) || optional.Contains(name));
    }
}
