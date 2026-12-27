// The MTA owns the unsubscription after its connection closes.
namespace Agnes.ComputerUse.Execution;

internal static class NotificationCleanup
{
    internal static async Task ObserveRemovalAsync(Task removal, Action<Exception> report)
    {
        try { await removal; }
        catch (Exception error) { report(error); }
    }
}
