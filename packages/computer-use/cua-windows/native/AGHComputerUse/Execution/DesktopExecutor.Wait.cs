// Wait samples a private baseline and reports only booleans and a bounded tree diff.
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;

namespace Agnes.ComputerUse.Execution;

internal sealed partial class DesktopExecutor
{
    private sealed record WaitOutcome(bool Matched, bool TimedOut, bool Changed);

    internal async Task<object> ExecuteWaitAsync(NativeRequest request, ClientState state, RequestContext context)
    {
        var parameters = request.Params;
        var cancellation = context.Cancellation;
        var app = state.App(String(parameters, "appHandle"));
        var condition = OptionalString(parameters, "condition") ?? "tree";
        var after = String(parameters, "after");
        var timeoutMs = parameters.GetProperty("timeoutMs").GetInt32();
        DesktopSession.RequireInteractive();
        switch (condition)
        {
            case "tree":
            case "stable":
            {
                var source = condition == "stable" ? OptionalString(parameters, "source") : "tree";
                var quietMs = condition == "stable" ? parameters.GetProperty("quietMs").GetInt32() : (int?)null;
                if (condition == "stable" && source == "pixels")
                    return await WaitPixelsAsync(app, state, parameters, after, timeoutMs, quietMs, context);
                var window = Selected(app, parameters, context);
                var baseline = Accessibility.FindTreeBaseline(app, window.Id, after)
                    ?? throw new NativeFailure("STALE_TARGET", "The tree baseline is stale; read fresh state before waiting");
                if (condition == "stable" && !baseline.Complete)
                    throw new NativeFailure("STALE_TARGET", "A stable tree wait requires a complete observation");
                async Task<WaitTreeSample> Sample(CancellationToken token) =>
                    await context.Mta.Invoke(() => Accessibility.SampleTree(app, window, baseline, context), token);
                if (condition == "stable")
                {
                    var outcome = await RunAsync(new TreeValue(new WaitTreeSample(baseline.Rows, baseline.Complete)),
                        timeoutMs, quietMs, pixel: false,
                        async token => new TreeValue(await Sample(token)),
                        TreeValue.Equal, cancellation);
                    return new { matched = outcome.Matched, timedOut = outcome.TimedOut, changed = outcome.Changed };
                }
                var clock = Stopwatch.StartNew();
                var timeout = TimeSpan.FromMilliseconds(timeoutMs);
                while (true)
                {
                    cancellation.ThrowIfCancellationRequested();
                    if (clock.Elapsed >= timeout) break;
                    var sample = await Sample(cancellation);
                    cancellation.ThrowIfCancellationRequested();
                    if (clock.Elapsed >= timeout) break;
                    if (!TreeEqual(baseline, sample))
                    {
                        var delta = TreeDelta(baseline, sample);
                        return new { matched = true, timedOut = false, changed = true, delta };
                    }
                    var remaining = timeout - clock.Elapsed;
                    if (remaining <= TimeSpan.Zero) break;
                    var delay = (int)Math.Min(remaining.TotalMilliseconds, 40);
                    if (delay > 0) await Task.Delay(delay, cancellation);
                }
                var timeoutDelta = TreeDelta(baseline, new WaitTreeSample(baseline.Rows, baseline.Complete));
                return new { matched = false, timedOut = true, changed = false, delta = timeoutDelta };
            }
            case "pixels":
                return await WaitPixelsAsync(app, state, parameters, after, timeoutMs, null, context);
            case "state":
            {
                var window = Selected(app, parameters, context);
                var baseline = StateBaseline(app, state, window, after);
                var outcome = await RunAsync(baseline, timeoutMs, null, pixel: false,
                    token => Task.FromResult(SampleWindowState(app, window, context)),
                    (left, right) => left == right, cancellation);
                return new { matched = outcome.Matched, timedOut = outcome.TimedOut, changed = outcome.Changed };
            }
            case "focus":
            {
                var window = Selected(app, parameters, context);
                var baseline = FocusBaseline(app, state, window, after);
                var outcome = await RunAsync(baseline, timeoutMs, null, pixel: false,
                    token => Task.FromResult(SampleWindowFocus(app, window, context)),
                    (left, right) => left == right, cancellation);
                return new { matched = outcome.Matched, timedOut = outcome.TimedOut, changed = outcome.Changed };
            }
            case "windows":
            {
                var baseline = state.WindowsBaseline;
                if (baseline is null || baseline.Token != after || baseline.AppHandle != app.Handle)
                    throw new NativeFailure("STALE_TARGET", "The window baseline is stale; list windows before waiting");
                var baselineMembers = Membership(baseline.Members);
                var outcome = await RunAsync(baselineMembers, timeoutMs, null, pixel: false,
                    token => Task.FromResult(Membership(
                        Windows.Refresh(app, context).Select(window => WaitSamples.WindowToken(window.Id)).ToHashSet(StringComparer.Ordinal))),
                    (left, right) => left == right, cancellation);
                return new { matched = outcome.Matched, timedOut = outcome.TimedOut, changed = outcome.Changed };
            }
            default:
                throw new NativeFailure("INVALID_ARGUMENT", "Unknown wait condition");
        }
    }

