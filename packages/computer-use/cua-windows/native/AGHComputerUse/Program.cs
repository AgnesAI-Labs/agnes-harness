using System;
using System.Text.Json;
using System.Threading;

namespace Agnes.ComputerUse;

internal static class Program
{
    [MTAThread]
    private static int Main(string[] args)
    {
        if (args is ["--self-test"])
        {
            SelfTests.Run();
            Console.WriteLine("agh-cu-v1");
            return 0;
        }
        if (args is ["--probe"])
        {
            var available = DesktopIdentity.IsDefaultInputDesktop();
            Console.WriteLine(JsonSerializer.Serialize(new {
                interactive = available, backend = "uia", input = false, capture = false
            }));
            return 0;
        }
        // Refuse all command input until authenticated by the private launcher.
        return 77;
    }
}
