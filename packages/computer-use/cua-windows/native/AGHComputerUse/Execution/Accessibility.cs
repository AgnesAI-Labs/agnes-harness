// One traversal owns both the disclosed RuntimeIds and their retained UI Automation elements.
using System.Globalization;
using System.Text;
using System.Windows.Automation;
using System.Windows.Automation.Text;


namespace Agnes.ComputerUse.Execution;

/// <summary>A retained element of a snapshot. <c>ObservedCenter</c> is the center of its bounding rectangle in the
/// physical pixels of its window when the snapshot was read, or null when it had no bounds.</summary>
internal sealed record ElementReference(AutomationElement Element, WindowState Window, (double X, double Y)? ObservedCenter);
internal sealed record Snapshot(string Id, nint Scope, WindowState[] Windows,
    IReadOnlyDictionary<string, ElementReference> Elements,
    IReadOnlyList<(string ElementId, string Row)> Rows, bool Complete,
    int MaxElements, int MaxDepth, bool IncludeMenus, bool Details,
    StateSample? State, FocusSample? Focus);

internal static class Accessibility
{
    private static readonly AutomationProperty[] Properties = [
        AutomationElement.ControlTypeProperty, AutomationElement.NameProperty, AutomationElement.HelpTextProperty,
        AutomationElement.AutomationIdProperty, AutomationElement.IsEnabledProperty,
        AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsPasswordProperty,
        AutomationElement.BoundingRectangleProperty,
        ValuePattern.ValueProperty, ValuePattern.IsReadOnlyProperty,
        RangeValuePattern.ValueProperty, RangeValuePattern.IsReadOnlyProperty, SelectionItemPattern.IsSelectedProperty,
        TogglePattern.ToggleStateProperty, ExpandCollapsePattern.ExpandCollapseStateProperty,
    ];