    private static string Membership(HashSet<string> members) =>
        string.Join('\n', members.OrderBy(item => item, StringComparer.Ordinal));

    private static StateSample StateBaseline(AppState app, ClientState state, WindowState window, string after)
    {
        var snapshot = Accessibility.FindTreeBaseline(app, window.Id, after);
        if (snapshot?.State is { } sample) return sample;
        if (state.WindowsBaseline is { } baseline && baseline.Token == after && baseline.AppHandle == app.Handle
            && baseline.Rows.TryGetValue(WaitSamples.WindowToken(window.Id), out var row)) return row.State;
        throw new NativeFailure("STALE_TARGET", "The state baseline is stale; observe the window before waiting");
    }

    private static FocusSample FocusBaseline(AppState app, ClientState state, WindowState window, string after)
    {
        var snapshot = Accessibility.FindTreeBaseline(app, window.Id, after);
        if (snapshot?.Focus is { } sample) return sample;
        if (state.WindowsBaseline is { } baseline && baseline.Token == after && baseline.AppHandle == app.Handle
            && baseline.Rows.TryGetValue(WaitSamples.WindowToken(window.Id), out var row)) return row.Focus;
        throw new NativeFailure("STALE_TARGET", "The focus baseline is stale; observe the window before waiting");
    }

    private static WindowState LocateForWait(AppState app, WindowState window, RequestContext context)
    {
        Windows.Refresh(app, context);
        if (!app.Windows.TryGetValue(window.Id, out var current))
            throw new NativeFailure("STALE_TARGET", "The selected window disappeared during the wait");
        return current;
    }

    private static StateSample SampleWindowState(AppState app, WindowState window, RequestContext context)
    {
        var current = LocateForWait(app, window, context);
        return WaitSamples.State(current);
    }

    private static FocusSample SampleWindowFocus(AppState app, WindowState window, RequestContext context)
    {
        var current = LocateForWait(app, window, context);
        return WaitSamples.Focus(current);
    }

    private async Task<object> WaitPixelsAsync(AppState app, ClientState state, JsonElement parameters, string after,
        int timeoutMs, int? quietMs, RequestContext context)
    {
        var window = Selected(app, parameters, context);
        var baseline = state.Pixels;
        if (baseline is null || baseline.Token != after || baseline.AppHandle != app.Handle || baseline.WindowHandle != window.Id)
            throw new NativeFailure("STALE_TARGET", "The pixel baseline is stale; capture the window before waiting");
        var cancellation = context.Cancellation;
        async Task<string> Sample(CancellationToken token)
        {
            var captured = await capture.CapturePng(app, window, context, observe: false);
            if (captured.Geometry.Bounds != baseline.Bounds
                || captured.PixelWidth != baseline.PixelWidth || captured.PixelHeight != baseline.PixelHeight)
                throw new NativeFailure("STALE_TARGET", "The window geometry changed during the wait; capture the window again");
            return captured.Digest;
        }
        var outcome = await RunAsync(baseline.Digest, timeoutMs, quietMs, pixel: true,
            Sample, (left, right) => left == right, cancellation);
        return new { matched = outcome.Matched, timedOut = outcome.TimedOut, changed = outcome.Changed };
    }

    private sealed class TreeValue(WaitTreeSample sample)
    {
        internal WaitTreeSample Sample { get; } = sample;
        internal static bool Equal(TreeValue left, TreeValue right)
        {
            if (left.Sample.Complete != right.Sample.Complete) return false;
            if (left.Sample.Rows.Count != right.Sample.Rows.Count) return false;
            for (var index = 0; index < left.Sample.Rows.Count; index++)
            {
                if (left.Sample.Rows[index].ElementId != right.Sample.Rows[index].ElementId) return false;
                if (left.Sample.Rows[index].Row != right.Sample.Rows[index].Row) return false;
            }
            return true;
        }
    }

