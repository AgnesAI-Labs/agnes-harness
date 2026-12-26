using System.Buffers.Binary;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Agnes.ComputerUse.Protocol;

namespace Agnes.ComputerUse.Execution;

internal sealed class WireRefusal(string code) : Exception(code)
{
    internal string Code { get; } = code;
}

internal static class WindowsWireMethods
{
    internal static readonly HashSet<string> SystemInput = new(StringComparer.Ordinal)
    {
        "toggleMouse", "mouseMove", "click", "pressKey", "sendKeyEvent", "drag", "scroll",
    };

    private static readonly HashSet<string> SealedMethods = new(StringComparer.Ordinal)
    {
        "hello", "open", "operate", "ping", "close", "cancel", "revoke",
        "turn.begin", "turn.end", "feedback.preference", "feedback.keepAlive",
    };

    internal static bool IsSealedMethod(string method) => SealedMethods.Contains(method);

    internal static bool IsReference(JsonElement value) => value.ValueKind == JsonValueKind.String &&
        value.GetString() is { Length: > 0 and <= 1024 } text && !text.Any(char.IsControl);

    internal static bool IsHex64(string? value) => value is { Length: 64 } &&
        value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    internal static string Hex(byte[] bytes) => Convert.ToHexString(bytes).ToLowerInvariant();

    internal static string Sha256Hex(byte[] bytes) => Hex(SHA256.HashData(bytes));

    internal static string Sha256Hex(string text) => Sha256Hex(Encoding.UTF8.GetBytes(text));

    internal static bool ValidGuid(string? value) =>
        value != null && Guid.TryParseExact(value, "D", out _);

    internal static bool CanonicalBase64(JsonElement value, out byte[] bytes)
    {
        bytes = [];
        if (value.ValueKind != JsonValueKind.String) return false;
        var text = value.GetString();
        if (string.IsNullOrEmpty(text)) return false;
        try
        {
            var decoded = Convert.FromBase64String(text);
            if (Convert.ToBase64String(decoded) != text) return false;
            bytes = decoded;
            return true;
        }
        catch (FormatException) { return false; }
    }
}

internal sealed class Pairing
{
    private static readonly JsonSerializerOptions BindingOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly byte[] key;

    internal byte[] Transcript { get; }

    internal Pairing(byte[] secret, byte[] firstHello, string challenge, string arch, string device, string desktop)
    {
        if (secret.Length != 32 || !secret.Any(value => value != 0) || firstHello.Length is 0 or > Methods.MaxFrame ||
            !WindowsWireMethods.IsHex64(challenge))
            throw new WireRefusal("DENIED");
        key = (byte[])secret.Clone();
        var binding = JsonSerializer.Serialize(new[] { "win32", arch, device, desktop }, BindingOptions);
        var material = new byte[firstHello.Length + 64 + Encoding.UTF8.GetByteCount(binding)];
        firstHello.CopyTo(material, 0);
        Encoding.ASCII.GetBytes(challenge).CopyTo(material, firstHello.Length);
        Encoding.UTF8.GetBytes(binding).CopyTo(material, firstHello.Length + 64);
        Transcript = SHA256.HashData(material);
    }

    internal byte[] Key => key;

    private byte[] Input(string stage)
    {
        var prefix = Encoding.ASCII.GetBytes($"agh-cua-v2/{stage}/");
        var data = new byte[prefix.Length + Transcript.Length];
        prefix.CopyTo(data, 0);
        Transcript.CopyTo(data, prefix.Length);
        return data;
    }

    private byte[] ProofBytes(string stage) => HMACSHA256.HashData(key, Input(stage));

    private string Proof(string stage) => WindowsWireMethods.Hex(ProofBytes(stage));

    internal string HelperProof => Proof("helper");

    internal (string Ready, AuthenticatedLane Work, AuthenticatedLane Control) Finish(byte[] hostProof)
    {
        var expected = ProofBytes("host");
        if (hostProof.Length != expected.Length || !CryptographicOperations.FixedTimeEquals(hostProof, expected))
            throw new WireRefusal("DENIED");
        return (Proof("ready"),
            new AuthenticatedLane(key, Transcript, "work"),
            new AuthenticatedLane(key, Transcript, "control"));
    }
}

