using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Agnes.ComputerUse;

internal readonly record struct LaunchDelta(bool NewWindow, ProcessInstance? Appeared)
{
    internal bool NewProcess => Appeared.HasValue;
}

internal sealed record LaunchSubmission(InstalledApplication Target, long UtcTicks, ProcessIdentity? Reported);
internal readonly record struct LaunchSample(TimeSpan Elapsed, ApplicationSnapshot Snapshot);

// This observer has no dispatch callback and issues no application handles. A Shell process,
// a window and a foreground change can all occur independently, including on a timeout.
internal sealed record LaunchObservation(ProcessInstance? Appeared, bool NewWindow, bool? ForegroundChanged,
    bool TimedOut)
{
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(3);

    internal static LaunchObservation Watch(ApplicationDiscovery discovery, ApplicationSnapshot before, InstalledApplication target,
        long submittedUtcTicks, long submittedTimestamp, SafeProcessHandle? reported, CancellationToken cancel)
    {
        using var operation = discovery.Begin(cancel);
        cancel = operation.Token;
        cancel.ThrowIfCancellationRequested();
        before.Catalog.RequireTarget(target);
        if (before.Catalog.DesktopGeneration != discovery.RequireDesktop())
            throw new InvalidDataException("STALE_TARGET");
        var elapsed = Stopwatch.GetElapsedTime(submittedTimestamp);
        if (elapsed < TimeSpan.Zero || submittedUtcTicks <= 0) throw new InvalidDataException("STALE_TARGET");
        if (elapsed >= Limit) return new LaunchObservation(null, false, null, true);
        var process = reported == null ? null : ProcessIdentity.Read(reported, cancel);
        cancel.ThrowIfCancellationRequested();
        before.Catalog.RequireTarget(target);
        if (Stopwatch.GetElapsedTime(submittedTimestamp) >= Limit) return new LaunchObservation(null, false, null, true);
        var submission = new LaunchSubmission(target, submittedUtcTicks, process);
        return Observe(before, submission, ReadSamples(discovery, submittedTimestamp, cancel), cancel);
    }

    private static IEnumerable<LaunchSample> ReadSamples(ApplicationDiscovery discovery, long submittedTimestamp, CancellationToken cancel)
    {
        var start = Stopwatch.GetElapsedTime(submittedTimestamp);
        if (start >= Limit) yield break;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        deadline.CancelAfter(Limit - start);
        while (Stopwatch.GetElapsedTime(submittedTimestamp) < Limit)
        {
            ApplicationSnapshot current;
            try { current = discovery.Capture(includeInstalled: true, deadline.Token); }
            catch (OperationCanceledException) when (deadline.IsCancellationRequested) { yield break; }
            yield return new LaunchSample(Stopwatch.GetElapsedTime(submittedTimestamp), current);
            // Stay on the STA. A new window on an existing process is not a second instance.
            var remaining = Limit - Stopwatch.GetElapsedTime(submittedTimestamp);
            if (remaining <= TimeSpan.Zero ||
                deadline.Token.WaitHandle.WaitOne(TimeSpan.FromMilliseconds(Math.Min(50, remaining.TotalMilliseconds))))
                yield break;
        }
    }

    internal static LaunchObservation Observe(ApplicationSnapshot before, LaunchSubmission submission,
        IEnumerable<LaunchSample> samples, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        var (target, utcTicks, reported) = submission;
        before.Catalog.RequireTarget(target);
        if (utcTicks <= 0) throw new InvalidDataException("STALE_TARGET");
        ProcessInstance? appeared = null;
        if (reported != null)
        {
            var process = reported.Instance;
            if (process.Session != before.Catalog.Session || process.Pid <= 0 || process.Created <= 0 ||
                process.Created - utcTicks >= Limit.Ticks ||
                !target.SameInstallation(ApplicationDiscovery.Identify(reported, null)))
                throw new InvalidDataException("STALE_TARGET");
            CheckOwner(before.Catalog, target, reported);
            if (process.Created > utcTicks && !before.Catalog.Running.Any(row => row.Process == process))
                appeared = process;
        }

        bool newWindow = false;
        bool? changed = false;
        bool sampled = false;
        var seen = before.Catalog.Running.Where(row => row.App == target)
            .SelectMany(row => row.Windows).ToDictionary(window => window.Handle);
        var missing = new HashSet<nint>();
        var previous = TimeSpan.Zero;
        foreach (var (elapsed, current) in samples)
        {
            cancel.ThrowIfCancellationRequested();
            if (elapsed < previous) throw new InvalidDataException("STALE_TARGET");
            if (elapsed >= Limit) break;
            previous = elapsed;
            var delta = before.Catalog.CompareLaunch(target, current.Catalog, utcTicks);
            // Never reconnect a target through a gap, even if every sampled owner field is identical.
            var present = new HashSet<nint>();
            var targetWindows = current.Catalog.Running.Where(row => row.App == target).SelectMany(row => row.Windows);
            foreach (var window in targetWindows)
            {
                if (missing.Contains(window.Handle) ||
                    (seen.TryGetValue(window.Handle, out var prior) && !prior.StillOwns(window)))
                    throw new InvalidDataException("STALE_TARGET");
                seen[window.Handle] = window;
                present.Add(window.Handle);
            }
            foreach (var handle in seen.Keys)
                if (!present.Contains(handle)) missing.Add(handle);
            if (reported != null) CheckOwner(current.Catalog, target, reported);
            sampled = true;
            changed |= before.Foreground.HasValue && current.Foreground.HasValue
                ? before.Foreground != current.Foreground : null;
            newWindow |= delta.NewWindow;
            if (delta.Appeared is { } observed)
            {
                if (observed.Created - utcTicks >= Limit.Ticks || (reported != null && reported.Instance != observed))
                    throw new InvalidDataException("STALE_TARGET");
                appeared = observed;
                return Finish(false);
            }
        }
        return Finish(true);

        LaunchObservation Finish(bool timedOut)
        {
            // A notification can arrive during the last wait without another sample.
            cancel.ThrowIfCancellationRequested();
            if (!before.Catalog.DesktopGeneration.Current || seen.Values.Any(window => !window.Current))
                throw new InvalidDataException("STALE_TARGET");
            return new LaunchObservation(appeared, newWindow, sampled ? changed : null, timedOut);
        }
    }

    private static void CheckOwner(ApplicationCatalog catalog, InstalledApplication target, ProcessIdentity reported)
    {
        if (catalog.Running.Any(row => row.Process.Pid == reported.Instance.Pid &&
            (row.App != target || row.Process != reported.Instance || row.Image != reported.Image)))
            throw new InvalidDataException("STALE_TARGET");
    }
}