    internal static object State(AppState app, nint? selected, int maximumElements, int maximumDepth,
        bool includeMenus, bool details, bool showDiff, WindowNotifications? notifications, RequestContext context)
    {
        if (selected is null) return StateApplication(app, maximumElements, maximumDepth, includeMenus, details, context);
        var scope = selected.Value;
        var all = Windows.Refresh(app, context);
        var target = Windows.Resolve(app, scope, context);
        if (!all.Any(window => window.Id == target.Id)) all = [.. all, target];
        var targets = new[] { target };
        var previous = app.Snapshots.GetValueOrDefault(scope);
        NotificationBatch? batch = null;
        var eventRows = new Dictionary<string, string?>(StringComparer.Ordinal);
        if (!showDiff && notifications != null) context.Ax(() => { notifications.Stop(); return true; });
        var rows = new List<string>();
        var orderedRows = new List<(string ElementId, string Row)>();
        var elements = new Dictionary<string, ElementReference>(StringComparer.Ordinal);
        var cache = new CacheRequest { AutomationElementMode = AutomationElementMode.Full, TreeScope = TreeScope.Element };
        foreach (var property in Properties.Concat(PatternActions.Patterns.Select(pattern => pattern.Available))) cache.Add(property);
        var bytes = 0;
        void Add(string row)
        {
            bytes += Encoding.UTF8.GetByteCount(row) + (rows.Count == 0 ? 0 : 1);
            if (bytes > context.Config.MaxResponseBytes) throw new NativeFailure("NATIVE_RESPONSE_LIMIT", "Accessibility text exceeds the response limit; select a narrower window or reduce traversal limits");
            rows.Add(row);
        }
        var geometry = target.Geometry(app, context);
        var source = new AccessibilitySource<AutomationElement>(
            element => WindowNotifications.Id(context.Ax(element.GetRuntimeId))
                ?? throw new NativeFailure("STALE_SNAPSHOT", "An element has no RuntimeId; read fresh state"),
            element => Read(element, target, geometry, context),
            element => context.Ax(() => TreeWalker.ControlViewWalker.GetFirstChild(element, cache)),
            element => context.Ax(() => TreeWalker.ControlViewWalker.GetNextSibling(element, cache)),
            error => error is ElementNotAvailableException,
            context.Check);
        var traversal = new AccessibilityTraversal<AutomationElement>(source, maximumElements, maximumDepth, includeMenus, details, Add,
            (runtimeId, element, row) =>
            {
                (double X, double Y)? center = Property(element, AutomationElement.BoundingRectangleProperty) is System.Windows.Rect { IsEmpty: false } bounds
                    ? (bounds.X + bounds.Width / 2 - geometry.Pixels.Left, bounds.Y + bounds.Height / 2 - geometry.Pixels.Top) : null;
                elements.Add(runtimeId, new(element, target, center));
                orderedRows.Add((runtimeId, row));
                if (eventRows.ContainsKey(runtimeId)) eventRows[runtimeId] = row[2..];
            });
        try
        {
            var root = context.Ax(() => AutomationElement.FromHandle(target.Handle).GetUpdatedCache(cache));
            if (showDiff)
            {
                batch = context.Ax(() => notifications!.Begin(root,
                    new(target, maximumElements, maximumDepth, includeMenus, details), previous?.Id, Properties));
                if (batch?.Notices is { } notices)
                    foreach (var notice in notices)
                        if (notice.Id is { } id) eventRows.TryAdd(id, null);
            }
            traversal.Walk(root);
        }
        catch (ElementNotAvailableException) { throw new NativeFailure("STALE_SNAPSHOT", "The window's accessibility root disappeared; read fresh state without repeating input"); }
        var after = target.Geometry(app, context);
        if (after.Pixels.Width != geometry.Pixels.Width || after.Pixels.Height != geometry.Pixels.Height || after.Dpi != geometry.Dpi)
            throw new NativeFailure("WINDOW_CHANGED", "The window changed during AX observation; read fresh state");
        var truncated = traversal.Truncated;
        var hasUnreadableElements = traversal.HasUnreadableElements;
        // A partial tree is shown in full and never becomes the baseline of a later diff.
        var complete = !truncated && !hasUnreadableElements;
        if (truncated) Add($"[truncated: maxElements={maximumElements}, maxDepth={maximumDepth}]");
        DesktopSession.RequireInteractive();
        var descriptions = Windows.DescribeAll(app, all, context);
        if (!descriptions.Windows.Any(window => window.Id == scope))
            throw new NativeFailure("WINDOW_CHANGED", "The selected window disappeared during observation; read fresh application state");
        var stateSample = WaitSamples.State(target, after);
        var focusSample = WaitSamples.Focus(target);
        var snapshot = new Snapshot(Guid.NewGuid().ToString("N"), scope, targets, elements,
            orderedRows, complete, maximumElements, maximumDepth, includeMenus, details, stateSample, focusSample);
        var tree = string.Join('\n', rows);
        if (batch is { } changes)
            tree = changes.Format(eventRows.GetValueOrDefault, id => previous!.Elements.ContainsKey(id), tree, !complete);
        var result = new
        {
            appHandle = app.Handle, windowId = scope.ToString(CultureInfo.InvariantCulture),
            focusedWindowId = Windows.Focused(app, descriptions.Windows)?.Id.ToString(CultureInfo.InvariantCulture),
            snapshotId = snapshot.Id, tree, windows = descriptions.Values, truncated, hasUnreadableElements,
        };
        context.Check();
        app.Snapshots[scope] = snapshot;
        if (showDiff && complete) notifications!.LastSnapshot = snapshot.Id;
        target.Observe(after);
        return result;
    }