internal sealed class AuthenticatedLane
{
    internal const int FrameByteLimit = 256 * 1024;
    private const long MaxSafeInteger = 9_007_199_254_740_991;

    private readonly byte[] transcript;
    private byte[]? tx;
    private byte[]? rx;
    private long sent;
    private long received;

    internal AuthenticatedLane(byte[] key, byte[] transcript, string channel)
    {
        this.transcript = (byte[])transcript.Clone();
        byte[] Derive(string sender) => HKDF.DeriveKey(HashAlgorithmName.SHA256, key, 32,
            this.transcript, Encoding.UTF8.GetBytes($"agh-cua-v2/{channel}/{sender}"));
        tx = Derive("helper");
        rx = Derive("host");
    }

    internal void Close()
    {
        if (tx != null) CryptographicOperations.ZeroMemory(tx);
        if (rx != null) CryptographicOperations.ZeroMemory(rx);
        tx = null;
        rx = null;
    }

    private static byte[] Nonce(long seq)
    {
        if (seq < 0 || seq > MaxSafeInteger) throw new WireRefusal("DENIED");
        var nonce = new byte[12];
        BinaryPrimitives.WriteInt64BigEndian(nonce.AsSpan(4), seq);
        return nonce;
    }

    private byte[] AssociatedData(byte[] nonce)
    {
        var data = new byte[transcript.Length + nonce.Length];
        transcript.CopyTo(data, 0);
        nonce.CopyTo(data, transcript.Length);
        return data;
    }

    internal byte[] Open(byte[] record)
    {
        try
        {
            if (rx is null || record.Length > FrameByteLimit) throw new WireRefusal("DENIED");
            var envelope = Frames.Parse(record);
            if (envelope.ValueKind != JsonValueKind.Object || envelope.EnumerateObject().Count() != 3 ||
                !envelope.TryGetProperty("seq", out var seqValue) ||
                !envelope.TryGetProperty("body", out var bodyValue) ||
                !envelope.TryGetProperty("tag", out var tagValue))
                throw new WireRefusal("DENIED");
            if (seqValue.ValueKind != JsonValueKind.Number || !seqValue.TryGetInt64(out var seq) ||
                seq <= received || seq != received + 1)
                throw new WireRefusal("DENIED");
            if (!WindowsWireMethods.CanonicalBase64(bodyValue, out var body) || body.Length == 0 ||
                !WindowsWireMethods.CanonicalBase64(tagValue, out var tag) || tag.Length != 16)
                throw new WireRefusal("DENIED");
            var bodyB64 = bodyValue.GetString()!;
            var tagB64 = tagValue.GetString()!;
            var canonical = $"{{\"seq\":{seq.ToString(CultureInfo.InvariantCulture)},\"body\":\"{bodyB64}\",\"tag\":\"{tagB64}\"}}";
            var canonicalBytes = Encoding.UTF8.GetBytes(canonical);
            if (!record.AsSpan().SequenceEqual(canonicalBytes)) throw new WireRefusal("DENIED");
            var nonce = Nonce(seq);
            var plain = new byte[body.Length];
            using var aes = new AesGcm(rx, 16);
            aes.Decrypt(nonce, body, tag, plain, AssociatedData(nonce));
            received = seq;
            return plain;
        }
        catch (Exception error) when (error is WireRefusal or InvalidDataException or CryptographicException or FormatException or ArgumentException)
        {
            Close();
            throw new WireRefusal("DENIED");
        }
    }

    internal byte[] Seal(byte[] data)
    {
        var key = tx ?? throw new WireRefusal("DENIED");
        if (data.Length == 0 || data.Length > FrameByteLimit) throw new WireRefusal("DENIED");
        var seq = sent + 1;
        var nonce = Nonce(seq);
        var cipher = new byte[data.Length];
        var tag = new byte[16];
        using (var aes = new AesGcm(key, 16))
            aes.Encrypt(nonce, data, cipher, tag, AssociatedData(nonce));
        var envelope = Encoding.UTF8.GetBytes(
            $"{{\"seq\":{seq.ToString(CultureInfo.InvariantCulture)},\"body\":\"{Convert.ToBase64String(cipher)}\",\"tag\":\"{Convert.ToBase64String(tag)}\"}}");
        if (envelope.Length > FrameByteLimit) throw new WireRefusal("UNAVAILABLE");
        sent = seq;
        var packet = new byte[4 + envelope.Length];
        BinaryPrimitives.WriteUInt32BigEndian(packet, (uint)envelope.Length);
        envelope.CopyTo(packet, 4);
        return packet;
    }
}

