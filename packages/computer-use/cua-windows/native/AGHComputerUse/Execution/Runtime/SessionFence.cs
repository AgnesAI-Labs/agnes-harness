namespace Agnes.ComputerUse.Execution;

// The control lane touches only this lock. No UIA, image or input operation
// runs in a critical section. A concurrent cancellation reports the action ID.
internal sealed class SessionFence(DesktopStamp? stamp, Action<string?> cancelActive, Func<bool> releaseInputs)
{
    private sealed class LeaseState
    {
        internal required string Id { get; init; }
        internal long Epoch { get; set; }
        internal bool Closed { get; set; }
        internal string? Action { get; set; }
    }

    private readonly object gate = new();
    private LeaseState? lease;
    private bool live = true;
    private long minimumEpoch;
    private long ping = Environment.TickCount64;

    private bool CurrentLocked => live && ping + 15000 > Environment.TickCount64;

    internal bool Expired
    {
        get { lock (gate) return !CurrentLocked; }
    }

    private void CheckDesktop()
    {
        if (stamp is not null && !DesktopControlFile.Current(stamp))
        {
            Invalidate();
            throw new NativeFailure("STALE_TARGET", "The desktop stop marker changed; this connection is no longer current");
        }
    }

    internal void Open(string id, long epoch)
    {
        CheckDesktop();
        if (stamp is not null && epoch < stamp.ControlEpoch)
            throw new NativeFailure("DENIED", "The lease epoch predates the current desktop stop marker");
        lock (gate)
        {
            if (!CurrentLocked) throw new NativeFailure("STALE_TARGET", "This connection missed its heartbeat");
            if (lease != null) throw new NativeFailure("RESOURCE_BUSY", "This connection already owns a lease");
            if (epoch < minimumEpoch) throw new NativeFailure("STALE_TARGET", "The lease epoch was already stopped");
            lease = new LeaseState { Id = id, Epoch = epoch };
        }
    }

    internal void Heartbeat()
    {
        CheckDesktop();
        lock (gate)
        {
            if (!CurrentLocked) throw new NativeFailure("DENIED", "This connection missed its heartbeat");
            ping = Environment.TickCount64;
        }
    }

    internal void Check(string id, long? epoch = null)
    {
        CheckDesktop();
        lock (gate)
        {
            if (!CurrentLocked || lease is null || lease.Id != id || lease.Closed ||
                (epoch.HasValue && lease.Epoch != epoch.Value))
                throw new NativeFailure("CONTROL_LOST", "The execution lease is no longer active");
        }
    }

    internal void BeginAction(string action)
    {
        lock (gate)
        {
            if (lease is { Closed: false }) lease.Action = action;
        }
    }

    internal void EndAction()
    {
        lock (gate)
        {
            if (lease != null) lease.Action = null;
        }
    }

    internal Dictionary<string, object?> Stop(string id, long? epoch)
    {
        LeaseState stopped;
        lock (gate)
        {
            var current = lease;
            if (current is null || current.Id != id || (epoch.HasValue && epoch.Value < current.Epoch))
                throw new NativeFailure("STALE_TARGET", "The execution lease is not active");
            current.Closed = true;
            if (epoch.HasValue) current.Epoch = epoch.Value;
            minimumEpoch = current.Epoch;
            if (!epoch.HasValue && current.Action != null) live = false;
            stopped = new LeaseState { Id = current.Id, Epoch = current.Epoch, Closed = true, Action = current.Action };
        }
        if (stopped.Action != null) cancelActive(stopped.Action);
        var released = false;
        try { released = releaseInputs(); }
        catch (Exception error)
        {
            _ = error;
            released = false;
        }
        if (!epoch.HasValue)
        {
            lock (gate) lease = null;
        }
        var pending = stopped.Action is { } action ? new[] { action } : [];
        var cleanup = pending.Length == 0 && released ? "clear" : "unknown";
        return new Dictionary<string, object?>
        {
            ["epoch"] = stopped.Epoch,
            ["cleanup"] = cleanup,
            ["inFlight"] = pending,
        };
    }

    internal void Invalidate()
    {
        lock (gate) live = false;
        cancelActive(null);
    }
}