    // Application-scope reads traverse every current top-level window of the selected application.
    private static object StateApplication(AppState app, int maximumElements, int maximumDepth,
        bool includeMenus, bool details, RequestContext context)
    {
        DesktopSession.RequireInteractive();
        var all = Windows.Refresh(app, context);
        var descriptions = Windows.DescribeAll(app, all, context);
        var surviving = descriptions.Windows;
        var lines = new List<string>();
        var orderedRows = new List<(string ElementId, string Row)>();
        var elements = new Dictionary<string, ElementReference>(StringComparer.Ordinal);
        var cache = new CacheRequest { AutomationElementMode = AutomationElementMode.Full, TreeScope = TreeScope.Element };
        foreach (var property in Properties.Concat(PatternActions.Patterns.Select(pattern => pattern.Available))) cache.Add(property);
        var bytes = 0;
        void Add(string row)
        {
            bytes += Encoding.UTF8.GetByteCount(row) + (lines.Count == 0 ? 0 : 1);
            if (bytes > context.Config.MaxResponseBytes) throw new NativeFailure("NATIVE_RESPONSE_LIMIT", "Accessibility text exceeds the response limit; select a narrower window or reduce traversal limits");
            lines.Add(row);
        }
        var truncated = false;
        var hasUnreadable = false;
        foreach (var target in surviving)
        {
            context.Check();
            WindowGeometry geometry;
            try { geometry = target.Geometry(app, context); }
            catch (NativeFailure error) when (error.Code is "WINDOW_CHANGED" or "PERMISSION_DENIED") { continue; }
            if (lines.Count > 0) Add($"[window {target.Id.ToString(CultureInfo.InvariantCulture)}]");
            var source = new AccessibilitySource<AutomationElement>(
                element => WindowNotifications.Id(context.Ax(element.GetRuntimeId))
                    ?? throw new NativeFailure("STALE_SNAPSHOT", "An element has no RuntimeId; read fresh state"),
                element => Read(element, target, geometry, context),
                element => context.Ax(() => TreeWalker.ControlViewWalker.GetFirstChild(element, cache)),
                element => context.Ax(() => TreeWalker.ControlViewWalker.GetNextSibling(element, cache)),
                error => error is ElementNotAvailableException,
                context.Check);
            var traversal = new AccessibilityTraversal<AutomationElement>(source, maximumElements, maximumDepth, includeMenus, details, Add,
                (runtimeId, element, row) =>
                {
                    (double X, double Y)? center = Property(element, AutomationElement.BoundingRectangleProperty) is System.Windows.Rect { IsEmpty: false } bounds
                        ? (bounds.X + bounds.Width / 2 - geometry.Pixels.Left, bounds.Y + bounds.Height / 2 - geometry.Pixels.Top) : null;
                    elements.Add(runtimeId, new(element, target, center));
                    orderedRows.Add((runtimeId, row));
                });
            try
            {
                var root = context.Ax(() => AutomationElement.FromHandle(target.Handle).GetUpdatedCache(cache));
                traversal.Walk(root);
            }
            catch (ElementNotAvailableException) { continue; }
            catch (NativeFailure error) when (error.Code is "WINDOW_CHANGED" or "PERMISSION_DENIED") { continue; }
            var after = target.Geometry(app, context);
            if (after.Pixels.Width != geometry.Pixels.Width || after.Pixels.Height != geometry.Pixels.Height || after.Dpi != geometry.Dpi)
                throw new NativeFailure("WINDOW_CHANGED", "A window changed during AX observation; read fresh state");
            truncated |= traversal.Truncated;
            hasUnreadable |= traversal.HasUnreadableElements;
        }
        if (truncated) Add($"[truncated: maxElements={maximumElements}, maxDepth={maximumDepth}]");
        var snapshot = new Snapshot(Guid.NewGuid().ToString("N"), 0, surviving, elements,
            orderedRows, !truncated && !hasUnreadable, maximumElements, maximumDepth, includeMenus, details, null, null);
        var result = new
        {
            appHandle = app.Handle, windowId = (string?)null,
            focusedWindowId = Windows.Focused(app, descriptions.Windows)?.Id.ToString(CultureInfo.InvariantCulture),
            snapshotId = snapshot.Id, tree = string.Join('\n', lines), windows = descriptions.Values, truncated,
            hasUnreadableElements = hasUnreadable,
        };
        context.Check();
        app.Snapshots[0] = snapshot;
        return result;
    }