internal sealed class OperationLedger
{
    private readonly HashSet<Guid> seen = [];

    internal void Consume(string operation)
    {
        if (!Guid.TryParseExact(operation, "D", out var id) || seen.Count >= 65536 || !seen.Add(id))
            throw new WireRefusal("INVALID_REQUEST");
    }
}

internal sealed class ParsedRequest
{
    internal required string Method { get; init; }
    internal required string Connection { get; init; }
    internal required string RequestId { get; init; }
    internal required long Seq { get; init; }
    internal required string? LeaseId { get; init; }
    internal required JsonElement Payload { get; init; }
    internal required JsonElement Frame { get; init; }
}

internal static class WireRequest
{
    private static readonly string[] BaseHeader = ["v", "connection", "requestId", "seq", "timeoutMs", "method"];

    internal static ParsedRequest Parse(byte[] record, long expectedSeq)
    {
        JsonElement frame;
        try { frame = Frames.Parse(record); }
        catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
        if (frame.ValueKind != JsonValueKind.Object || frame.EnumerateObject().Count() != 3 ||
            !frame.TryGetProperty("kind", out var kind) || kind.ValueKind != JsonValueKind.String ||
            !kind.ValueEquals("request") ||
            !frame.TryGetProperty("header", out var header) || header.ValueKind != JsonValueKind.Object ||
            !frame.TryGetProperty("payload", out var payload) || payload.ValueKind != JsonValueKind.Object)
            throw new WireRefusal("DENIED");
        if (!header.TryGetProperty("method", out var methodValue) || methodValue.ValueKind != JsonValueKind.String)
            throw new WireRefusal("DENIED");
        var method = methodValue.GetString()!;
        if (!WindowsWireMethods.IsSealedMethod(method) || !WindowsWireMethods.IsReference(methodValue))
            throw new WireRefusal("DENIED");
        var required = new HashSet<string>(BaseHeader, StringComparer.Ordinal);
        if (method is not ("open" or "hello" or "ping")) required.Add("leaseId");
        var allowed = new HashSet<string>(required, StringComparer.Ordinal);
        if (method is "cancel" or "revoke") allowed.Add("actionId");
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in header.EnumerateObject())
            if (!names.Add(field.Name)) throw new WireRefusal("DENIED");
        if (!names.IsSupersetOf(required) || !allowed.IsSupersetOf(names))
            throw new WireRefusal("DENIED");
        if (!header.TryGetProperty("v", out var version) || version.ValueKind != JsonValueKind.Number ||
            version.GetDouble() != Methods.Version)
            throw new WireRefusal("DENIED");
        if (!header.TryGetProperty("connection", out var connection) || !WindowsWireMethods.IsReference(connection))
            throw new WireRefusal("DENIED");
        if (!header.TryGetProperty("requestId", out var requestId) || !WindowsWireMethods.IsReference(requestId))
            throw new WireRefusal("DENIED");
        if (!header.TryGetProperty("seq", out var seqValue) || seqValue.ValueKind != JsonValueKind.Number ||
            !seqValue.TryGetInt64(out var seq) || seq != expectedSeq)
            throw new WireRefusal("DENIED");
        if (!header.TryGetProperty("timeoutMs", out var timeout) || timeout.ValueKind != JsonValueKind.Number ||
            !timeout.TryGetInt64(out var timeoutMs) || timeoutMs is < 1 or > 30000)
            throw new WireRefusal("DENIED");
        string? leaseId = null;
        if (header.TryGetProperty("leaseId", out var leaseValue))
        {
            if (!WindowsWireMethods.IsReference(leaseValue)) throw new WireRefusal("DENIED");
            leaseId = leaseValue.GetString();
        }
        if (header.TryGetProperty("actionId", out var actionValue) && !WindowsWireMethods.IsReference(actionValue))
            throw new WireRefusal("DENIED");
        return new ParsedRequest
        {
            Method = method,
            Connection = connection.GetString()!,
            RequestId = requestId.GetString()!,
            Seq = seq,
            LeaseId = leaseId,
            Payload = payload,
            Frame = frame,
        };
    }
}

