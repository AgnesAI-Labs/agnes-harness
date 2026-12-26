using System;
using System.Text.Json;
using System.Threading;

namespace Agnes.ComputerUse;

internal static class Program
{
    [MTAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args is ["--self-test"])
            {
                SelfTests.Run();
                Console.WriteLine("agh-cu-v2");
                return 0;
            }
            if (args is ["--probe"])
            {
                var available = DesktopIdentity.IsDefaultInputDesktop();
                Console.WriteLine(JsonSerializer.Serialize(new
                {
                    interactive = available, backend = "uia", input = false, capture = false
                }));
                return 0;
            }
            if (args is ["--capability-status", var sha])
                return Execution.ProtocolRuntime.CapabilityStatus(sha);
            if (args is ["--launch", "--capability-status", var legacySha])
                return Execution.ProtocolRuntime.CapabilityStatus(legacySha);
            if (args is ["--desktop-catalog", _, var method])
                return Execution.CatalogCli.Run(method);
            if (args is ["--control-epoch"])
                return Execution.ProtocolRuntime.PrintControlEpoch();
            if (args is ["--stop-all"])
                return Execution.ProtocolRuntime.PrintStopAll();
            if (args is ["--launch", var exeSha, var pipeName])
                return Execution.ProtocolRuntime.Launch(exeSha, pipeName);
            // Refuse all command input until authenticated by the private launcher.
            return 77;
        }
        catch (Exception error)
        {
            Execution.NativeLog.Report("NATIVE_FATAL", error);
            return 77;
        }
    }
}
