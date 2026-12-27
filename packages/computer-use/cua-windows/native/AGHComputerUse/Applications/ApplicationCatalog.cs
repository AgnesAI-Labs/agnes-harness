using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;

namespace Agnes.ComputerUse;

// Identity is the installation proof supplied by discovery. None of these values is a public selector.
internal sealed record InstalledApplication(string Identity, string Name, string AppId, string? Executable)
{
    internal bool SameInstallation(InstalledApplication other) =>
        AppId == other.AppId && Identity == other.Identity && Executable == other.Executable;

    internal bool HasTarget => Executable != null || Identity.StartsWith("package:", StringComparison.Ordinal);

    // Apply the same local path rules to live samples and portable, captured values.
    internal static bool IsExecutable(string path)
    {
        if (path.Length < 8 || !char.IsAsciiLetter(path[0]) || path[1] != ':' || path[2] != '\\' ||
            !path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
            path.AsSpan(3).ContainsAny("/:\"<>|?*") || path.Any(char.IsControl)) return false;
        var parts = path[3..].Split('\\');
        return parts[^1].Length > 4 && parts.All(part => part.Length != 0 && part[^1] is not ('.' or ' '));
    }
}
internal sealed record AppWindow(DesktopWindow Window, InstalledApplication App, string? WindowAppId,
    string? ProcessAppId, ExecutableIdentity Image);
internal readonly record struct ProcessInstance(int Session, int Pid, long Created);
internal sealed record RunningApplication(InstalledApplication App, ProcessInstance Process,
    ExecutableIdentity Image, IReadOnlyList<WindowIdentity> Windows);

internal sealed class ApplicationCatalog
{
    private readonly Dictionary<string, InstalledApplication> apps = new(StringComparer.Ordinal);
    private readonly Dictionary<string, ExecutableIdentity?> running = new(StringComparer.Ordinal);
    internal int Session { get; }
    internal IdentityGeneration DesktopGeneration { get; }
    private readonly IReadOnlyList<RunningApplication> instances;
    internal IReadOnlyList<RunningApplication> Running
    {
        get { RequireCurrent(); return instances; }
    }

    internal ApplicationCatalog(int session, IdentityGeneration desktopGeneration, IEnumerable<InstalledApplication> installed,
        IEnumerable<AppWindow> windows, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        if (session <= 0 || desktopGeneration is not { Current: true }) throw new InvalidDataException("STALE_TARGET");
        Session = session;
        DesktopGeneration = desktopGeneration;
        foreach (var app in installed)
        {
            cancel.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(app.AppId) || string.IsNullOrWhiteSpace(app.Identity) ||
                string.IsNullOrWhiteSpace(app.Name) ||
                (app.Executable != null && !InstalledApplication.IsExecutable(app.Executable)))
                throw new InvalidDataException("INVALID_REQUEST");
            if (apps.TryAdd(app.AppId, app)) continue;
            var prior = apps[app.AppId];
            if (!prior.SameInstallation(app)) throw new InvalidDataException("AMBIGUOUS");
            if (app.Name != app.AppId && (prior.Name == prior.AppId || string.CompareOrdinal(app.Name, prior.Name) < 0))
                apps[app.AppId] = app;
        }