    private static bool TreeEqual(Snapshot baseline, WaitTreeSample sample)
    {
        if (baseline.Complete != sample.Complete) return false;
        if (baseline.Rows.Count != sample.Rows.Count) return false;
        for (var index = 0; index < baseline.Rows.Count; index++)
        {
            if (baseline.Rows[index].ElementId != sample.Rows[index].ElementId) return false;
            if (baseline.Rows[index].Row != sample.Rows[index].Row) return false;
        }
        return true;
    }

    private static object TreeDelta(Snapshot baseline, WaitTreeSample current)
    {
        var oldRows = baseline.Rows;
        var newRows = current.Rows;
        var oldMap = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var row in oldRows) oldMap[row.ElementId] = row.Row;
        var newMap = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var row in newRows) newMap[row.ElementId] = row.Row;
        var updated = new List<string>();
        var updatedCount = 0;
        var added = 0;
        var removed = 0;
        foreach (var (id, row) in newRows)
        {
            if (oldMap.TryGetValue(id, out var previous))
            {
                if (previous == row)
                {
                    continue;
                }
                updatedCount++;
                if (updated.Count < 200) updated.Add(id);
            }
            else added++;
        }
        foreach (var (id, _) in oldRows) if (!newMap.ContainsKey(id)) removed++;
        var complete = baseline.Complete && current.Complete;
        var reordered = false;
        if (complete)
        {
            var commonOld = oldRows.Where(row => newMap.ContainsKey(row.ElementId)).Select(row => row.ElementId).ToArray();
            var commonNew = newRows.Where(row => oldMap.ContainsKey(row.ElementId)).Select(row => row.ElementId).ToArray();
            reordered = !commonOld.SequenceEqual(commonNew, StringComparer.Ordinal);
        }
        var partial = !complete || added > 200 || removed > 200 || updatedCount > 200;
        if (partial)
            return new { added = 0, removed = 0, updated = updated.ToArray(), reordered = false, partial = true };
        return new { added, removed, updated = updated.ToArray(), reordered, partial = false };
    }

    private static async Task<WaitOutcome> RunAsync<T>(T baseline, int timeoutMs, int? quietMs, bool pixel,
        Func<CancellationToken, Task<T>> sample, Func<T, T, bool> equal, CancellationToken cancellation) where T : class
    {
        var clock = Stopwatch.StartNew();
        var timeout = TimeSpan.FromMilliseconds(timeoutMs);
        var remainingFrames = 2;
        T? last = null;
        var lastSince = TimeSpan.Zero;
        while (true)
        {
            cancellation.ThrowIfCancellationRequested();
            if (clock.Elapsed >= timeout) return new(false, true, false);
            if (pixel && remainingFrames == 0)
            {
                await Task.Delay(20, cancellation);
                continue;
            }
            if (pixel) remainingFrames--;
            var value = await sample(cancellation);
            cancellation.ThrowIfCancellationRequested();
            if (clock.Elapsed >= timeout) return new(false, true, false);
            var instant = clock.Elapsed;
            var changed = !equal(value, baseline);
            bool matched;
            if (quietMs is { } quiet)
            {
                if (last is not null && equal(value, last))
                {
                    matched = instant >= lastSince + TimeSpan.FromMilliseconds(quiet);
                }
                else
                {
                    last = value;
                    lastSince = instant;
                    matched = false;
                }
            }
            else matched = changed;
            if (matched) return new(true, false, changed);
            var interval = pixel ? (quietMs ?? Math.Max(1, timeoutMs / 2)) : Math.Min(quietMs ?? 40, 40);
            var remaining = timeout - instant;
            if (remaining <= TimeSpan.Zero) return new(false, true, false);
            var delay = (int)Math.Min(remaining.TotalMilliseconds, interval);
            while (delay > 0)
            {
                cancellation.ThrowIfCancellationRequested();
                var chunk = Math.Min(delay, 40);
                await Task.Delay(chunk, cancellation);
                delay -= chunk;
                if (clock.Elapsed >= timeout) return new(false, true, false);
            }
        }
    }
}
