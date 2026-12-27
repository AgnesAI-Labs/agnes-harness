using System;

namespace Agnes.ComputerUse;

internal static class SelfTests
{
    internal static void Run()
    {
        var observed = new WindowIdentity(47, 23, 141, 2, 71, "Default", new(), new());
        if (!observed.StillOwns(observed) ||
            observed.StillOwns(observed with { Created = 150 }) ||
            observed.StillOwns(observed with { Session = 3 }) ||
            observed.StillOwns(observed with { Pid = 24 }) ||
            observed.StillOwns(observed with { Handle = 48 }) ||
            observed.StillOwns(observed with { Thread = 72 }) ||
            observed.StillOwns(observed with { Desktop = "Other" }) ||
            default(WindowIdentity).StillOwns(default))
            throw new InvalidOperationException("Window identity reuse");

        foreach (var bad in new[] { observed with { Thread = 0 }, observed with { Desktop = "" },
            observed with { Desktop = "Other" }, observed with { Created = 0 } })
            if (bad.StillOwns(bad)) throw new InvalidOperationException("Unverified desktop");

        var window = new DesktopWindow(observed, "Same", "Document", 0, -4, 8, 100, 110, true, false, false);
        if (!window.Selectable || !window.OnScreen) throw new InvalidOperationException("Missing window");
        foreach (var bad in new[] { window with { ClassName = "Windows.UI.Core.CoreWindow" },
            window with { ExtendedStyle = 0x80 }, window with { Width = 0 },
            window with { Height = -1 }, window with { Visible = false } })
            if (bad.Selectable) throw new InvalidOperationException("Ineligible window");
        foreach (var parked in new[] { window with { Minimized = true }, window with { Cloaked = true } })
            if (parked.OnScreen) throw new InvalidOperationException("Offscreen window");
        var hidden = window with { Visible = false };
        if (!hidden.Listed(observed) || hidden.OnScreen || hidden.Listed(null) ||
            hidden.Listed(observed with { Created = 150 }) ||
            (hidden with { ExtendedStyle = 0x80 }).Listed(observed))
            throw new InvalidOperationException("Hidden window escaped its original binding");
        if (new WindowInventory(new[] { window }, 1, 0, observed.DesktopGeneration).Complete ||
            new WindowInventory(Array.Empty<DesktopWindow>(), 0, 1, observed.DesktopGeneration).Complete)
            throw new InvalidOperationException("Incomplete window set");
        try
        {
            DesktopIdentity.Discover(new System.Threading.CancellationToken(true));
            throw new InvalidOperationException("Cancelled discovery");
        }
        catch (OperationCanceledException) { return; }
    }
}