        var handles = new HashSet<nint>();
        var instances = new Dictionary<(InstalledApplication App, ProcessInstance Owner), List<WindowIdentity>>();
        var lifetimes = new Dictionary<int, (ProcessInstance Owner, InstalledApplication App, ExecutableIdentity Image)>();
        var verified = apps.Values.Where(app => app.HasTarget).ToDictionary(app => app.AppId, StringComparer.Ordinal);
        foreach (var row in windows)
        {
            cancel.ThrowIfCancellationRequested();
            if (row.Window.Owner.DesktopGeneration != desktopGeneration || !row.Window.Owner.Current)
                throw new InvalidDataException("STALE_TARGET");
            if (!row.Window.Selectable) continue;
            var owner = row.Window.Owner;
            var app = row.App;
            var aumid = row.WindowAppId ?? row.ProcessAppId;
            var identified = aumid != null ? aumid == app.AppId &&
                (row.ProcessAppId == null || row.ProcessAppId == app.AppId) :
                app.Executable != null && InstalledApplication.IsExecutable(app.Executable) &&
                string.Equals(app.Executable, app.AppId, StringComparison.OrdinalIgnoreCase);
            if (string.IsNullOrWhiteSpace(app.Identity) || string.IsNullOrWhiteSpace(app.Name) ||
                string.IsNullOrWhiteSpace(app.AppId) || !identified || !app.HasTarget ||
                !InstalledApplication.IsExecutable(row.Image.Path) || string.IsNullOrWhiteSpace(row.Image.FileId) ||
                (app.Executable != null && app.Executable != row.Image.Path))
                throw new InvalidDataException("AMBIGUOUS");
            // A display-only registration may reflect the process AUMID, never a window's claim alone.
            if (apps.TryGetValue(app.AppId, out var display) && !display.HasTarget && row.ProcessAppId != app.AppId)
                throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
            if (!verified.TryAdd(app.AppId, app))
            {
                var registered = verified[app.AppId];
                if (!registered.SameInstallation(app)) throw new InvalidDataException("AMBIGUOUS");
                app = registered;
            }
            var instance = new ProcessInstance(owner.Session, owner.Pid, owner.Created);
            var lifetime = (instance, app, row.Image);
            if (session != owner.Session || !handles.Add(owner.Handle) ||
                (!lifetimes.TryAdd(owner.Pid, lifetime) && lifetimes[owner.Pid] != lifetime))
                throw new InvalidDataException("STALE_TARGET");
            if (!instances.TryGetValue((app, instance), out var group))
                instances.Add((app, instance), group = new List<WindowIdentity>());
            group.Add(owner);
            if (!running.TryAdd(app.AppId, row.Image) && running[app.AppId] != row.Image)
                running[app.AppId] = null;
        }
        this.instances = instances.Select(pair => new RunningApplication(pair.Key.App, pair.Key.Owner,
            lifetimes[pair.Key.Owner.Pid].Image, pair.Value.AsReadOnly())).ToArray();
        cancel.ThrowIfCancellationRequested();
        RequireCurrent();
    }

    private void RequireCurrent()
    {
        if (!DesktopGeneration.Current || instances.Any(row => row.Windows.Any(window => !window.Current)))
            throw new InvalidDataException("STALE_TARGET");
    }

    // Match only preverified executable paths. Never resolve user text as a shell command.
    internal IReadOnlyList<(InstalledApplication App, bool Running)> Find(string? query, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        query ??= "";
        if (query.Length != 0 && string.IsNullOrWhiteSpace(query)) throw new InvalidDataException("INVALID_REQUEST");
        var path = query.IndexOfAny(new[] { '\\', '/', ':' }) >= 0;
        var result = new List<(InstalledApplication App, bool Running, bool Exact)>();
        foreach (var app in apps.Values)
        {
            cancel.ThrowIfCancellationRequested();
            var isRunning = running.TryGetValue(app.AppId, out var image);
            var executable = app.Executable ?? image?.Path;
            var file = executable?[(executable.LastIndexOf('\\') + 1)..];
            var fields = path ? new[] { app.Executable } : new[] { app.Name, app.AppId, file };
            var exact = fields.Any(s => string.Equals(s, query, StringComparison.OrdinalIgnoreCase));
            if (path && (!exact || !query.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))) continue;
            if (!exact && !fields.Any(s => s?.Contains(query, StringComparison.OrdinalIgnoreCase) == true)) continue;
            result.Add((app, isRunning, exact));
            if (query.Length > 0 && result.Count > 20) throw new InvalidDataException("AMBIGUOUS");
        }
        var matches = result.OrderByDescending(x => x.Exact).ThenByDescending(x => x.Running)
            .ThenBy(x => x.App.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(x => x.App.AppId, StringComparer.Ordinal).Select(x => (x.App, x.Running)).ToArray();
        cancel.ThrowIfCancellationRequested();
        RequireCurrent();
        return matches;
    }

    internal void RequireTarget(InstalledApplication target)
    {
        RequireCurrent();
        if (!target.HasTarget || !apps.TryGetValue(target.AppId, out var current) || current != target)
            throw new InvalidDataException("STALE_TARGET");
    }

    // Compare observations only. Even a new process does not prove that a Shell request succeeded.
    internal LaunchDelta CompareLaunch(InstalledApplication target,
        ApplicationCatalog after, long submittedUtcTicks)
    {
        RequireTarget(target);
        after.RequireTarget(target);
        if (Session != after.Session || DesktopGeneration != after.DesktopGeneration || submittedUtcTicks <= 0)
            throw new InvalidDataException("STALE_TARGET");
        var owners = Running.ToDictionary(row => row.Process.Pid);
        var windows = Running.SelectMany(row => row.Windows).ToDictionary(window => window.Handle);
        foreach (var row in after.Running)
        {
            if (owners.TryGetValue(row.Process.Pid, out var prior) && (prior.App == target || row.App == target) &&
                (row.App != prior.App || row.Process != prior.Process || row.Image != prior.Image))
                throw new InvalidDataException("STALE_TARGET");
            foreach (var window in row.Windows)
                if (windows.TryGetValue(window.Handle, out var previous) &&
                    (row.App == target || owners[previous.Pid].App == target) && !previous.StillOwns(window))
                    throw new InvalidDataException("STALE_TARGET");
        }
        var observed = after.Running.Where(row => row.App == target).ToArray();
        var fresh = observed.Where(row => row.Process.Created > submittedUtcTicks &&
            !owners.ContainsKey(row.Process.Pid)).ToArray();
        if (fresh.Length > 1) throw new InvalidDataException("AMBIGUOUS");
        return new LaunchDelta(observed.SelectMany(row => row.Windows).Any(window => !windows.ContainsKey(window.Handle)),
            fresh.SingleOrDefault()?.Process);
    }
}
