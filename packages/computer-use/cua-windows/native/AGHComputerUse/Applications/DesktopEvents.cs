using System;
using System.Runtime.ExceptionServices;
using System.Runtime.InteropServices;
using System.Threading;

namespace Agnes.ComputerUse;

// One registration thread per discovery lifetime. No operation can restart a lost stream.
internal sealed class DesktopMonitor : IDisposable
{
    private readonly ManualResetEventSlim ready = new();
    private readonly ManualResetEvent ended = new(false);
    private readonly CancellationTokenSource stop;
    private readonly CancellationToken lifetime;
    private readonly Thread? worker;
    private volatile ExceptionDispatchInfo? failure;
    private bool disposed;

    internal DesktopMonitor(CancellationToken cancel, Action<ManualResetEventSlim, CancellationToken> listen)
    {
        stop = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        lifetime = stop.Token;
        try
        {
            cancel.ThrowIfCancellationRequested();
            var thread = new Thread(() =>
            {
                try
                {
                    listen(ready, lifetime);
                    if (!lifetime.IsCancellationRequested) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
                }
                catch (OperationCanceledException error) when (error.CancellationToken == lifetime && lifetime.IsCancellationRequested) { }
                catch (Exception error) { failure = ExceptionDispatchInfo.Capture(error); }
                finally { ended.Set(); }
            }) { IsBackground = true, Name = "AGH Windows desktop events" };
            thread.Start();
            worker = thread;
            WaitHandle.WaitAny(new[] { ready.WaitHandle, ended, lifetime.WaitHandle });
            Check();
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    internal void Check()
    {
        failure?.Throw();
        lifetime.ThrowIfCancellationRequested();
        if (!ready.IsSet) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
    }

    internal CancellationTokenSource Begin(CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        Check();
        return CancellationTokenSource.CreateLinkedTokenSource(lifetime, cancel);
    }

    public void Dispose()
    {
        lock (stop)
        {
            if (disposed) return;
            disposed = true;
            ExceptionDispatchInfo? cancellation = null;
            try { stop.Cancel(); }
            catch (AggregateException error) { cancellation = ExceptionDispatchInfo.Capture(error); }
            worker?.Join();
            ready.Dispose();
            ended.Dispose();
            stop.Dispose();
            if (cancellation != null && failure != null)
                throw new AggregateException(cancellation.SourceException, failure.SourceException);
            cancellation?.Throw();
            failure?.Throw();
        }
    }
}

// Read-only WinEvents on the registering thread. Receiving a notification can
// retire evidence, never establish a window binding or an interactive desktop.
internal static class DesktopEvents
{
    internal const uint DesktopSwitch = 0x0020, Destroy = 0x8001;
    private const uint OutOfContext = 0, AllInput = 0x1CFF, InputAvailable = 4, Remove = 1, Quit = 0x12;

    [StructLayout(LayoutKind.Sequential)]
    private struct Message
    {
        public nint Window;
        public uint Id;
        public nuint WParam;
        public nint LParam;
        public uint Time;
        public int X, Y;
        public uint Reserved;
    }

    internal delegate void WinEvent(nint hook, uint kind, nint hwnd, int objectId, int childId, uint thread, uint time);
    // A failed removal leaves the callback reachable by User32 until this dedicated thread exits.
    [ThreadStatic] private static WinEvent? unremoved;

    [DllImport("user32.dll")]
    private static extern nint SetWinEventHook(uint min, uint max, nint module, WinEvent callback,
        uint process, uint thread, uint flags);
    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(nint hook);
    [DllImport("user32.dll")]
    private static extern uint MsgWaitForMultipleObjectsEx(uint count, ref nint handles, uint timeout,
        uint wakeMask, uint flags);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool PeekMessageW(out Message message, nint hwnd, uint min, uint max, uint remove);

    internal static void Listen(DesktopContinuity history, ManualResetEventSlim ready, CancellationToken cancel) =>
        Listen(history, ready, cancel,
            (kind, receive) => SetWinEventHook(kind, kind, 0, receive, 0, 0, OutOfContext), UnhookWinEvent, Pump);

    private static void Pump(WaitHandle stop)
    {
        var handle = stop.SafeWaitHandle.DangerousGetHandle();
        while (true)
        {
            var result = MsgWaitForMultipleObjectsEx(1, ref handle, uint.MaxValue, AllInput, InputAvailable);
            if (result == 0) return;
            if (result != 1) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
            // PeekMessage delivers out-of-context events. No application windows live on this thread.
            if (PeekMessageW(out var message, 0, 0, 0, Remove) && message.Id == Quit)
                throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
        }
    }

    internal static void Listen(DesktopContinuity history, ManualResetEventSlim ready, CancellationToken cancel,
        Func<uint, WinEvent, nint> subscribe, Func<nint, bool> unsubscribe, Action<WaitHandle> pump)
    {
        cancel.ThrowIfCancellationRequested();
        if (unremoved != null) throw new InvalidOperationException("DESKTOP_CLEANUP_FAILED");
        using var stop = new ManualResetEvent(false);
        DesktopContinuity.EventStream? stream = null;
        ExceptionDispatchInfo? callbackFailure = null;
        WinEvent receive = (_, kind, hwnd, obj, child, _, _) =>
        {
            try { stream?.Notify(kind, hwnd, obj, child); }
            catch (Exception error)
            {
                // Never propagate managed failures through a native callback.
                callbackFailure ??= ExceptionDispatchInfo.Capture(error);
                stream?.Dispose();
                stop.Set();
            }
        };
        nint desktop = 0, window = 0;
        Exception? failure = null;
        try
        {
            desktop = subscribe(DesktopSwitch, receive);
            if (desktop == 0) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
            window = subscribe(Destroy, receive);
            if (window == 0) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
            cancel.ThrowIfCancellationRequested();
            stream = history.BeginMonitoring();
            using var registration = cancel.Register(() =>
            {
                stream.Dispose();
                stop.Set();
            });
            if (cancel.IsCancellationRequested) return;
            ready.Set();
            pump(stop);
            callbackFailure?.Throw();
            if (!cancel.IsCancellationRequested) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
        }
        catch (Exception error)
        {
            failure = error;
            throw;
        }
        finally
        {
            stream?.Dispose();
            if (stream != null) ready.Reset();
            var removedWindow = RemoveHook(window);
            var removedDesktop = RemoveHook(desktop);
            GC.KeepAlive(receive);
            if (!removedWindow || !removedDesktop)
            {
                unremoved = receive;
                throw new InvalidOperationException("DESKTOP_CLEANUP_FAILED", failure);
            }
        }

        bool RemoveHook(nint hook)
        {
            try { return hook == 0 || unsubscribe(hook); }
            catch (Exception error)
            {
                failure = failure == null ? error : new AggregateException(failure, error);
                return false;
            }
        }
    }
}
