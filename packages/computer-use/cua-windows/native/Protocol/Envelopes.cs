using System.Text;
using System.Text.Json;
using static Agnes.ComputerUse.Protocol.Rules;

namespace Agnes.ComputerUse.Protocol;

// Structural checks for the Windows execution lane only. No keys, grants or leases
// are issued or verified here. Management and Mac feedback do not use this lane.
internal static class Envelopes
{
    private static readonly Rule Positive = Number(1, null, true, false);
    private static readonly Rule Epoch = Number(0, null, true, false);
    private static readonly Rule Version = Literal(Methods.Version);
    private static bool Reference(JsonElement v) => v.ValueKind == JsonValueKind.String &&
        v.GetString() is { Length: > 0 and <= 1024 } s && !s.Any(char.IsControl);
    private static bool Hex(JsonElement v) => v.ValueKind == JsonValueKind.String &&
        v.GetString() is { Length: 64 } s && s.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static bool Binary(JsonElement v, int? size = null)
    {
        if (v.ValueKind != JsonValueKind.String || v.GetString() is not { Length: > 0 } s) return false;
        try
        {
            var bytes = Convert.FromBase64String(s);
            return (size == null || bytes.Length == size) && Convert.ToBase64String(bytes) == s;
        }
        catch (FormatException) { return false; }
    }

    internal static readonly Rule Sealed = Shape(
        ("seq", Positive, true), ("body", v => Binary(v), true), ("tag", v => Binary(v, 16), true));

    private static readonly Rule Request = Shape(
        ("kind", Literal("request"), true), ("header", JsonObject, true), ("payload", JsonObject, true));
    private static readonly Rule Header = Shape(
        ("v", Version, true), ("connection", Reference, true), ("requestId", Reference, true),
        ("seq", Positive, true), ("timeoutMs", Number(1, 30000, true, false), true),
        ("method", Reference, true), ("leaseId", Reference, false), ("actionId", Reference, false));
    private static readonly Rule Start = Shape(
        ("min", Version, true), ("max", Version, true), ("role", Literal("execution"), true),
        ("helperBuild", Reference, true), ("manifestDigest", Hex, true),
        ("contractSha256", Hex, true), ("challenge", Hex, true));
    private static readonly Rule Proof = Shape(("proof", Hex, true));
    private static readonly Rule Answer = Shape(("challenge", Hex, true), ("proof", Hex, true));

    internal static bool HelloRequest(JsonElement frame)
    {
        if (!Request(frame)) return false;
        var h = frame.GetProperty("header");
        var p = frame.GetProperty("payload");
        if (!Header(h) || !h.GetProperty("method").ValueEquals("hello") ||
            h.TryGetProperty("leaseId", out _) || h.TryGetProperty("actionId", out _)) return false;
        return h.GetProperty("seq").GetInt64() switch { 1 => Start(p), 2 => Proof(p), _ => false };
    }

    private static readonly Rule Response = Shape(
        ("kind", Literal("response"), true), ("requestId", Reference, true),
        ("seq", Positive, true), ("ok", Literal(true), true), ("payload", JsonObject, true));

    internal static bool HelloResponse(JsonElement frame) => Response(frame) &&
        (frame.GetProperty("seq").GetInt64() switch
        {
            1 => Answer(frame.GetProperty("payload")),
            2 => Proof(frame.GetProperty("payload")),
            _ => false
        });

    private static readonly Rule Open = Shape(
        ("actor", Reference, true), ("profile", Reference, true), ("generation", Reference, true),
        ("device", Reference, true), ("desktop", Reference, true), ("rootId", Reference, true),
        ("session", Reference, true), ("lane", Reference, true), ("toolUseId", Reference, true),
        ("cancelEpoch", Epoch, true), ("definitionFingerprint", Reference, true),
        ("permissionMode", AnyOf(Literal("app"), Literal("step")), true));
    private static readonly Rule Interrupt = Shape(
        ("leaseId", Reference, true), ("epoch", Epoch, true), ("actionId", Reference, false));
    private static readonly Rule Operation = Shape(
        ("toolUseId", Reference, true), ("request", Text(1), true), ("grantRevision", Positive, true),
        ("cancelEpoch", Epoch, true), ("operationId", Reference, true), ("permit", Reference, true),
        ("destination", AnyOf(Literal("history"), Literal("sample")), false));

    // Only for the decoded inner message. Frames never accepts these requests as plaintext packets.
    internal static bool ExecutionRequest(JsonElement frame, IReadOnlySet<string>? systemInput = null,
        bool directedScroll = true)
    {
        if (!Request(frame)) return false;
        var h = frame.GetProperty("header");
        var p = frame.GetProperty("payload");
        if (!Header(h)) return false;
        var method = h.GetProperty("method").GetString();
        if (h.TryGetProperty("leaseId", out var lease) != (method is not ("ping" or "open"))) return false;
        var action = h.TryGetProperty("actionId", out var id) ? id.GetString() : null;
        if (method is "cancel" or "revoke")
            return Interrupt(p) && p.GetProperty("leaseId").GetString() == lease.GetString() &&
                action == (p.TryGetProperty("actionId", out var other) ? other.GetString() : null);
        if (action != null) return false;
        if (method is "close" or "ping") return !p.EnumerateObject().Any();
        if (method == "open") return Open(p);
        if (method != "operate" || !Operation(p)) return false;

        var op = Frames.Parse(Encoding.UTF8.GetBytes(p.GetProperty("request").GetString()!));
        if (!Methods.Accepts(op, nativeOnly: true, systemInput: systemInput, directedScroll: directedScroll))
            return false;
        if (!p.TryGetProperty("destination", out var dest)) return true;
        var name = op.GetProperty("method").GetString();
        return dest.ValueEquals("history") ? name == "screenshot" :
            name is "getState" or "invoke" or "performAction" or "click";
    }
}
