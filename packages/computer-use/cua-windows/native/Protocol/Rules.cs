using System.Text.Json;
using System.Text.RegularExpressions;

namespace Agnes.ComputerUse.Protocol;

internal static class Rules
{
    internal delegate bool Rule(JsonElement value);

    // Inputs have passed strict UTF-8, nesting, key and number checks in Frames.
    internal static bool Json(JsonElement value) => value.ValueKind != JsonValueKind.Undefined;
    internal static bool JsonObject(JsonElement value) => value.ValueKind == JsonValueKind.Object;
    internal static bool Null(JsonElement value) => value.ValueKind == JsonValueKind.Null;
    internal static bool Bit(JsonElement value) => value.ValueKind is JsonValueKind.True or JsonValueKind.False;

    internal static Rule Literal(string expected) => v => v.ValueKind == JsonValueKind.String && v.ValueEquals(expected);
    internal static Rule Literal(bool expected) => v => Bit(v) && v.GetBoolean() == expected;
    internal static Rule Literal(int expected) => v => v.ValueKind == JsonValueKind.Number && v.GetDouble() == expected;
    internal static Rule AnyOf(params Rule[] choices) => v => choices.Any(rule => rule(v));

    internal static Rule Text(int minimum, string? pattern = null)
    {
        // Require the end of the string even when the last character is a newline.
        var test = pattern == null ? null : new Regex(pattern + @"\z", RegexOptions.NonBacktracking);
        return v => v.ValueKind == JsonValueKind.String && v.GetString() is string s &&
            s.Length >= minimum && (test == null || test.IsMatch(s));
    }

    internal static Rule Number(double? min, double? max, bool integral, bool exclusive) => v =>
    {
        if (v.ValueKind != JsonValueKind.Number) return false;
        var n = v.GetDouble();
        return (min == null || (exclusive ? n > min : n >= min)) && (max == null || n <= max) &&
            (!integral || Math.Truncate(n) == n);
    };

    internal static Rule Items(Rule item, int min, int max) => v =>
        v.ValueKind == JsonValueKind.Array && v.GetArrayLength() >= min && v.GetArrayLength() <= max &&
        v.EnumerateArray().All(x => item(x));

    internal static Rule Tuple(params Rule[] fields) => v =>
        v.ValueKind == JsonValueKind.Array && v.GetArrayLength() == fields.Length &&
        fields.Select((field, index) => field(v[index])).All(ok => ok);

    internal static Rule Shape(params (string Name, Rule Test, bool Required)[] fields) => v =>
    {
        if (!JsonObject(v)) return false;
        int known = 0;
        foreach (var (name, test, required) in fields)
        {
            if (!v.TryGetProperty(name, out var value))
            {
                if (required) return false;
                continue;
            }
            if (!test(value)) return false;
            known++;
        }
        return v.EnumerateObject().Count() == known;
    };
}
