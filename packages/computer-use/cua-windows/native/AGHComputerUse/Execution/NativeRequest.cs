// Strict JSON helpers shared by the executor and the authenticated runtime.
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Agnes.ComputerUse.Execution;

/// <summary>A native refusal whose code remains visible through the shared CUA client.</summary>
public sealed class NativeFailure(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

/// <summary>Wire encoding preserves readable task text and always emits one JSON value per line.</summary>
public static class WireJson
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };
    public static readonly UTF8Encoding Utf8 = new(false, true);

    public static JsonElement Parse(string text)
    {
        using var document = JsonDocument.Parse(text);
        RejectDuplicates(document.RootElement);
        return document.RootElement.Clone();
    }

    private static void RejectDuplicates(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Object)
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (var property in value.EnumerateObject())
            {
                if (!names.Add(property.Name)) throw new NativeFailure("INVALID_REQUEST", "Repeated JSON property");
                RejectDuplicates(property.Value);
            }
        }
        else if (value.ValueKind == JsonValueKind.Array)
            foreach (var item in value.EnumerateArray()) RejectDuplicates(item);
    }
}

/// <summary>Validated operation parameters. Resource fields are supplied only by the Host. <c>Prepare</c> is true
/// for a request that asked the helper for its <c>prepare</c> frame.</summary>
public sealed record NativeRequest(string Id, string Method, JsonElement Params, bool Prepare = false, string? ToolUseId = null);