    internal static WaitTreeSample SampleTree(AppState app, WindowState target, Snapshot baseline, RequestContext context)
    {
        var orderedRows = new List<(string ElementId, string Row)>();
        var cache = new CacheRequest { AutomationElementMode = AutomationElementMode.Full, TreeScope = TreeScope.Element };
        foreach (var property in Properties.Concat(PatternActions.Patterns.Select(pattern => pattern.Available))) cache.Add(property);
        var geometry = target.Geometry(app, context);
        var source = new AccessibilitySource<AutomationElement>(
            element => WindowNotifications.Id(context.Ax(element.GetRuntimeId))
                ?? throw new NativeFailure("STALE_SNAPSHOT", "An element has no RuntimeId; read fresh state"),
            element => Read(element, target, geometry, context),
            element => context.Ax(() => TreeWalker.ControlViewWalker.GetFirstChild(element, cache)),
            element => context.Ax(() => TreeWalker.ControlViewWalker.GetNextSibling(element, cache)),
            error => error is ElementNotAvailableException,
            context.Check);
        var traversal = new AccessibilityTraversal<AutomationElement>(source, baseline.MaxElements, baseline.MaxDepth,
            baseline.IncludeMenus, baseline.Details, _ => { }, (runtimeId, _, row) => orderedRows.Add((runtimeId, row)));
        try
        {
            var root = context.Ax(() => AutomationElement.FromHandle(target.Handle).GetUpdatedCache(cache));
            traversal.Walk(root);
        }
        catch (ElementNotAvailableException)
        {
            throw new NativeFailure("WINDOW_CHANGED", "The window's accessibility root disappeared during the wait");
        }
        var after = target.Geometry(app, context);
        if (after.Pixels.Width != geometry.Pixels.Width || after.Pixels.Height != geometry.Pixels.Height || after.Dpi != geometry.Dpi)
            throw new NativeFailure("WINDOW_CHANGED", "The window changed during AX observation; read fresh state");
        DesktopSession.RequireInteractive();
        return new(orderedRows, !traversal.Truncated && !traversal.HasUnreadableElements);
    }

    private static object Property(AutomationElement element, AutomationProperty property) => element.GetCachedPropertyValue(property, true);
    private static bool Flag(AutomationElement element, AutomationProperty property) => Property(element, property) is true;
    private static string Text(AutomationElement element, AutomationProperty property) => Property(element, property) as string ?? "";

