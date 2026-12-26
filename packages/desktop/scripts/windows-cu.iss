#define BundleDir SourcePath + "..\dist\bundles\Agnes Harness-win32-x64"
[Setup]
AppId=com.agnesai.harness.desktop
AppName=Agnes Harness
AppVersion={#GetFileVersion(BundleDir + "\Agnes Harness.exe")}
DefaultDirName={localappdata}\Programs\Agnes Harness
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\Agnes Harness.exe
OutputDir=..\dist
OutputBaseFilename=Agnes-Harness-CU-windows-x64-setup
Compression=lzma2
SolidCompression=yes
[Files]
Source: "{#BundleDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{userprograms}\Agnes Harness"; Filename: "{app}\Agnes Harness.exe"
