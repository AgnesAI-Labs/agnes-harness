using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Agnes.ComputerUse;

internal sealed record ExecutableIdentity(string Path, string FileId)
{
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WrittenLow, WrittenHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint size, uint flags);
    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);

    // Only open paths obtained from Windows. A query never reaches the filesystem.
    internal static ExecutableIdentity Read(string path)
    {
        if (!InstalledApplication.IsExecutable(path)) throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
        try
        {
            using var file = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            var buffer = new StringBuilder(32768);
            var length = GetFinalPathNameByHandleW(file, buffer, (uint)buffer.Capacity, 0);
            if (length == 0 || length >= buffer.Capacity || !GetFileInformationByHandle(file, out var info) ||
                (info.Attributes & 0x10) != 0 || (info.IndexHigh | info.IndexLow) == 0)
                throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
            var final = buffer.ToString();
            if (!final.StartsWith(@"\\?\", StringComparison.Ordinal) || !InstalledApplication.IsExecutable(final[4..]))
                throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
            var id = $"{info.Volume:X8}:{info.IndexHigh:X8}{info.IndexLow:X8}:{info.CreatedHigh:X8}{info.CreatedLow:X8}" +
                $":{info.WrittenHigh:X8}{info.WrittenLow:X8}:{info.SizeHigh:X8}{info.SizeLow:X8}";
            return new ExecutableIdentity(final[4..], id);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
        }
    }
}

internal sealed record ProcessIdentity(ProcessInstance Instance, string? AppId, string? PackageFullName,
    ExecutableIdentity Image)
{
    [DllImport("kernel32.dll")]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    private static extern int GetProcessId(SafeProcessHandle process);
    [DllImport("kernel32.dll")]
    private static extern bool ProcessIdToSessionId(int pid, out int session);
    [DllImport("kernel32.dll")]
    private static extern bool GetProcessTimes(SafeProcessHandle process, out long created,
        out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(SafeProcessHandle process, uint milliseconds);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool QueryFullProcessImageNameW(SafeProcessHandle process, uint flags,
        StringBuilder path, ref uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetApplicationUserModelId(SafeProcessHandle process, ref uint length, StringBuilder id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetPackageFullName(SafeProcessHandle process, ref uint length, StringBuilder name);

    internal static ProcessIdentity Read(WindowIdentity owner, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION. Never retry with broader access.
        using var process = OpenProcess(0x101000, false, owner.Pid);
        var identity = Read(process, cancel);
        if (!identity.Owns(owner)) throw new InvalidDataException("STALE_TARGET");
        return identity;
    }

    internal bool Owns(WindowIdentity owner) => owner.StillOwns(owner) &&
        Instance == new ProcessInstance(owner.Session, owner.Pid, owner.Created);

    // A caller holding a process returned by Shell retains ownership of its handle.
    internal static ProcessIdentity Read(SafeProcessHandle process, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        if (process.IsInvalid || process.IsClosed || WaitForSingleObject(process, 0) != 0x102)
            throw new InvalidDataException("STALE_TARGET");
        var pid = GetProcessId(process);
        if (pid <= 0 || !ProcessIdToSessionId(pid, out var session) || session <= 0 ||
            !GetProcessTimes(process, out var created, out _, out _, out _) || created <= 0)
            throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");

        var appId = ReadName(process, GetApplicationUserModelId, 15703); // APPMODEL_ERROR_NO_APPLICATION
        var package = ReadName(process, GetPackageFullName, 15700); // APPMODEL_ERROR_NO_PACKAGE
        var path = new StringBuilder(32768);
        uint size = (uint)path.Capacity;
        if (!QueryFullProcessImageNameW(process, 0, path, ref size) || size == 0 || size != path.Length)
            throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
        cancel.ThrowIfCancellationRequested();
        var image = ExecutableIdentity.Read(path.ToString());
        cancel.ThrowIfCancellationRequested();
        if (WaitForSingleObject(process, 0) != 0x102) throw new InvalidDataException("STALE_TARGET");
        return new ProcessIdentity(new ProcessInstance(session, pid, DateTime.FromFileTimeUtc(created).Ticks),
            appId, package, image);
    }

    private delegate int ReadIdentity(SafeProcessHandle process, ref uint length, StringBuilder buffer);

    private static string? ReadName(SafeProcessHandle process, ReadIdentity read, int absent)
    {
        var buffer = new StringBuilder(512);
        uint length = (uint)buffer.Capacity;
        var status = read(process, ref length, buffer);
        if (status == absent) return null;
        if (status != 0 || length != buffer.Length + 1 || string.IsNullOrWhiteSpace(buffer.ToString()))
            throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
        return buffer.ToString();
    }
}
