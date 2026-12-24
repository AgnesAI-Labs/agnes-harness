using System;

namespace Agnes.ComputerUse;

internal static class SelfTests
{
    internal static void Run()
    {
        var observed = new WindowIdentity(47, 23, 141, 2);
        if (!observed.StillOwns(observed) ||
            observed.StillOwns(observed with { Created = 150 }) ||
            observed.StillOwns(observed with { Session = 3 }) ||
            observed.StillOwns(observed with { Pid = 24 }) ||
            observed.StillOwns(observed with { Handle = 48 }) ||
            default(WindowIdentity).StillOwns(default))
            throw new InvalidOperationException("Window identity reuse");
    }
}
