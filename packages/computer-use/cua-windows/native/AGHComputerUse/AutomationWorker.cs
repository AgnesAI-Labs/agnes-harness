using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Windows.Automation;

namespace Agnes.ComputerUse;

// Owned by one MTA worker. Element handles never leave the observation.
internal sealed class AutomationWorker
{
    private readonly int thread = Environment.CurrentManagedThreadId;
    private readonly WindowIdentity target;
    private readonly AutomationElement root;
    private readonly Dictionary<Guid, (AutomationElement Element, int[] Id)> nodes = new();

    internal AutomationWorker(WindowIdentity window)
    {
        if (Thread.CurrentThread.GetApartmentState() != ApartmentState.MTA)
            throw new InvalidOperationException("MTA_REQUIRED");
        window.Validate();
        target = window;
        root = AutomationElement.FromHandle(window.Handle);
    }

    private void Validate()
    {
        if (Environment.CurrentManagedThreadId != thread) throw new InvalidOperationException("WRONG_WORKER");
        target.Validate();
        if (!Automation.Compare(root, AutomationElement.FromHandle(target.Handle)))
            throw new InvalidOperationException("STALE_WINDOW");
    }

    internal List<(Guid Ref, int Depth, int Role)> Observe(int depth, int limit, CancellationToken cancel)
    {
        Validate();
        nodes.Clear();
        if (depth is < 0 or > 12 || limit is < 1 or > 500) throw new ArgumentOutOfRangeException();
        var result = new List<(Guid, int, int)>();
        var queue = new Queue<(AutomationElement, int)>();
        var walker = TreeWalker.ControlViewWalker;
        queue.Enqueue((root, 0));
        int visited = 0;
        while (queue.Count > 0)
        {
            cancel.ThrowIfCancellationRequested();
            var (item, level) = queue.Dequeue();
            visited++;
            if (item.Current.ProcessId != target.Pid || item.Current.IsPassword) continue;
            var key = Guid.NewGuid();
            nodes.Add(key, (item, item.GetRuntimeId()));
            result.Add((key, level, item.Current.ControlType.Id));
            if (level == depth || visited + queue.Count >= limit) continue;
            var child = walker.GetFirstChild(item);
            while (child != null && visited + queue.Count < limit)
            {
                queue.Enqueue((child, level + 1));
                child = walker.GetNextSibling(child);
            }
        }
        Validate();
        return result;
    }

    private AutomationElement Resolve(Guid key)
    {
        Validate();
        var (item, id) = nodes[key];
        if (!id.SequenceEqual(item.GetRuntimeId()) || item.Current.ProcessId != target.Pid ||
            !item.Current.IsEnabled || item.Current.IsPassword || item.Current.IsOffscreen)
            throw new InvalidOperationException("STALE_ELEMENT");
        var parent = item;
        for (int i = 0; i <= 12 && parent != null; i++)
        {
            if (Automation.Compare(parent, root)) return item;
            parent = TreeWalker.ControlViewWalker.GetParent(parent);
        }
        throw new InvalidOperationException("WRONG_WINDOW");
    }

    internal void Replace(Guid key, string expected, string text, Action recheckPermit)
    {
        var item = Resolve(key);
        if (text.Length > 65536 || !item.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern) ||
            pattern is not ValuePattern value || value.Current.IsReadOnly || value.Current.Value != expected)
            throw new InvalidOperationException("NOT_EDITABLE");
        recheckPermit();
        Resolve(key);
        if (value.Current.Value != expected) throw new InvalidOperationException("STALE_VALUE");
        try
        {
            value.SetValue(text);
            Resolve(key);
            if (value.Current.Value != text) throw new InvalidOperationException();
        }
        catch (Exception) { throw new InvalidOperationException("DELIVERY_UNCONFIRMED"); }
        finally { nodes.Clear(); }
    }

    internal void Invoke(Guid key, Action recheckPermit)
    {
        if (!Resolve(key).TryGetCurrentPattern(InvokePattern.Pattern, out var pattern) ||
            pattern is not InvokePattern invoke) throw new InvalidOperationException("UNSUPPORTED");
        recheckPermit();
        Resolve(key);
        nodes.Clear();
        try { invoke.Invoke(); } // Delivery only, never evidence of the external effect.
        catch (Exception) { throw new InvalidOperationException("DELIVERY_UNCONFIRMED"); }
    }
}