    private static AccessibilityNode Read(AutomationElement element, WindowState window, WindowGeometry geometry, RequestContext context)
    {
        var type = Property(element, AutomationElement.ControlTypeProperty) as ControlType;
        var patterns = PatternActions.Patterns.Where(pattern => Flag(element, pattern.Available)).ToArray();
        var password = Flag(element, AutomationElement.IsPasswordProperty);
        string? value = null;
        var hasValue = false;
        string? writable = type == ControlType.Edit || type == ControlType.Document ? "unknown" : null;
        if (Flag(element, AutomationElement.IsValuePatternAvailableProperty))
        {
            hasValue = true;
            if (!password) value = Property(element, ValuePattern.ValueProperty) as string;
            writable = Property(element, ValuePattern.IsReadOnlyProperty) is bool readOnly ? readOnly ? "false" : "true" : "unknown";
        }
        else if (Flag(element, AutomationElement.IsRangeValuePatternAvailableProperty))
        {
            hasValue = true;
            if (Property(element, RangeValuePattern.ValueProperty) is double number) value = number.ToString("G", CultureInfo.InvariantCulture);
            writable = Property(element, RangeValuePattern.IsReadOnlyProperty) is bool readOnly ? readOnly ? "false" : "true" : "unknown";
        }
        else if (Property(element, TogglePattern.ToggleStateProperty) is ToggleState toggle)
        {
            hasValue = true; value = toggle == ToggleState.Indeterminate ? "mixed" : toggle == ToggleState.On ? "true" : "false";
        }
        bool? selectionWritable = null;
        var hasSelection = false;
        TextMatch? selection = null;
        string? selectedText = null;
        if (!password && Flag(element, AutomationElement.IsTextPatternAvailableProperty))
        {
            var text = context.Ax(() => (TextPattern)element.GetCurrentPattern(TextPattern.Pattern));
            var document = context.Ax(() => text.DocumentRange);
            value = context.Ax(() => document.GetText(context.Config.MaxResponseBytes));
            hasValue = true;
            selectionWritable = context.Ax(() => text.SupportedTextSelection) != SupportedTextSelection.None;
            hasSelection = true;
            var ranges = context.Ax(text.GetSelection);
            if (ranges.Length == 1)
            {
                var prefix = context.Ax(document.Clone);
                context.Ax(() => { prefix.MoveEndpointByRange(TextPatternRangeEndpoint.End, ranges[0], TextPatternRangeEndpoint.Start); return true; });
                var start = context.Ax(() => prefix.GetText(context.Config.MaxResponseBytes)).Length;
                selectedText = context.Ax(() => ranges[0].GetText(context.Config.MaxResponseBytes));
                selection = new(start, selectedText.Length);
            }
        }
        var bounds = Property(element, AutomationElement.BoundingRectangleProperty) is System.Windows.Rect rectangle && !rectangle.IsEmpty
            ? ((double, double, double, double)?)(rectangle.X, rectangle.Y, rectangle.Width, rectangle.Height) : null;
        var expanded = Property(element, ExpandCollapsePattern.ExpandCollapseStateProperty) is ExpandCollapseState state
            ? state == ExpandCollapseState.Expanded ? true : state == ExpandCollapseState.Collapsed ? false : (bool?)null : null;
        return new()
        {
            ControlType = ControlTypeName(type), Name = Text(element, AutomationElement.NameProperty), HelpText = Text(element, AutomationElement.HelpTextProperty),
            AutomationId = Text(element, AutomationElement.AutomationIdProperty),
            Value = value, HasValue = hasValue, ValueWritable = writable,
            Enabled = Property(element, AutomationElement.IsEnabledProperty) as bool?, Focused = Property(element, AutomationElement.HasKeyboardFocusProperty) as bool?,
            Selected = Property(element, SelectionItemPattern.IsSelectedProperty) as bool?, Expanded = expanded,
            HasSelection = hasSelection, Selection = selection, SelectedText = selectedText, SelectionWritable = selectionWritable,
            Patterns = patterns.Select(pattern => pattern.Name).ToArray(), Bounds = bounds,
        };
    }

