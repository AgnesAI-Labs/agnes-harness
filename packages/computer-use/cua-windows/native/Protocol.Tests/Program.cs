using System.Buffers.Binary;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Agnes.ComputerUse;
using Agnes.ComputerUse.Protocol;

static Stream Resource(string name) => typeof(Program).Assembly.GetManifestResourceStream(name)!;
static JsonElement Parse(string source) => Frames.Parse(Encoding.UTF8.GetBytes(source));
static void Check(bool ok, string name)
{
    if (!ok) throw new Exception($"Failed: {name}");
}
static void Reject(Action run, string name)
{
    try { run(); }
    catch (InvalidDataException) { return; }
    throw new Exception($"Expected rejection: {name}");
}

// These cases compare captured values. Never open a desktop in the protocol runner.
Agnes.ComputerUse.SelfTests.Run();
Console.WriteLine("Passed window ownership and visibility vectors.");
CheckApplications();
Console.WriteLine("Passed application, HWND reuse, desktop switch, simulated event lifecycle and launch vectors.");

static void CheckApplications()
{
    var desktop = new IdentityGeneration();
    var owner = new WindowIdentity(11, 7, 300, 1, 24, "Default", desktop, new());
    var window = new DesktopWindow(owner, "Same", "Document", 0, 0, 0, 50, 30, true, false, false);
    var app = new InstalledApplication("verified-A", "Editor", "Suite.Editor", @"C:\A\tool.exe");
    var other = new InstalledApplication("verified-B", "Editor", "suite.editor", @"C:\B\tool.exe");
    var inactive = new InstalledApplication("verified-C", "Editor Preview", "Preview", null);
    var file = new ExecutableIdentity(@"C:\A\tool.exe", "file-1");
    var windows = new[] {
        new AppWindow(window, app, app.AppId, null, file),
        new AppWindow(window with { Owner = owner with { Handle = 12 } }, app, null, app.AppId, file),
        new AppWindow(window with { Owner = owner with { Handle = 13, Pid = 8, Created = 400 } }, app, app.AppId,
            null, file),
        new AppWindow(window with { Owner = owner with { Handle = 14 }, Visible = false }, other, other.AppId,
            null, new ExecutableIdentity(@"C:\B\tool.exe", "file-2")),
    };
    var apps = new ApplicationCatalog(1, desktop, new[] { inactive, other, app, app }, windows, CancellationToken.None);
    Check(apps.Running.Count == 2 && apps.Running.Sum(instance => instance.Windows.Count) == 3,
        "same title, multiple owners");
    Check(apps.Find(null, default).Count == 3 && apps.Find("", default).Count == 3, "case-sensitive AUMIDs");
    Check(apps.Find("editor", default).Select(a => a.App).SequenceEqual(new[] { app, other, inactive }),
        "exact names before partial, then running");
    Check(apps.Find("TOOL.exe", default).Count == 2 &&
        apps.Find(@"c:\b\tool.exe", default).Single().App == other, "trusted executable");
    Check(apps.Find(@"C:\A\tool.exe --args", default).Count == 0, "no parsing launch arguments");
    Reject(() => apps.Find("   ", default), "whitespace");
    Reject(() => new ApplicationCatalog(1, desktop, new[] { app, other with { AppId = app.AppId } },
        Array.Empty<AppWindow>(), default), "conflicting installs");
    Reject(() => new ApplicationCatalog(1, desktop, new[] { app }, new[] { windows[0] with { WindowAppId = other.AppId } },
        default), "window AUMID mismatch");
    Reject(() => new ApplicationCatalog(1, desktop, new[] { app }, new[] { windows[0] with { WindowAppId = null } },
        default), "executable and shell identity mismatch");
    var replacement = windows[2] with { Window = window with { Owner = owner with { Session = 2, Handle = 14, Pid = 8 } } };
    Reject(() => new ApplicationCatalog(1, desktop, new[] { app }, new[] { windows[0], replacement }, default),
        "different interactive sessions");
    var fallback = app with { AppId = @"C:\A\tool.exe" };
    var first = windows[0] with { App = fallback, WindowAppId = null };
    Check(new ApplicationCatalog(1, desktop, new[] { fallback }, new[] { first }, default).Running.Count == 1,
        "canonical executable identity");
    Check(new ApplicationCatalog(1, desktop, new[] { app }, new[] { windows[0] with { ProcessAppId = app.AppId } }, default)
        .Running.Single().App == app, "window AUMID agrees with process AUMID");
    Reject(() => new ApplicationCatalog(1, desktop, new[] { app }, new[] { windows[0] with { ProcessAppId = other.AppId } },
        default), "conflicting window and process AUMIDs");
    Reject(() => new ApplicationCatalog(1, desktop, new[] { app, other }, new[] { windows[0],
        windows[1] with { App = other, ProcessAppId = other.AppId, Image = windows[3].Image } }, default),
        "one lifetime, two installations");
    foreach (var path in new[] { "tool.exe", @"..\tool.exe", @"\\.\C:\tool.exe", @"C:\tool.exe:other.exe" })
    {
        var invalid = fallback with { Executable = path, AppId = path };
        Reject(() => new ApplicationCatalog(1, desktop, new[] { invalid }, new[] { first with { App = invalid } },
            default), "invalid executable identity");
    }
    var many = new ApplicationCatalog(1, desktop, Enumerable.Range(1, 21).Select(i =>
        new InstalledApplication($"id{i}", $"App {i}", $"app.{i}", null)), Array.Empty<AppWindow>(), default);
    Check(many.Find("", default).Count == 21, "no ordinary search cutoff on empty query");
    Reject(() => many.Find("App", default), "ambiguous matches");
    var before = new ApplicationCatalog(1, desktop, new[] { app }, windows.Take(1), default);
    var reused = new ApplicationCatalog(1, desktop, new[] { app }, windows.Take(2), default);
    var reuse = before.CompareLaunch(app, reused, 350);
    Check(reuse.NewWindow && !reuse.NewProcess, "single instance reuse");
    Check(before.CompareLaunch(app, apps, 350).NewProcess, "second instance");
    Check(!before.CompareLaunch(app, apps, 500).NewProcess, "newly visible old process");
    var foreign = new ApplicationCatalog(2, desktop, new[] { app }, new[] { replacement }, default);
    Reject(() => before.CompareLaunch(app, foreign, 250), "different session between observations");
    var alias = app with { Name = "Editor alias" };
    foreach (var entries in new[] { new[] { alias, app }, new[] { app, alias } })
        Check(new ApplicationCatalog(1, desktop, entries, windows.Take(1), default).Find(null, default)
            .Single() == (app, true), "deterministic name for the same AppsFolder installation");
    Reject(() => new ApplicationCatalog(1, desktop, new[] { app }, new[] {
        windows[0] with { App = app with { Identity = "replaced" } }
    }, default), "same AUMID and path with a replaced file");
    var shellOnly = inactive with { Identity = "registration:Preview" };
    var metadata = new ApplicationCatalog(1, desktop, new[] { shellOnly }, Array.Empty<AppWindow>(), default);
    Reject(() => metadata.CompareLaunch(shellOnly, metadata, 350), "registration alone is not a launch target");
    var sameHandle = windows[2] with { Window = window with { Owner = owner with { Created = 401 } } };
    Reject(() => before.CompareLaunch(app, new ApplicationCatalog(1, desktop, new[] { app }, new[] { sameHandle }, default),
        350), "PID and HWND recycled during launch observation");

    var registered = ApplicationDiscovery.Registration(app.AppId, "Editor", null, file);
    var packaged = ApplicationDiscovery.Registration("Vendor.App_123!App", "Store app", "Vendor.App_1_x64__123", null);
    var process = new ProcessIdentity(new ProcessInstance(1, 7, 300), null, null, file);
    var sample = new WindowApplication(owner, registered.AppId, process);
    var another = sample with { Owner = windows[2].Window.Owner, WindowAppId = null, Process = process with {
        AppId = registered.AppId, Instance = new ProcessInstance(1, 8, 400) } };
    var inventory = new WindowInventory(new[] { window, windows[2].Window }, 0, 0, desktop);
    var single = new WindowInventory(new[] { window }, 0, 0, desktop);
    var snapshot = ApplicationDiscovery.Reconcile(1, new[] { registered, packaged }, inventory,
        new[] { another, sample }, inventory, owner.Handle, default);
    var extra = windows[2] with { Window = window with { Owner = owner with { Handle = 15, Pid = 9, Created = 403 } } };
    var competing = new ApplicationCatalog(1, desktop, new[] { app }, new[] { windows[0], windows[2], extra }, default);
    Reject(() => before.CompareLaunch(app, competing, 350), "two new process candidates after one submission");

    CheckReconciliation();
    CheckLaunchObservation();
    CheckDesktopEvents();
    CheckDiscoveryLifetime();
    CheckMonitorFailures();

    static InvalidOperationException ExpectFailure(string code, Action run)
    {
        try { run(); }
        catch (InvalidOperationException error) when (error.Message == code) { return error; }
        throw new Exception($"Expected {code}");
    }

    static void CheckDesktopEvents()
    {
        var history = new DesktopContinuity();
        var hooks = new Dictionary<nint, DesktopEvents.WinEvent>();
        using var ready = new ManualResetEventSlim();
        WindowIdentity Read() => history.Observe(11, 7, 300, 1, 24, 305, "Document");
        nint Subscribe(uint kind, DesktopEvents.WinEvent receive)
        {
            hooks.Add((nint)kind, receive);
            return (nint)kind;
        }
        ExpectFailure("DESKTOP_UNAVAILABLE", () => DesktopEvents.Listen(history, ready, default,
            (kind, receive) => kind == 0x8001 ? 0 : Subscribe(kind, receive),
            hooks.Remove, _ => throw new Exception("Pumped a partial event stream")));
        Check(!ready.IsSet && hooks.Count == 0, "partial registration is unwound before readiness");
        WindowIdentity last = default;
        ExpectFailure("DESKTOP_UNAVAILABLE", () =>
            DesktopEvents.Listen(history, ready, default, Subscribe, hooks.Remove, _ =>
            {
                Check(ready.IsSet, "both event sources are ready");
                var first = Read();
                hooks[0x8001](0x8001, 0x8001, 11, 0, 0, 24, 0);
                var second = Read();
                Check(!first.Current && second.Current, "destruction delivered between identical samples");
                hooks[0x0020](0x0020, 0x0020, 0, 0, 0, 0, 0);
                last = Read();
                Check(!second.Current && last.Current, "switch delivered between Default samples");
            }));
        Check(last.Handle == 11 && !last.Current && hooks.Count == 0 && !ready.IsSet,
            "pump failure retires evidence and clears readiness");
        using var stop = new CancellationTokenSource();
        DesktopEvents.Listen(history, ready, stop.Token, Subscribe, hooks.Remove, signal =>
        {
            last = Read();
            stop.Cancel();
            Check(signal.WaitOne(0) && !last.Current, "cancellation invalidates evidence before the pump exits");
        });
        Check(hooks.Count == 0 && !ready.IsSet, "cancelled listener releases both registrations");
        using var shutdown = new CancellationTokenSource();
        var removal = new InvalidOperationException("unhook failure");
        var cleanup = ExpectFailure("DESKTOP_CLEANUP_FAILED", () => DesktopEvents.Listen(history, ready, shutdown.Token, Subscribe,
            hook => hook == 0x8001 ? throw removal : hooks.Remove(hook),
            _ => { last = Read(); shutdown.Cancel(); }));
        Check(!ready.IsSet && !last.Current && !hooks.ContainsKey(0x0020),
            "failure to unhook one event does not retain the other registration or live evidence");
        Check(cleanup.InnerException == removal, "listener cleanup preserves the original unhook exception");
    }

    void CheckDiscoveryLifetime()
    {
        var history = new DesktopContinuity();
        var started = false;
        using var sampling = new ManualResetEventSlim();
        using var resume = new ManualResetEventSlim();
        var block = false;
        ApplicationSnapshot Collect(bool installed, IdentityGeneration generation, CancellationToken cancel)
        {
            if (block && !installed)
            {
                sampling.Set();
                Check(resume.Wait(5000, cancel), "concurrent sample released");
            }
            var rows = started ? new[] { window with { Owner = history.Observe(13, 8, 400, 1, 24, 405, "Document") } }
                : Array.Empty<DesktopWindow>();
            var observed = new WindowInventory(rows, 0, 0, generation);
            return ApplicationDiscovery.Reconcile(1, installed ? new[] { registered } : Array.Empty<InstalledApplication>(),
                observed, rows.Select(row => another with { Owner = row.Owner }), observed, 13, cancel);
        }

        var hooks = new Dictionary<nint, DesktopEvents.WinEvent>();
        Thread? listener = null;
        void Listen(ManualResetEventSlim ready, CancellationToken stop)
        {
            listener = Thread.CurrentThread;
            DesktopEvents.Listen(history, ready, stop, (kind, callback) =>
            {
                hooks.Add((nint)kind, callback);
                return (nint)kind;
            }, hook =>
            {
                Check(Thread.CurrentThread == listener, "unregister on the subscribing thread");
                return hooks.Remove(hook);
            }, signal => signal.WaitOne());
        }
        using var discovery = new ApplicationDiscovery(default, Listen, () => history.Generation, Collect);
        Check(listener != Thread.CurrentThread && hooks.Count == 2, "discovery waits for both registrations");
        var baseline = discovery.Capture(true, default);
        Check(baseline.Catalog.Running.Count == 0, "discovery starts with a monitored empty inventory");
        using var request = new CancellationTokenSource();
        block = true;
        var cancelled = Task.Run(() => discovery.Capture(false, request.Token));
        Check(sampling.Wait(5000), "concurrent discovery entered");
        var overlap = discovery.Capture(true, default);
        request.Cancel();
        try { cancelled.GetAwaiter().GetResult(); throw new Exception("Expected cancelled capture"); }
        catch (OperationCanceledException) { }
        finally { resume.Set(); }
        Check(overlap.Catalog.DesktopGeneration == baseline.Catalog.DesktopGeneration,
            "overlapping reads share one stream despite request cancellation");
        started = true;
        var result = LaunchObservation.Watch(discovery, baseline, registered, 350, Stopwatch.GetTimestamp(), null, default);
        Check(result is { NewWindow: true, TimedOut: false } && result.Appeared == another.Process.Instance,
            "one live generation spans the empty baseline and the launch observation");
        var captured = discovery.Capture(false, default);
        var current = captured.Foreground!.Value;
        hooks[0x8001](0x8001, 0x8001, current.Handle, 0, 0, 24, 0);
        Check(!current.Current && discovery.Capture(false, default).Foreground is { Current: true },
            "discovery discards a destroyed owner even between identical samples");
        hooks[0x0020](0x0020, 0x0020, 0, 0, 0, 0, 0);
        Reject(() => LaunchObservation.Watch(discovery, baseline, registered, 350, Stopwatch.GetTimestamp(), null, default),
            "old launch baseline after returning to Default");
        var fresh = discovery.Capture(true, default);
        discovery.Dispose();
        Check(listener is { IsAlive: false } && hooks.Count == 0 && !fresh.Catalog.DesktopGeneration.Current,
            "closing discovery waits for the listener and retires the last generation");
        try { discovery.Capture(true, default); throw new Exception("Reopened a closed discovery"); }
        catch (OperationCanceledException) { }
    }

    static void CheckMonitorFailures()
    {
        var history = new DesktopContinuity();
        var subscribed = new HashSet<nint>();
        nint Add(uint kind, DesktopEvents.WinEvent _) => subscribed.Add((nint)kind) ? (nint)kind : 0;
        using var registering = new ManualResetEventSlim();
        using var cancel = new CancellationTokenSource();
        var opening = Task.Run(() => new DesktopMonitor(cancel.Token, (ready, token) =>
            DesktopEvents.Listen(history, ready, token, (kind, receive) =>
            {
                if (kind == DesktopEvents.Destroy)
                {
                    registering.Set();
                    Check(token.WaitHandle.WaitOne(5000), "registration cancelled");
                }
                return Add(kind, receive);
            }, subscribed.Remove, _ => throw new Exception("Pumped before readiness"))));
        Check(registering.Wait(5000) && !opening.IsCompleted, "opening waits for second hook");
        cancel.Cancel();
        try { opening.GetAwaiter().GetResult(); throw new Exception("Expected cancelled open"); }
        catch (OperationCanceledException) { }
        Check(subscribed.Count == 0, "cancel before ready unwinds subscriptions");
        ExpectFailure("DESKTOP_UNAVAILABLE", () => new DesktopMonitor(default, (ready, token) =>
            DesktopEvents.Listen(history, ready, token, (kind, receive) =>
                kind == DesktopEvents.Destroy ? 0 : Add(kind, receive), subscribed.Remove, _ => { })));
        Check(subscribed.Count == 0, "registration failure reaches the opener after cleanup");

        using var removing = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        using var lifetime = new CancellationTokenSource();
        using var monitor = new DesktopMonitor(lifetime.Token, (ready, token) =>
            DesktopEvents.Listen(history, ready, token, Add, hook =>
            {
                removing.Set();
                Check(release.Wait(5000), "release unhook");
                return subscribed.Remove(hook);
            }, signal => signal.WaitOne()));
        var generation = history.Generation;
        ExpectFailure("DESKTOP_ALREADY_MONITORED", () => new DesktopMonitor(default, (ready, token) =>
            DesktopEvents.Listen(history, ready, token, (kind, _) => (nint)kind, _ => true, _ => { })));
        Check(generation.Current, "second owner cannot replace or retire a live stream");
        lifetime.Cancel();
        Check(removing.Wait(5000) && !generation.Current, "retire while unregister is blocked");
        var first = Task.Run(monitor.Dispose);
        var second = Task.Run(monitor.Dispose);
        Check(!first.IsCompleted && !second.IsCompleted, "concurrent close waits for registration thread");
        release.Set();
        Check(Task.WaitAll(new[] { first, second }, 5000) && subscribed.Count == 0,
            "concurrent close finishes with no duplicate unhook");

        Thread? worker = null;
        using var stopping = new DesktopMonitor(default, (ready, token) =>
        {
            worker = Thread.CurrentThread;
            DesktopEvents.Listen(history, ready, token, Add, subscribed.Remove, signal =>
            {
                signal.WaitOne();
                throw new InvalidOperationException("pump exit");
            });
        });
        using var read = stopping.Begin(default);
        var cancelFailure = new InvalidOperationException("cancellation failed");
        using var callback = read.Token.Register(() => throw cancelFailure);
        try { stopping.Dispose(); throw new Exception("Expected cancellation failure"); }
        catch (AggregateException errors)
        {
            var causes = errors.Flatten().InnerExceptions;
            Check(causes.Contains(cancelFailure) && causes.Any(e => e.Message == "pump exit"),
                "closing reports both cancellation and listener failures");
        }
        Check(worker is { IsAlive: false } && subscribed.Count == 0, "cancel failure still joins the listener");

        using var fail = new ManualResetEventSlim();
        var pump = new InvalidOperationException("pump");
        var unhook = new InvalidOperationException("unhook");
        var faulted = new DesktopMonitor(default, (ready, token) =>
            DesktopEvents.Listen(history, ready, token, Add, hook =>
            {
                if (hook == DesktopEvents.Destroy) throw unhook;
                return subscribed.Remove(hook);
            }, _ => { fail.Wait(5000); throw pump; }));
        generation = history.Generation;
        fail.Set();
        var error = ExpectFailure("DESKTOP_CLEANUP_FAILED", faulted.Dispose);
        Check(error.InnerException is AggregateException faults && faults.InnerExceptions.Contains(pump) &&
            faults.InnerExceptions.Contains(unhook) && !generation.Current && !subscribed.Contains((nint)DesktopEvents.DesktopSwitch),
            "preserve concurrent pump and removal faults and release surviving hook");
        Check(ExpectFailure("DESKTOP_CLEANUP_FAILED", faulted.Check) == error, "terminal failure remains observable");
        faulted.Dispose();
    }

    void CheckReconciliation()
    {
        var history = new DesktopContinuity();
        WindowIdentity Observe(long threadCreated = 305, string name = "Document") =>
            history.Observe(11, 7, 300, 1, 24, threadCreated, name);
        ExpectFailure("DESKTOP_UNAVAILABLE", () => Observe());
        using var events = history.BeginMonitoring();
        var vacant = new WindowInventory(Array.Empty<DesktopWindow>(), 0, 0, history.Generation);
        var coldStart = ApplicationDiscovery.Reconcile(1, new[] { registered }, vacant,
            Array.Empty<WindowApplication>(), vacant, 0, default);
        events.Notify(0x0020, 0, 0, 0);
        Reject(() => LaunchObservation.Observe(coldStart, new LaunchSubmission(registered, 350, null),
            Array.Empty<LaunchSample>(), default), "empty launch baseline from a previous input desktop");
        Check(!vacant.Complete, "returning to Default cannot restore even an empty inventory");
        Reject(() => _ = coldStart.Catalog.Running, "empty running list published after desktop switch");
        var original = Observe();
        var sibling = history.Observe(12, 7, 300, 1, 24, 305, "Document");
        var captured = new WindowInventory(new[] { window with { Owner = original } }, 0, 0, history.Generation);
        var capturedSample = sample with { Owner = original };
        var prior = ApplicationDiscovery.Reconcile(1, new[] { registered }, captured,
            new[] { capturedSample }, captured, original.Handle, default);
        events.Notify(0x8001, original.Handle, -4, 0); // OBJID_CLIENT
        events.Notify(0x8001, original.Handle, 0, 1);
        events.Notify(0x8001, 99, 0, 0);
        events.Notify(0x8002, original.Handle, 0, 0); // EVENT_OBJECT_SHOW
        Check(original.StillOwns(Observe()) && captured.Complete, "unrelated object events preserve the HWND");
        IEnumerable<LaunchSample> DuringLastWait()
        {
            yield return new LaunchSample(TimeSpan.Zero, prior);
            events.Notify(0x8001, original.Handle, 0, 0);
        }
        Reject(() => LaunchObservation.Observe(prior, new LaunchSubmission(registered, 350, null),
            DuringLastWait(), default), "target destroyed after the final sample and before timeout");
        var replacementOwner = Observe();
        Reject(() => ApplicationDiscovery.Reconcile(1, new[] { registered }, captured,
            new[] { capturedSample }, captured, original.Handle, default),
            "two matching delayed inventories after HWND destruction and identical reuse");
        Check(!captured.Complete && !original.StillOwns(replacementOwner) && sibling.StillOwns(sibling),
            "destroying one HWND only retires its own evidence");
        Reject(() => prior.Catalog.RequireTarget(registered), "retired window used for launch");
        Reject(() => prior.Catalog.Find(null, default), "retired window used to report a running app");
        Reject(() => _ = prior.Catalog.Running, "destroyed window published in a delayed running list");
        Check(!captured.Windows.Single().OnScreen, "retired window cannot supply current visibility");
        original = replacementOwner;
        history.Retain(new HashSet<nint> { 11, 12 });
        Check(original.StillOwns(Observe()) && (window with { Owner = Observe(), Visible = false }).Listed(original),
            "continuous ownership keeps a known hidden window");
        history.Retain(new HashSet<nint> { 12 });
        var reappeared = Observe();
        Check(!(window with { Owner = reappeared }).Listed(original) &&
            (window with { Owner = reappeared }).Selectable, "visible replacement cannot inherit a known binding");
        Check(!original.StillOwns(reappeared) &&
            !(window with { Owner = reappeared, Visible = false }).Listed(original) &&
            sibling.StillOwns(history.Observe(12, 7, 300, 1, 24, 305, "Document")),
            "absent HWND cannot recover the old binding or invalidate a surviving sibling");
        var recycledThread = Observe(320);
        Check(!reappeared.StillOwns(recycledThread), "same numeric thread ID, different creation time");
        Observe(320, "Other");
        Check(!recycledThread.StillOwns(Observe(320)), "original class restored after replacement");
        var previous = Observe(320);
        events.Notify(0x0020, 0, 0, 0);
        events.Notify(0x0020, 0, 0, 0);
        var returned = Observe(320);
        Check(!(window with { Owner = returned }).Listed(previous), "visible window from another desktop generation");
        Check(previous.DesktopGeneration != returned.DesktopGeneration && !previous.StillOwns(returned) &&
            !sibling.StillOwns(history.Observe(12, 7, 300, 1, 24, 305, "Document")),
            "return to Default after a continuity break invalidates every prior owner");
        events.Dispose();
        Check(!returned.StillOwns(returned), "loss of observation retires the stream's last evidence");
        using var resumed = history.BeginMonitoring();
        var fresh = Observe(320);
        ExpectFailure("DESKTOP_ALREADY_MONITORED", () => history.BeginMonitoring());
        events.Notify(0x8001, fresh.Handle, 0, 0);
        events.Notify(0x0020, 0, 0, 0);
        Check(!returned.StillOwns(fresh) && fresh.StillOwns(Observe(320)),
            "late events from a retired stream cannot affect a fresh binding");
        var empty = new WindowInventory(Array.Empty<DesktopWindow>(), 0, 0, desktop);
        var invalid = new WindowInventory(new[] { window with { Owner = owner with { WindowGeneration = null! } } },
            0, 0, desktop);
        Reject(() => ApplicationDiscovery.Reconcile(1, new[] { registered }, invalid, Array.Empty<WindowApplication>(),
            invalid, 0, default), "unverified generations cannot silently become an empty desktop");
        Reject(() => ApplicationDiscovery.Reconcile(1, new[] { registered }, empty, Array.Empty<WindowApplication>(),
            empty with { DesktopGeneration = new() }, 0, default), "desktop changed between empty inventories");
        Reject(() => ApplicationDiscovery.Reconcile(1, new[] { registered }, single, new[] { sample },
            single with { Windows = new[] { window with { Owner = owner with { WindowGeneration = new() } } } },
            0, default), "HWND generation changed during application sampling");
        Reject(() => new ApplicationCatalog(1, new(), new[] { app }, windows, default), "foreign desktop generation");
        var otherDesktop = new ApplicationCatalog(1, new(), new[] { app }, Array.Empty<AppWindow>(), default);
        Reject(() => new ApplicationCatalog(1, desktop, new[] { app }, Array.Empty<AppWindow>(), default)
            .CompareLaunch(app, otherDesktop, 350), "cold launch across desktops without windows");
        Check(snapshot.Catalog.Running.Count == 2 && snapshot.Foreground == owner &&
            snapshot.Catalog.Find("tool.exe", default).Single() == (registered, true) &&
            !snapshot.Catalog.Find("Store", default).Single().Running, "AppsFolder joined to verified processes");
        var noId = ApplicationDiscovery.Reconcile(1, Array.Empty<InstalledApplication>(), single,
            new[] { sample with { WindowAppId = null } }, single, 0, default);
        Check(noId.Catalog.Running.Single().App.AppId == file.Path && noId.Foreground == null &&
            noId.Catalog.Find(null, default).Count == 0, "window-only executable is not an installed selector");
        var store = sample with { WindowAppId = null, Process = process with {
            AppId = packaged.AppId, PackageFullName = "Vendor.App_1_x64__123" } };
        var storeApps = ApplicationDiscovery.Reconcile(1, new[] { packaged }, single, new[] { store }, single,
            0, default).Catalog;
        Check(storeApps.Running.Single().App == packaged, "package version and ordinal AUMID");
        var changedBinary = store with { Process = store.Process with { Image = file with { FileId = "updated" } } };
        var replacedImage = ApplicationDiscovery.Reconcile(1, new[] { packaged }, single, new[] { changedBinary },
            single, 0, default);
        Reject(() => storeApps.CompareLaunch(packaged, replacedImage.Catalog, 350),
            "same process lifetime changed executable within one package");
        var cold = new ApplicationSnapshot(new ApplicationCatalog(1, desktop, new[] { packaged }, Array.Empty<AppWindow>(), default),
            null);
        Reject(() => LaunchObservation.Observe(cold, new LaunchSubmission(packaged, 250, store.Process),
            new[] { new LaunchSample(TimeSpan.Zero, replacedImage) }, default), "reported image differs from window owner");
        var display = ApplicationDiscovery.Registration(packaged.AppId, null, null, null);
        var displayApps = ApplicationDiscovery.Reconcile(1, new[] { display }, single, new[] { store }, single,
            0, default).Catalog;
        Check(displayApps.Find(null, default).Single() == (display, true) && display.Name == packaged.AppId,
            "AppsFolder metadata can show a verified running process without conferring launch identity");
        Reject(() => displayApps.RequireTarget(display), "display metadata cannot acquire a process's launch proof");
        Check(storeApps.Find("TOOL.exe", default).Single() == (packaged, true) &&
            storeApps.Find(file.Path, default).Count == 0, "running image name does not authorize a package by path");
        foreach (var stale in new[] {
            sample with { Owner = owner with { Thread = 15 } },
            sample with { Process = process with { Instance = process.Instance with { Created = 301 } } },
            sample with { Process = process with { AppId = other.AppId } },
            sample with { Process = process with { Image = file with { FileId = "file-2" } } },
            sample with { Process = process with { Image = file with { Path = @"C:\B\tool.exe" } } },
            store with { Process = store.Process with { PackageFullName = "Vendor.App_2_x64__123" } },
            store with { Process = process, WindowAppId = packaged.AppId },
        })
            Reject(() => ApplicationDiscovery.Reconcile(1, new[] { registered, packaged }, single, new[] { stale },
                single, 0, default), "conflicting window, process, file or package proof");
        foreach (var changed in new[] { single with { Denied = 1 }, single with { Unavailable = 1 }, inventory,
            new WindowInventory(new[] { window with { ClassName = "Replacement" } }, 0, 0, desktop),
            new WindowInventory(new[] { sameHandle.Window }, 0, 0, desktop), new WindowInventory(Array.Empty<DesktopWindow>(), 0, 0, desktop) })
            Reject(() => ApplicationDiscovery.Reconcile(1, new[] { registered }, single, new[] { sample }, changed,
                0, default), "partial or changing window set");
        Reject(() => ApplicationDiscovery.Reconcile(1, new[] { registered }, single, Array.Empty<WindowApplication>(),
            single, 0, default), "missing process observation");
    }

    void CheckLaunchObservation()
    {
        var start = ApplicationDiscovery.Reconcile(1, new[] { registered }, single, new[] { sample }, single,
            owner.Handle, default);
        var submit = new LaunchSubmission(registered, 350, another.Process);
        var newInstance = new LaunchSample(TimeSpan.FromMilliseconds(2999), snapshot);
        var late = newInstance with { Elapsed = TimeSpan.FromSeconds(3) };
        var observed = LaunchObservation.Observe(start, submit, new[] { newInstance }, default);
        Check(observed == new LaunchObservation(another.Process.Instance, true, false, false),
            "matching reported process and window within budget");
        Check(LaunchObservation.Observe(start, submit, new[] { late }, default) ==
            new LaunchObservation(another.Process.Instance, false, null, true), "reported process without timely window");
        var delayed = another.Process with {
            Instance = another.Process.Instance with { Created = submit.UtcTicks + TimeSpan.FromSeconds(3).Ticks }
        };
        Reject(() => LaunchObservation.Observe(start, submit with { Reported = delayed }, Array.Empty<LaunchSample>(),
            default), "reported process outside observation interval");
        var moved = new LaunchSample(TimeSpan.FromMilliseconds(100),
            new ApplicationSnapshot(reused, windows[1].Window.Owner));
        var restored = new LaunchSample(TimeSpan.FromMilliseconds(200), new ApplicationSnapshot(before, owner));
        var existing = new LaunchSubmission(app, 350, null);
        var absent = new LaunchSample(TimeSpan.FromMilliseconds(100), new ApplicationSnapshot(
            new ApplicationCatalog(1, desktop, new[] { app }, Array.Empty<AppWindow>(), default), null));
        Reject(() => LaunchObservation.Observe(restored.Snapshot, existing, new[] { absent, restored }, default),
            "disappeared HWND returned with identical owner fields");
        Check(LaunchObservation.Observe(restored.Snapshot, existing, new[] { moved, restored, late }, default) ==
            new LaunchObservation(null, true, true, true), "single instance and transient foreground change");
        Check(LaunchObservation.Observe(start with { Foreground = null }, submit with { Reported = null },
            new[] { newInstance }, default).ForegroundChanged == null, "unknown foreground is not unchanged");
        foreach (var wrong in new[] {
            another.Process with { Image = file with { FileId = "different" } },
            another.Process with { Instance = another.Process.Instance with { Pid = 9 } },
            another.Process with { Instance = another.Process.Instance with { Session = 2 } },
            another.Process with { Instance = another.Process.Instance with { Created = 402 } },
        })
            Reject(() => LaunchObservation.Observe(start, submit with { Reported = wrong }, new[] { newInstance }, default),
                "reported process identity mismatch");
        Reject(() => LaunchObservation.Observe(restored.Snapshot, existing, new[] { restored, moved }, default),
            "non-monotonic observation");
        using var stop = new CancellationTokenSource();
        IEnumerable<LaunchSample> Interrupt()
        {
            yield return moved;
            stop.Cancel();
            yield return restored;
        }
        try
        {
            LaunchObservation.Observe(restored.Snapshot, existing, Interrupt(), stop.Token);
            throw new Exception("Expected launch observation cancellation");
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
    }
}
var operations = new Dictionary<string, JsonElement>();
using var corpus = new StreamReader(Resource("methods.json"));
var methods = Parse(corpus.ReadToEnd());
int positive = 0, negative = 0;
foreach (var row in methods.EnumerateArray())
{
    var op = row[1];
    var name = op.GetProperty("method").GetString()!;
    bool allowed = row[0].ValueEquals("allow");
    Check(Methods.Accepts(op) == allowed, $"request {name}");
    bool local = name is "getCapabilities" or "listApps" or "findApps" or "handoff";
    Check(Methods.Accepts(op, nativeOnly: true) == (allowed && !local), $"native {name}");
    if (!allowed) { negative++; continue; }
    positive++;
    operations.TryAdd(name, op);
    var fields = op.GetProperty("params").EnumerateObject().ToDictionary(p => p.Name, p => p.Value);
    fields["planId"] = Parse("1");
    var injected = JsonSerializer.SerializeToElement(new { method = name, @params = fields });
    Check(!Methods.Accepts(injected), $"injected {name}");
}
Check(operations.Count == 32 && positive + negative >= 64 && negative > 0, "shared corpus");

using var vectors = new StreamReader(Resource("vectors.jsonl"));
var results = new Dictionary<string, JsonElement>();
int index = 0, frames = 0, packets = 0, badResults = 0;
int pairs = 0, windowsRequests = 0;
var mismatches = new List<string>();
byte[]? hello = null;
while (vectors.ReadLine() is string line)
{
    var row = Parse(line);
    var kind = row[0].GetString()!;
    var expected = row[1].GetBoolean();
    var value = row[2];
    var label = $"{kind} vector {++index}";
    if (kind == "OperationResult")
    {
        pairs++;
        var op = value[0];
        Check(Methods.Accepts(op, nativeOnly: true), $"valid request for {label}");
        if (Methods.AcceptsResult(op, value[1]) != expected)
            mismatches.Add($"{label} ({op.GetProperty("method")}, expected {expected})");
        continue;
    }
    if (kind == "WindowsRequest")
    {
        windowsRequests++;
        var wheel = value.GetProperty("method").ValueEquals("scroll");
        var system = wheel ? row[3].GetProperty("systemInput").EnumerateArray()
            .Select(method => method.GetString()!).ToHashSet(StringComparer.Ordinal) : null;
        var directed = !wheel || row[3].GetProperty("directedScroll").GetBoolean();
        var frame = JsonSerializer.SerializeToElement(new {
            kind = "request",
            header = new { v = 2, connection = "c", seq = 4, requestId = "r", timeoutMs = 500,
                method = "operate", leaseId = "l" },
            payload = new { toolUseId = "t", request = value.GetRawText(), grantRevision = 1,
                cancelEpoch = 0, operationId = "op", permit = "signed" }
        });
        if (Methods.Accepts(value, nativeOnly: true, systemInput: system, directedScroll: directed) != expected)
            mismatches.Add($"{label} request (directed={directed}, expected {expected})");
        if (Envelopes.ExecutionRequest(frame, system, directed) != expected)
            mismatches.Add($"{label} envelope (directed={directed}, expected {expected})");
        if (wheel && Methods.AcceptsResult(value, Parse("""{"dispatched":true}"""), system, directed) != expected)
            mismatches.Add($"{label} result (directed={directed}, expected {expected})");
        if (wheel && value.GetProperty("params").TryGetProperty("useSystemInput", out _))
        {
            Check(!Methods.Accepts(value), $"closed wheel {label}");
            Check(!Methods.Accepts(value, systemInput: new HashSet<string> { "click" }), $"wrong grant {label}");
        }
        continue;
    }
    if (kind == "Packet")
    {
        packets++;
        var bytes = Convert.FromHexString(value.GetString()!);
        using var source = new Fragmented(bytes);
        if (!expected) Reject(() => Frames.Read(source, PacketKind.Sealed), label);
        else
        {
            var decoded = Frames.Read(source, PacketKind.Sealed);
            using var output = new MemoryStream();
            Frames.Write(output, PacketKind.Sealed, decoded!);
            Check(output.ToArray().SequenceEqual(bytes), label);
        }
        continue;
    }
    if (kind == "Result")
    {
        var name = value[0].GetString()!;
        if (expected) results.Add(name, value[1]);
        else badResults++;
        Check(Methods.AcceptsResult(operations[name], value[1]) == expected, label);
        continue;
    }
    frames++;
    if (kind == "ExecutionRequest")
    {
        bool valid;
        try { valid = Envelopes.ExecutionRequest(value); }
        catch (InvalidDataException) { valid = false; }
        Check(valid == expected, label);
        continue;
    }

    var phase = Enum.Parse<PacketKind>(kind);
    var body = Encoding.UTF8.GetBytes(value.GetRawText());
    var packet = new byte[4 + body.Length];
    BinaryPrimitives.WriteInt32BigEndian(packet, body.Length);
    body.CopyTo(packet, 4);
    using var stream = new MemoryStream();
    if (!expected)
    {
        Reject(() => Frames.Write(stream, phase, body), label);
        Check(stream.Length == 0, label);
        Reject(() => Frames.Read(new MemoryStream(packet), phase), label);
        continue;
    }
    if (phase == PacketKind.HelloRequest) hello ??= body;
    Frames.Write(stream, phase, body);
    Check(stream.ToArray().SequenceEqual(packet), label);
    using var input = new Fragmented([..packet, ..packet]);
    for (int n = 0; n < 2; n++)
        Check(Frames.Read(input, phase)!.SequenceEqual(body), label);
    Check(Frames.Read(input, phase) == null, "clean EOF");
}

Check(pairs > 0 && mismatches.Count == 0, $"request/result agreement: {string.Join(", ", mismatches)}");
foreach (var (name, op) in operations)
{
    var result = results.GetValueOrDefault(name, Parse("""{"dispatched":true}"""));
    Check(Methods.AcceptsResult(op, result), $"result {name}");
    Check(!Methods.AcceptsResult(op, Parse("null")), $"null result {name}");
}

const PacketKind start = PacketKind.HelloRequest;
var exact = new byte[Methods.MaxFrame];
Array.Fill(exact, (byte)' ');
hello!.CopyTo(exact, 0);
using var limit = new MemoryStream();
Frames.Write(limit, start, exact);
limit.Position = 0;
Check(Frames.Read(limit, start)!.SequenceEqual(exact), "inclusive bound");
Reject(() => Frames.Write(limit, start, []), "empty");
Reject(() => Frames.Write(limit, start, new byte[Methods.MaxFrame + 1]), "oversize");

foreach (var invalid in new[] {
    """{"a":1,"\u0061":2}""", """{"constructor":0}""", "\"\\ud800\"", "-0", "1.0", "1e0",
    "9007199254740992", "1e999", new string('[', 41) + new string(']', 41)
})
    Reject(() => Parse(invalid), "unsafe JSON");
Reject(() => Frames.Parse(new byte[] { 34, 255, 34 }), "invalid UTF-8");

Console.WriteLine($"Passed {positive} allowed and {negative} denied requests, {operations.Count} result pairs, " +
    $"{windowsRequests} Windows requests, {pairs} explicit request/result pairs, {badResults} additional invalid results, " +
    $"{frames} envelopes, {packets} packets and framing boundaries.");

sealed class Fragmented(byte[] bytes) : MemoryStream(bytes)
{
    public override int Read(Span<byte> buffer) => base.Read(buffer[..Math.Min(1, buffer.Length)]);
}
