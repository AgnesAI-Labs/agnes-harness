using System.Buffers.Binary;
using System.Globalization;
using System.Text.Json;

namespace Agnes.ComputerUse.Protocol;

// The caller selects the expected phase. Only the hello exchange is plaintext.
// Sealed records still require authentication, ordering and decryption by the transport.
internal enum PacketKind { HelloRequest, HelloResponse, Sealed }

internal static class Frames
{
    private static void Require(bool condition)
    {
        if (!condition) throw new InvalidDataException("INVALID_REQUEST");
    }

    internal static byte[]? Read(Stream source, PacketKind kind)
    {
        Span<byte> header = stackalloc byte[4];
        if (source.Read(header[..1]) == 0) return null;
        try
        {
            source.ReadExactly(header[1..]);
            var size = BinaryPrimitives.ReadUInt32BigEndian(header);
            Require(size is > 0 and <= Methods.MaxFrame);
            var body = new byte[size];
            source.ReadExactly(body);
            Check(body, kind);
            return body;
        }
        catch (EndOfStreamException)
        {
            throw new InvalidDataException("INVALID_REQUEST");
        }
    }

    internal static void Write(Stream destination, PacketKind kind, ReadOnlySpan<byte> body)
    {
        Require(body.Length is > 0 and <= Methods.MaxFrame);
        var packet = new byte[4 + body.Length];
        BinaryPrimitives.WriteUInt32BigEndian(packet, (uint)body.Length);
        body.CopyTo(packet.AsSpan(4));
        // Preserve the original transcript bytes. Never emit a partial invalid record.
        Check(packet.AsMemory(4), kind);
        destination.Write(packet);
    }

    private static void Check(ReadOnlyMemory<byte> body, PacketKind kind)
    {
        var frame = Parse(body);
        Require(kind switch
        {
            PacketKind.HelloRequest => Envelopes.HelloRequest(frame),
            PacketKind.HelloResponse => Envelopes.HelloResponse(frame),
            PacketKind.Sealed => Envelopes.Sealed(frame),
            _ => false
        });
    }

    internal static JsonElement Parse(ReadOnlyMemory<byte> bytes)
    {
        Require(bytes.Length is > 0 and <= Methods.MaxFrame);
        try
        {
            using var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 40 });
            Inspect(doc.RootElement);
            return doc.RootElement.Clone();
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or FormatException)
        {
            throw new InvalidDataException("INVALID_REQUEST");
        }
    }

    // Mirror cua-contract/parseJson before accessing properties by name. Reading
    // decoded strings also checks invalid UTF-8 and unpaired Unicode escapes.
    private static void Inspect(JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                var names = new HashSet<string>(StringComparer.Ordinal);
                foreach (var entry in value.EnumerateObject())
                {
                    var name = entry.Name;
                    Require(name is not ("__proto__" or "prototype" or "constructor") && names.Add(name));
                    Inspect(entry.Value);
                }
                break;
            case JsonValueKind.Array:
                foreach (var item in value.EnumerateArray()) Inspect(item);
                break;
            case JsonValueKind.String:
                _ = value.GetString();
                break;
            case JsonValueKind.Number:
                var number = value.GetDouble();
                Require(Math.Abs(number) <= 9007199254740991d);
                if (Math.Truncate(number) == number)
                    Require(value.GetRawText() == ((long)number).ToString(CultureInfo.InvariantCulture));
                break;
        }
    }
}