    private static string ControlTypeName(ControlType? type)
    {
        if (type == ControlType.Edit) return nameof(ControlType.Edit);
        if (type == ControlType.Document) return nameof(ControlType.Document);
        if (type == ControlType.Button) return nameof(ControlType.Button);
        if (type == ControlType.CheckBox) return nameof(ControlType.CheckBox);
        if (type == ControlType.RadioButton) return nameof(ControlType.RadioButton);
        if (type == ControlType.Text) return nameof(ControlType.Text);
        if (type == ControlType.Window) return nameof(ControlType.Window);
        if (type == ControlType.MenuBar) return nameof(ControlType.MenuBar);
        if (type == ControlType.Menu) return nameof(ControlType.Menu);
        if (type == ControlType.MenuItem) return nameof(ControlType.MenuItem);
        if (type == ControlType.ComboBox) return nameof(ControlType.ComboBox);
        if (type == ControlType.List) return nameof(ControlType.List);
        if (type == ControlType.ListItem) return nameof(ControlType.ListItem);
        if (type == ControlType.Tree) return nameof(ControlType.Tree);
        if (type == ControlType.TreeItem) return nameof(ControlType.TreeItem);
        if (type == ControlType.Tab) return nameof(ControlType.Tab);
        if (type == ControlType.TabItem) return nameof(ControlType.TabItem);
        if (type == ControlType.Slider) return nameof(ControlType.Slider);
        if (type == ControlType.Spinner) return nameof(ControlType.Spinner);
        if (type == ControlType.ScrollBar) return nameof(ControlType.ScrollBar);
        if (type == ControlType.Image) return nameof(ControlType.Image);
        if (type == ControlType.Hyperlink) return nameof(ControlType.Hyperlink);
        if (type == ControlType.Table) return nameof(ControlType.Table);
        if (type == ControlType.DataGrid) return nameof(ControlType.DataGrid);
        if (type == ControlType.Group) return nameof(ControlType.Group);
        return "Other";
    }

    internal static ElementReference Element(AppState app, WindowState window, string snapshotId, string elementId,
        RequestContext context)
    {
        window.Geometry(app, context);
        if (app.Snapshots.TryGetValue(window.Id, out var snapshot) && snapshot.Id == snapshotId
            && snapshot.Windows.Length == 1 && snapshot.Windows[0].Id == window.Id)
        {
            if (!snapshot.Elements.TryGetValue(elementId, out var element)) throw new NativeFailure("INVALID_ELEMENT", "Use an elementId from this snapshot");
            if (element.Window.Id != window.Id)
                throw new NativeFailure("STALE_SNAPSHOT", "The element belongs to another window; read fresh AX state");
            return element;
        }
        foreach (var candidate in app.Snapshots.Values)
        {
            if (candidate.Id != snapshotId || candidate.Windows.Length == 0
                || !candidate.Windows.Any(item => item.Id == window.Id)) continue;
            if (!candidate.Elements.TryGetValue(elementId, out var element)) throw new NativeFailure("INVALID_ELEMENT", "Use an elementId from this snapshot");
            if (element.Window.Id != window.Id)
                throw new NativeFailure("STALE_SNAPSHOT", "The element belongs to another window; read fresh AX state");
            return element;
        }
        throw new NativeFailure("STALE_SNAPSHOT", "Read fresh AX state before using element identifiers");
    }

    internal static void RequireSnapshot(AppState app, string snapshotId, nint windowId)
    {
        foreach (var snapshot in app.Snapshots.Values)
        {
            if (snapshot.Id != snapshotId) continue;
            if (snapshot.Scope == 0)
            {
                if (snapshot.Windows.Any(window => window.Id == windowId)) return;
                continue;
            }
            if (snapshot.Windows.Length == 1 && snapshot.Windows[0].Id == windowId) return;
        }
        throw new NativeFailure("STALE_SNAPSHOT", "Use a fresh observation from this window");
    }

    internal static WindowState? WindowForSnapshot(AppState app, string snapshotId, string? elementId)
    {
        foreach (var snapshot in app.Snapshots.Values)
        {
            if (snapshot.Id != snapshotId) continue;
            if (elementId is null)
            {
                if (snapshot.Windows.Length == 1) return snapshot.Windows[0];
                continue;
            }
            if (!snapshot.Elements.TryGetValue(elementId, out var element)) continue;
            return snapshot.Windows.FirstOrDefault(item => item.Id == element.Window.Id);
        }
        return null;
    }

    internal static Snapshot? FindTreeBaseline(AppState app, nint windowId, string after)
    {
        return app.Snapshots.TryGetValue(windowId, out var snapshot) && snapshot.Id == after && snapshot.Scope == windowId
            && snapshot.Windows.Length == 1 && snapshot.Windows[0].Id == windowId ? snapshot : null;
    }
}
