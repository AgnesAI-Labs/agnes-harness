namespace Agnes.ComputerUse.Execution;

internal static class NativeLog
{
    internal static void Report(string code, Exception error)
    {
        try { Console.Error.WriteLine($"NATIVE_DIAGNOSTIC {code}: {error.GetType().Name}: {error.Message}"); }
        catch (Exception diagnosticError) { _ = diagnosticError; }
    }
}
