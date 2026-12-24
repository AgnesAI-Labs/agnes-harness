using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Threading;

namespace Agnes.ComputerUse;

// All Shell interfaces stay on the caller's STA. Only copied values leave this class.
[SupportedOSPlatform("windows")]
internal static class AppsFolder
{
    private static readonly Guid EnumItems = new("94f60519-2850-4924-aa5a-d15e84868039");
    private static readonly Guid PropertyStore = new("0384e1a4-1523-439c-a4c8-ab911052f586");
    private static readonly PropertyKey AppId = new("9f4c2855-9f79-4b39-a8d0-e1d42de1d5f3", 5);
    private static readonly PropertyKey LinkTarget = new("b9b4b3fc-2b51-4a42-b5d8-324146afcf25", 2);

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private readonly struct PropertyKey(string format, uint id)
    {
        public readonly Guid Format = new(format);
        public readonly uint Id = id;
    }

    // PROPVARIANT includes a counted pointer union. The supported Helper is win-x64.
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PropertyValue
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public nint Pointer;
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        [PreserveSig] int BindToHandler(nint context, in Guid handler, in Guid iid,
            [MarshalAs(UnmanagedType.IUnknown)] out object result);
        [PreserveSig] int GetParent(out IShellItem parent);
        [PreserveSig] int GetDisplayName(uint format, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    [ComImport, Guid("70629033-e363-4a28-a567-0db78006e6d7"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IEnumShellItems
    {
        [PreserveSig] int Next(uint count, out IShellItem? item, out uint fetched);
    }

    [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int GetValue(in PropertyKey key, out PropertyValue value);
    }

    [DllImport("shell32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(string name, nint context, in Guid iid, out IShellItem item);
    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int SHGetPropertyStoreForWindow(nint window, in Guid iid, out IPropertyStore store);
    [DllImport("propsys.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int PSGetPropertyKeyFromName(string name, out PropertyKey key);
    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int PropVariantClear(ref PropertyValue value);

    private static string? ReadString(IPropertyStore store, PropertyKey key)
    {
        var status = store.GetValue(key, out var value);
        try
        {
            if (status != 0) throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
            return (VarEnum)value.Type switch
            {
                VarEnum.VT_EMPTY => null,
                VarEnum.VT_LPWSTR when value.Pointer != 0 => Marshal.PtrToStringUni(value.Pointer),
                VarEnum.VT_BSTR when value.Pointer != 0 => Marshal.PtrToStringBSTR(value.Pointer),
                _ => throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE")
            };
        }
        finally { PropVariantClear(ref value); }
    }

    internal static string? WindowAppId(nint handle)
    {
        if (SHGetPropertyStoreForWindow(handle, typeof(IPropertyStore).GUID, out var store) != 0 || store == null)
            throw new InvalidDataException("APP_IDENTITY_UNAVAILABLE");
        try { return ReadString(store, AppId); }
        finally { Marshal.ReleaseComObject(store); }
    }

    private static T Bind<T>(IShellItem item, Guid handler) where T : class
    {
        if (item.BindToHandler(0, handler, typeof(T).GUID, out var result) != 0 || result == null)
            throw new InvalidDataException("APP_DISCOVERY_FAILED");
        if (result is T typed) return typed;
        Marshal.ReleaseComObject(result);
        throw new InvalidDataException("APP_DISCOVERY_FAILED");
    }

    internal static IReadOnlyList<InstalledApplication> Read(CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
            throw new InvalidOperationException("STA_REQUIRED");
        if (SHCreateItemFromParsingName("shell:AppsFolder", 0, typeof(IShellItem).GUID, out var folder) != 0 ||
            folder == null) throw new InvalidDataException("APP_DISCOVERY_FAILED");
        try
        {
            var items = Bind<IEnumShellItems>(folder, EnumItems);
            try { return Enumerate(items, cancel); }
            finally { Marshal.ReleaseComObject(items); }
        }
        finally { Marshal.ReleaseComObject(folder); }
    }

    private static IReadOnlyList<InstalledApplication> Enumerate(IEnumShellItems items, CancellationToken cancel)
    {
        var applications = new List<InstalledApplication>();
        var hasPackageKey = PSGetPropertyKeyFromName("System.AppUserModel.PackageFullName", out var packageKey) == 0;
        while (true)
        {
            cancel.ThrowIfCancellationRequested();
            var status = items.Next(1, out var item, out var fetched);
            try
            {
                cancel.ThrowIfCancellationRequested();
                // Only S_FALSE with no element is EOF. A failed Next must discard the partial catalog.
                if (status == 1 && fetched == 0 && item == null) return applications;
                if (status != 0 || fetched != 1 || item == null) throw new InvalidDataException("APP_DISCOVERY_FAILED");
                var store = Bind<IPropertyStore>(item, PropertyStore);
                try
                {
                    var id = ReadString(store, AppId);
                    if (string.IsNullOrWhiteSpace(id)) continue;
                    if (item.GetDisplayName(0, out var name) != 0) throw new InvalidDataException("APP_DISCOVERY_FAILED");
                    var package = hasPackageKey ? ReadString(store, packageKey) : null;
                    var path = package == null ? ReadString(store, LinkTarget) : null;
                    cancel.ThrowIfCancellationRequested();
                    var image = path != null && InstalledApplication.IsExecutable(path) ? ExecutableIdentity.Read(path) : null;
                    applications.Add(ApplicationDiscovery.Registration(id, name, package, image));
                }
                finally { Marshal.ReleaseComObject(store); }
            }
            finally { if (item != null) Marshal.ReleaseComObject(item); }
        }
    }
}