internal sealed class MethodCall
{
    internal required string Method { get; init; }
    internal required JsonElement Params { get; init; }
    internal required string Operation { get; init; }
    internal required string ToolUseId { get; init; }
    internal required long Grant { get; init; }
    internal required long Epoch { get; init; }
    internal required bool History { get; init; }
    internal required bool Sample { get; init; }
    internal required string Request { get; init; }
    internal required byte[] Permit { get; init; }

    private static void Deny(bool condition)
    {
        if (!condition) throw new WireRefusal("DENIED");
    }

    internal static MethodCall Parse(JsonElement payload, string connection, string lease, byte[] key)
    {
        Deny(payload.ValueKind == JsonValueKind.Object);
        var names = payload.EnumerateObject().Select(field => field.Name).ToHashSet(StringComparer.Ordinal);
        foreach (var required in new[] { "toolUseId", "request", "grantRevision", "cancelEpoch", "operationId", "permit" })
            Deny(names.Contains(required));
        Deny(names.All(name => name is "toolUseId" or "request" or "grantRevision" or "cancelEpoch" or "operationId" or "permit" or "destination"));
        var destination = "client";
        if (payload.TryGetProperty("destination", out var destinationValue))
        {
            Deny(destinationValue.ValueKind == JsonValueKind.String);
            destination = destinationValue.GetString()!;
            Deny(destination is "client" or "history" or "sample");
        }
        var toolUseId = payload.GetProperty("toolUseId");
        var requestValue = payload.GetProperty("request");
        var grantValue = payload.GetProperty("grantRevision");
        var epochValue = payload.GetProperty("cancelEpoch");
        var operationValue = payload.GetProperty("operationId");
        var permitValue = payload.GetProperty("permit");
        Deny(WindowsWireMethods.IsReference(toolUseId));
        Deny(WindowsWireMethods.IsReference(operationValue));
        Deny(requestValue.ValueKind == JsonValueKind.String);
        var request = requestValue.GetString()!;
        Deny(request.Length >= 1);
        long grant = 0;
        long epoch = 0;
        Deny(grantValue.ValueKind == JsonValueKind.Number && grantValue.TryGetInt64(out grant) && grant > 0);
        Deny(epochValue.ValueKind == JsonValueKind.Number && epochValue.TryGetInt64(out epoch) && epoch >= 0);
        Deny(WindowsWireMethods.CanonicalBase64(permitValue, out var permit));
        var operation = operationValue.GetString()!;
        Deny(WindowsWireMethods.ValidGuid(operation));
        var fields = new[]
        {
            "agh-method-v2", destination, connection, lease, operation, toolUseId.GetString()!,
            grant.ToString(CultureInfo.InvariantCulture), epoch.ToString(CultureInfo.InvariantCulture),
            WindowsWireMethods.Sha256Hex(request),
        };
        var expected = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(string.Join('\0', fields)));
        Deny(permit.Length == expected.Length && CryptographicOperations.FixedTimeEquals(permit, expected));
        JsonElement op;
        try { op = Frames.Parse(Encoding.UTF8.GetBytes(request)); }
        catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
        JsonElement methodValue = default;
        JsonElement parameters = default;
        Deny(op.ValueKind == JsonValueKind.Object && op.EnumerateObject().Count() == 2 &&
            op.TryGetProperty("method", out methodValue) && methodValue.ValueKind == JsonValueKind.String &&
            op.TryGetProperty("params", out parameters) && parameters.ValueKind == JsonValueKind.Object);
        var method = methodValue.GetString()!;
        Deny(Agnes.ComputerUse.Protocol.Methods.Accepts(op, nativeOnly: true,
            systemInput: WindowsWireMethods.SystemInput, directedScroll: true));
        var history = destination == "history";
        var sample = destination == "sample";
        Deny(!history || method == "screenshot");
        Deny(!sample || method is "getState" or "invoke" or "performAction" or "click");
        return new MethodCall
        {
            Method = method, Params = parameters, Operation = operation, ToolUseId = toolUseId.GetString()!,
            Grant = grant, Epoch = epoch, History = history, Sample = sample, Request = request, Permit = permit,
        };
    }
}
