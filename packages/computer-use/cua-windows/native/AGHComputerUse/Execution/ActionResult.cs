// Native action and hover replies use the field names consumed by the shared CUA client.
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Agnes.ComputerUse.Execution;

internal sealed record ActionResult(bool Dispatched, bool? ForegroundChanged);

/// <summary>The reply of <c>activate</c>: an action reply with the window that the helper brought to the foreground.</summary>
internal sealed record ActivateResult(bool Dispatched, bool? ForegroundChanged, string WindowId)
{
    internal ActivateResult(ActionResult action, nint window)
        : this(action.Dispatched, action.ForegroundChanged, window.ToString(System.Globalization.CultureInfo.InvariantCulture)) { }
}

internal sealed record HoverResult(bool Dispatched, HoverRoute HoverRoute, bool SystemPointerMoved);

[JsonConverter(typeof(HoverRouteConverter))]
internal enum HoverRoute
{
    WindowMessage,
    SystemPointer,
}

internal sealed class HoverRouteConverter : JsonConverter<HoverRoute>
{
    public override HoverRoute Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) =>
        reader.GetString() switch
        {
            "window-message" => HoverRoute.WindowMessage,
            "system-pointer" => HoverRoute.SystemPointer,
            _ => throw new JsonException("Unknown hover route"),
        };

    public override void Write(Utf8JsonWriter writer, HoverRoute value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value == HoverRoute.WindowMessage ? "window-message" : "system-pointer");
}
