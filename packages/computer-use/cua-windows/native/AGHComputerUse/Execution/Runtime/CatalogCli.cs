using System.Globalization;
using System.Text;
using System.Text.Json;

namespace Agnes.ComputerUse.Execution;

internal static class CatalogCli
{
    internal static int Run(string method)
    {
        try
        {
            var listApps = method == "listApps";
            string? query = null;
            if (!listApps)
            {
                using var input = Console.OpenStandardInput();
                var buffer = new byte[4097];
                var total = 0;
                while (total < buffer.Length)
                {
                    var read = input.Read(buffer, total, buffer.Length - total);
                    if (read <= 0) break;
                    total += read;
                }
                if (total > 4096) return 77;
                string text;
                try { text = new UTF8Encoding(false, true).GetString(buffer, 0, total); }
                catch (DecoderFallbackException) { return 77; }
                if (text.Length > 0) query = text;
            }
            var rows = OnSta(() => Collect(listApps, query));
            var bytes = JsonSerializer.SerializeToUtf8Bytes(rows, WireJson.Options);
            using var output = Console.OpenStandardOutput();
            output.Write(bytes);
            output.Flush();
            return 0;
        }
        catch (Exception error)
        {
            NativeLog.Report("CATALOG_FAILED", error);
            return 77;
        }
    }

    private static T OnSta<T>(Func<T> work)
    {
        T result = default!;
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try { result = work(); }
            catch (Exception error) { failure = error; }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        if (failure != null) throw failure;
        return result;
    }

    private static bool Matches(string query, InstalledApplication app)
    {
        var pathQuery = query.IndexOfAny(['\\', '/', ':']) >= 0;
        var executable = app.Executable;
        var file = executable?[(executable.LastIndexOf('\\') + 1)..];
        if (pathQuery)
        {
            if (executable == null || !query.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                return false;
            return string.Equals(executable, query, StringComparison.OrdinalIgnoreCase);
        }
        return app.Name.Contains(query, StringComparison.OrdinalIgnoreCase) ||
            app.AppId.Contains(query, StringComparison.OrdinalIgnoreCase) ||
            file?.Contains(query, StringComparison.OrdinalIgnoreCase) == true;
    }

    private static List<Dictionary<string, object?>> Collect(bool runningOnly, string? query)
    {
        using var discovery = new ApplicationDiscovery(CancellationToken.None);
        var snapshot = discovery.Capture(!runningOnly, CancellationToken.None);
        var catalog = snapshot.Catalog;
        var rows = new List<Dictionary<string, object?>>();
        var runningApps = new HashSet<string>(StringComparer.Ordinal);
        var runningIdentities = new HashSet<string>(StringComparer.Ordinal);
        var runningPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in catalog.Running)
        {
            var app = row.App;
            var identity = WindowsWireMethods.Sha256Hex(app.Identity);
            var binding = WindowsWireMethods.Sha256Hex(
                FormattableString.Invariant($"{app.Identity}|{row.Process.Pid}|{row.Process.Created}"));
            runningApps.Add(app.AppId);
            runningIdentities.Add(identity);
            var executable = InstalledApplication.IsExecutable(row.Image.Path);
            if (executable) runningPaths.Add(row.Image.Path);
            var entry = new Dictionary<string, object?>
            {
                ["name"] = app.Name,
                ["bundle"] = app.AppId,
                ["identity"] = identity,
                ["binding"] = binding,
                ["running"] = true,
                ["strong"] = true,
                ["pid"] = row.Process.Pid,
            };
            if (executable) entry["path"] = row.Image.Path;
            rows.Add(entry);
        }
        if (!runningOnly)
        {
            var installed = catalog.Find("", CancellationToken.None);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (app, isRunning) in installed)
            {
                if (isRunning || !app.HasTarget) continue;
                if (runningApps.Contains(app.AppId)) continue;
                var identity = WindowsWireMethods.Sha256Hex(app.Identity);
                if (runningIdentities.Contains(identity) || seen.Contains(identity)) continue;
                if (app.Executable != null && runningPaths.Contains(app.Executable)) continue;
                if (query != null && !Matches(query, app)) continue;
                seen.Add(identity);
                var binding = WindowsWireMethods.Sha256Hex($"{app.Identity}|0|0");
                var entry = new Dictionary<string, object?>
                {
                    ["name"] = app.Name,
                    ["bundle"] = app.AppId,
                    ["identity"] = identity,
                    ["binding"] = binding,
                    ["running"] = false,
                    ["strong"] = true,
                };
                if (app.Executable != null && InstalledApplication.IsExecutable(app.Executable))
                    entry["path"] = app.Executable;
                rows.Add(entry);
            }
        }
        return rows
            .OrderByDescending(row => (bool)row["running"]!)
            .ThenBy(row => (string)row["name"]!, StringComparer.OrdinalIgnoreCase)
            .ThenBy(row => (string)row["bundle"]!, StringComparer.Ordinal)
            .ThenBy(row => (string)row["identity"]!, StringComparer.Ordinal)
            .ThenBy(row => (string)row["binding"]!, StringComparer.Ordinal)
            .ToList();
    }
}
