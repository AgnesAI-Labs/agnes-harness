# Sign the self-contained helper before the CLI and worker pin its digest.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$env:AGH_CU_BUILD = 'windows-release'
if (!(Get-Command signtool.exe -ErrorAction SilentlyContinue)) {
    $sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
        Sort-Object FullName -Descending | Select-Object -First 1
    if (!$sdk) { throw 'Install the Windows SDK code signing tools' }
    $env:PATH = "$($sdk.DirectoryName);$env:PATH"
}
$certificate = $null
$keys = $null
try {
    if (!$env:AGH_CU_WINDOWS_IDENTITY -and !$env:AGH_CU_MANIFEST_KEY -and !$env:AGH_CU_PUBLIC_KEY) {
        $keys = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
        $env:AGH_CU_MANIFEST_KEY = Join-Path $keys.FullName 'manifest.pem'
        $env:AGH_CU_PUBLIC_KEY = Join-Path $keys.FullName 'manifest.pub'
        $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Agnes Harness Local Desktop' -CertStoreLocation Cert:\CurrentUser\My
        $env:AGH_CU_WINDOWS_IDENTITY = $certificate.Thumbprint
        node -e "const fs=require('fs'), pair=require('crypto').generateKeyPairSync('ed25519'); fs.writeFileSync(process.env.AGH_CU_MANIFEST_KEY,pair.privateKey.export({format:'pem',type:'pkcs8'})); fs.writeFileSync(process.env.AGH_CU_PUBLIC_KEY,pair.publicKey.export({format:'pem',type:'spki'}))"
        if ($LASTEXITCODE) { throw 'Cannot generate manifest keys' }
    }
    $buildArgs = @('--distribution', 'desktop', '--output-dir', $env:AGH_CU_DESKTOP_RUNTIME)
    if ($env:AGH_CU_DESKTOP_VERSION) { $buildArgs += @('--version', $env:AGH_CU_DESKTOP_VERSION) }
    node tools/toolchain/run.mjs --filter @agnes/cli build:local @buildArgs
    if ($LASTEXITCODE) { throw 'Failed to build the Desktop runtime' }
    node packages/desktop/scripts/package.mjs
    if ($LASTEXITCODE) { throw 'Failed to package Desktop' }
} finally {
    if ($certificate) { Remove-Item -LiteralPath $certificate.PSPath -DeleteKey }
    if ($keys) { Remove-Item -LiteralPath $keys.FullName -Recurse -Force }
}
