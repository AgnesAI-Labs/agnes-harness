using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.Versioning;
using System.Threading;

namespace Agnes.ComputerUse;

internal sealed record ApplicationSnapshot(ApplicationCatalog Catalog, WindowIdentity? Foreground);
internal sealed record WindowApplication(WindowIdentity Owner, string? WindowAppId, ProcessIdentity Process);

internal sealed class ApplicationDiscovery(CancellationToken lifetime, Action<ManualResetEventSlim, CancellationToken> listen,
    Func<IdentityGeneration> requireDesktop, Func<bool, IdentityGeneration, CancellationToken, ApplicationSnapshot> collect)
    : IDisposable
{
    private readonly DesktopMonitor monitor = new(lifetime, listen);

    [SupportedOSPlatform("windows")]
    internal ApplicationDiscovery(CancellationToken lifetime)
        : this(lifetime, DesktopIdentity.MonitorChanges, RequireNativeDesktop, CaptureNative) { }

    public void Dispose() => monitor.Dispose();

    internal CancellationTokenSource Begin(CancellationToken cancel) => monitor.Begin(cancel);

    internal IdentityGeneration RequireDesktop()
    {
        monitor.Check();
        return requireDesktop();
    }

    internal ApplicationSnapshot Capture(bool includeInstalled, CancellationToken cancel)
    {
        using var operation = Begin(cancel);
        var generation = RequireDesktop();
        var result = collect(includeInstalled, generation, operation.Token);
        monitor.Check();
        operation.Token.ThrowIfCancellationRequested();
        if (!generation.Current || result.Catalog.DesktopGeneration != generation)
            throw new InvalidDataException("STALE_TARGET");
        return result;
    }

    // Registration alone permits display. Binding also needs a file or a package identity.
    internal static InstalledApplication Registration(string id, string? name, string? package, ExecutableIdentity? image)
    {
        if (string.IsNullOrWhiteSpace(id) || id.Any(char.IsControl) ||
            (package != null && (string.IsNullOrWhiteSpace(package) || image != null)) ||
            (image != null && (!InstalledApplication.IsExecutable(image.Path) || string.IsNullOrWhiteSpace(image.FileId))))
            throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
        var identity = package != null ? "package:" + package :
            image != null ? "file:" + image.FileId : "registration:" + id;
        return new InstalledApplication(identity, string.IsNullOrWhiteSpace(name) ? id : name, id, image?.Path);
    }

    internal static InstalledApplication Identify(ProcessIdentity process, string? windowAppId)
    {
        if (windowAppId != null && process.AppId != null && windowAppId != process.AppId)
            throw new InvalidDataException("AMBIGUOUS");
        var image = process.Image;
        var id = windowAppId ?? process.AppId ?? image.Path;
        var name = image.Path[(image.Path.LastIndexOf('\\') + 1)..];
        // A self-reported window property cannot establish membership in a package.
        var package = process.AppId != null ? process.PackageFullName : null;
        return Registration(id, name, package, package == null ? image : null);
    }

    [SupportedOSPlatform("windows")]
    private static IdentityGeneration RequireNativeDesktop()
    {
        if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
            throw new InvalidOperationException("STA_REQUIRED");
        return DesktopIdentity.RequireDesktop();
    }

    [SupportedOSPlatform("windows")]
    private static ApplicationSnapshot CaptureNative(bool includeInstalled, IdentityGeneration generation, CancellationToken cancel)
    {
        using var self = Process.GetCurrentProcess();
        var installed = includeInstalled ? AppsFolder.Read(cancel) : Array.Empty<InstalledApplication>();
        var foreground = DesktopIdentity.GetForegroundWindow();
        var before = DesktopIdentity.Discover(cancel);
        if (before.DesktopGeneration != generation) throw new InvalidDataException("STALE_TARGET");
        if (!before.Complete) throw new InvalidDataException("APP_DISCOVERY_FAILED");
        var samples = new List<WindowApplication>();
        foreach (var window in before.Windows)
        {
            cancel.ThrowIfCancellationRequested();
            if (!window.Owner.Current) throw new InvalidDataException("STALE_TARGET");
            if (!window.Selectable) continue;
            var owner = window.Owner;
            var id = AppsFolder.WindowAppId(owner.Handle);
            var process = ProcessIdentity.Read(owner, cancel);
            if (AppsFolder.WindowAppId(owner.Handle) != id) throw new InvalidDataException("STALE_TARGET");
            samples.Add(new WindowApplication(owner, id, process));
        }
        var after = DesktopIdentity.Discover(cancel);
        var stableForeground = foreground == DesktopIdentity.GetForegroundWindow() ? foreground : 0;
        return Reconcile(self.SessionId, installed, before, samples, after, stableForeground, cancel);
    }

    internal static ApplicationSnapshot Reconcile(int session, IEnumerable<InstalledApplication> installed,
        WindowInventory before, IEnumerable<WindowApplication> samples, WindowInventory after,
        nint foreground, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        if (!before.Complete || !after.Complete) throw new InvalidDataException("APP_DISCOVERY_FAILED");
        if (before.DesktopGeneration != after.DesktopGeneration)
            throw new InvalidDataException("STALE_TARGET");
        var pending = new Dictionary<WindowIdentity, DesktopWindow>();
        foreach (var window in before.Windows)
            if (window.Selectable && !pending.TryAdd(window.Owner, window))
                throw new InvalidDataException("STALE_TARGET");
        var remaining = pending.Keys.ToHashSet();
        foreach (var window in after.Windows)
            if (window.Selectable && (!remaining.Remove(window.Owner) ||
                pending[window.Owner].ClassName != window.ClassName))
                throw new InvalidDataException("STALE_TARGET");
        if (remaining.Count != 0) throw new InvalidDataException("STALE_TARGET");

        var rows = new List<AppWindow>();
        WindowIdentity? focused = null;
        var processes = new Dictionary<int, ProcessIdentity>();
        foreach (var sample in samples)
        {
            cancel.ThrowIfCancellationRequested();
            var process = sample.Process;
            var owner = sample.Owner;
            if (!pending.Remove(owner, out var window) || !process.Owns(owner) ||
                (!processes.TryAdd(owner.Pid, process) && processes[owner.Pid] != process))
                throw new InvalidDataException("STALE_TARGET");
            var app = Identify(process, sample.WindowAppId);
            rows.Add(new AppWindow(window, app, sample.WindowAppId, process.AppId, process.Image));
            if (foreground == owner.Handle) focused = owner;
        }
        if (pending.Count != 0) throw new InvalidDataException("APP_DISCOVERY_FAILED");
        var catalog = new ApplicationCatalog(session, before.DesktopGeneration, installed, rows, cancel);
        if (!before.Complete || !after.Complete) throw new InvalidDataException("STALE_TARGET");
        return new ApplicationSnapshot(catalog, focused);
    }
}
