using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using Agnes.ComputerUse.Protocol;

namespace Agnes.ComputerUse.Execution;

internal sealed record DesktopStamp(string Instance, long ControlEpoch);

internal sealed record StopReceipt(long ControlEpoch, bool Stopped, string Cleanup, bool Isolated, string Outcome, string InFlight);

internal static class DesktopControlFile
{
    internal const string ControlMutexName = @"Local\AGH-CUA-Windows-Control";
    internal const string ExecutionMutexName = @"Local\AGH-CUA-Windows-Execution";
    private const long MaxSafeInteger = 9_007_199_254_740_991;

    internal static string DirectoryPath
    {
        get
        {
            var local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            var root = string.IsNullOrEmpty(local) ? Path.GetTempPath() : local;
            return Path.Combine(root, "AGH", "cua-windows");
        }
    }

    internal static string FilePath => Path.Combine(DirectoryPath, "control.json");

    internal static bool ValidInstance(string? value) => value is { Length: 32 } &&
        value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    internal static string NewInstance() => WindowsWireMethods.Hex(RandomNumberGenerator.GetBytes(16));

    internal static bool TryParseStamp(JsonElement value, out DesktopStamp stamp)
    {
        stamp = null!;
        if (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Count() != 2 ||
            !value.TryGetProperty("instance", out var instance) || instance.ValueKind != JsonValueKind.String ||
            !value.TryGetProperty("controlEpoch", out var epoch) || epoch.ValueKind != JsonValueKind.Number ||
            !epoch.TryGetInt64(out var number) || number < 0 || number > MaxSafeInteger)
            return false;
        var id = instance.GetString();
        if (!ValidInstance(id)) return false;
        stamp = new DesktopStamp(id!, number);
        return true;
    }

    private static DesktopStamp? ReadFile()
    {
        for (var attempt = 0; attempt < 5; attempt++)
        {
            try
            {
                if (!File.Exists(FilePath)) return null;
                byte[] bytes;
                using (var stream = new FileStream(FilePath, FileMode.Open, FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete))
                using (var memory = new MemoryStream())
                {
                    stream.CopyTo(memory);
                    bytes = memory.ToArray();
                }
                var value = Frames.Parse(bytes);
                if (!TryParseStamp(value, out var stamp)) throw new WireRefusal("UNAVAILABLE");
                return stamp;
            }
            catch (IOException) when (attempt < 4)
            {
                Thread.Sleep(2);
            }
            catch (UnauthorizedAccessException) when (attempt < 4)
            {
                Thread.Sleep(2);
            }
        }
        throw new WireRefusal("UNAVAILABLE");
    }

    private static void WriteFile(DesktopStamp stamp)
    {
        System.IO.Directory.CreateDirectory(DirectoryPath);
        var bytes = JsonSerializer.SerializeToUtf8Bytes(stamp, WireJson.Options);
        var temp = FilePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temp, bytes);
            for (var attempt = 0; ; attempt++)
            {
                try
                {
                    File.Move(temp, FilePath, overwrite: true);
                    return;
                }
                catch (IOException) when (attempt < 10)
                {
                    Thread.Sleep(5);
                }
            }
        }
        finally
        {
            try { if (File.Exists(temp)) File.Delete(temp); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    private static bool Acquire(Mutex mutex, int timeoutMs)
    {
        try { return mutex.WaitOne(timeoutMs); }
        catch (AbandonedMutexException) { return true; }
    }

    private static void Release(Mutex mutex)
    {
        try { mutex.ReleaseMutex(); }
        catch (ApplicationException) { }
    }

    internal static DesktopStamp EnsureStamp()
    {
        using var mutex = new Mutex(false, ControlMutexName);
        if (!Acquire(mutex, 2000)) throw new WireRefusal("RESOURCE_BUSY");
        try
        {
            var stamp = ReadFile();
            if (stamp != null) return stamp;
            stamp = new DesktopStamp(NewInstance(), 0);
            WriteFile(stamp);
            return stamp;
        }
        finally { Release(mutex); }
    }

    internal static DesktopStamp IncrementEpoch()
    {
        using var mutex = new Mutex(false, ControlMutexName);
        if (!Acquire(mutex, 2000)) throw new WireRefusal("RESOURCE_BUSY");
        try
        {
            var current = ReadFile() ?? new DesktopStamp(NewInstance(), 0);
            if (current.ControlEpoch >= MaxSafeInteger) throw new WireRefusal("UNAVAILABLE");
            var next = current with { ControlEpoch = current.ControlEpoch + 1 };
            WriteFile(next);
            return next;
        }
        finally { Release(mutex); }
    }

    internal static bool Current(DesktopStamp expected)
    {
        try
        {
            var stamp = ReadFile();
            return stamp != null && stamp.Instance == expected.Instance &&
                stamp.ControlEpoch == expected.ControlEpoch;
        }
        catch (Exception error) when (error is WireRefusal or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    internal static StopReceipt StopAll()
    {
        var next = IncrementEpoch();
        using var execution = new Mutex(false, ExecutionMutexName);
        var acquired = false;
        var deadline = Environment.TickCount64 + 700;
        while (true)
        {
            try
            {
                if (execution.WaitOne(0))
                {
                    acquired = true;
                    break;
                }
            }
            catch (AbandonedMutexException)
            {
                acquired = true;
                break;
            }
            if (Environment.TickCount64 >= deadline) break;
            Thread.Sleep(10);
        }
        if (acquired)
        {
            try { execution.ReleaseMutex(); }
            catch (ApplicationException) { }
        }
        return new StopReceipt(next.ControlEpoch, true, acquired ? "clear" : "unknown", !acquired, "unknown", "unknown");
    }

    internal static string Serialize(DesktopStamp stamp) =>
        System.Text.Encoding.UTF8.GetString(JsonSerializer.SerializeToUtf8Bytes(stamp, WireJson.Options));

    internal static string Serialize(StopReceipt receipt) =>
        System.Text.Encoding.UTF8.GetString(JsonSerializer.SerializeToUtf8Bytes(receipt, WireJson.Options));
}
