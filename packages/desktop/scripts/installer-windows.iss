#ifndef AppVersion
  #define AppVersion "0.1.1"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\bundles\Agnes Harness-win32-x64"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist\installers"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "Agnes-Harness-windows-x64-setup"
#endif

#ifndef ShortcutIcon
  #error "Build with installer-windows.mjs to supply the shortcut icon"
#endif
#define ShortcutIconName ExtractFileName(ShortcutIcon)

[Setup]
AppId={{B2F69C8E-5D9F-4C6B-9E71-8A4C6B8D3F12}
AppName=Agnes Harness
AppVersion={#AppVersion}
AppVerName=Agnes Harness {#AppVersion}
AppPublisher=AgnesAI Labs
AppPublisherURL=https://github.com/AgnesAI-Labs/agnes-harness
AppSupportURL=https://github.com/AgnesAI-Labs/agnes-harness/issues
AppUpdatesURL=https://github.com/AgnesAI-Labs/agnes-harness/releases
DefaultDirName={localappdata}\Programs\Agnes Harness
DefaultGroupName=Agnes Harness
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
CloseApplications=force
RestartApplications=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
UninstallDisplayIcon={app}\Agnes Harness.exe

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#ShortcutIcon}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Agnes Harness"; Filename: "{app}\Agnes Harness.exe"; IconFilename: "{app}\{#ShortcutIconName}"
Name: "{autodesktop}\Agnes Harness"; Filename: "{app}\Agnes Harness.exe"; IconFilename: "{app}\{#ShortcutIconName}"; Tasks: desktopicon

[Run]
Filename: "{app}\Agnes Harness.exe"; Description: "{cm:LaunchProgram,Agnes Harness}"; Flags: nowait postinstall skipifsilent
Filename: "{app}\Agnes Harness.exe"; Flags: nowait skipifnotsilent; Check: ShouldRestartSilent

[Code]
function ShouldRestartSilent: Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
  begin
    if CompareText(ParamStr(I), '/RESTARTAPP') = 0 then
    begin
      Result := True;
      Exit;
    end;
  end;
end;
