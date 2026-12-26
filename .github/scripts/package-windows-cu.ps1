$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$env:AGH_CU_BUILD = 'windows-release'
$env:AGH_CU_MANIFEST_KEY = Join-Path $env:RUNNER_TEMP 'manifest.pem'
$env:AGH_CU_PUBLIC_KEY = Join-Path $env:RUNNER_TEMP 'manifest.pub'
$pfx = Join-Path $env:RUNNER_TEMP 'sign.pfx'
$dist = Join-Path $PWD 'packages/desktop/dist'
$setup = Join-Path $dist 'Agnes-Harness-CU-windows-x64-setup.exe'
$destination = Join-Path $env:RUNNER_TEMP 'Installed AGH'
$certificate = $null
try {
    if ($env:AGH_CU_EPHEMERAL -eq 'true') {
        $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Agnes CI Test' -CertStoreLocation Cert:\CurrentUser\My
        node -e "require('fs').writeFileSync(process.env.AGH_CU_MANIFEST_KEY,require('crypto').generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}))"
    } else {
        if (!$env:CU_MANIFEST -or !$env:CU_PFX -or !$env:CU_PASSWORD) { throw 'Missing Windows release credentials' }
        [IO.File]::WriteAllBytes($env:AGH_CU_MANIFEST_KEY, [Convert]::FromBase64String($env:CU_MANIFEST))
        [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:CU_PFX))
        $password = ConvertTo-SecureString $env:CU_PASSWORD -AsPlainText -Force
        $certificate = Import-PfxCertificate -FilePath $pfx -Password $password -CertStoreLocation Cert:\CurrentUser\My
        Remove-Item -LiteralPath $pfx
    }
    $env:CU_MANIFEST = $env:CU_PFX = $env:CU_PASSWORD = $null
    if (!$certificate.HasPrivateKey) { throw 'No signing key' }
    $env:AGH_CU_WINDOWS_IDENTITY = $certificate.Thumbprint
    node -e "const fs=require('fs'); fs.writeFileSync(process.env.AGH_CU_PUBLIC_KEY,require('crypto').createPublicKey(fs.readFileSync(process.env.AGH_CU_MANIFEST_KEY)).export({type:'spki',format:'pem'}))"
    Get-Command signtool.exe
    node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop
    node tools/toolchain/run.mjs --filter @agnes/desktop package
    $bundle = Join-Path $dist 'bundles/Agnes Harness-win32-x64'
    signtool.exe sign /sha1 $certificate.Thumbprint /fd SHA256 "$bundle/Agnes Harness.exe" "$bundle/resources/runtime/native/bin/win32-x64/agh-cua-animator.exe"
    & "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe" packages/desktop/scripts/windows-cu.iss
    signtool.exe sign /sha1 $certificate.Thumbprint /fd SHA256 $setup
    $hash = (Get-FileHash $setup -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$setup.sha256", "$hash  $(Split-Path $setup -Leaf)`n")
} finally {
    Remove-Item -LiteralPath $pfx, $env:AGH_CU_MANIFEST_KEY, $env:AGH_CU_PUBLIC_KEY -ErrorAction SilentlyContinue
    if ($certificate) { Remove-Item -LiteralPath $certificate.PSPath -DeleteKey }
}
$result = Start-Process -FilePath $setup -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',"/DIR=`"$destination`"" -Wait -PassThru
if ($result.ExitCode -ne 0) { throw 'Windows setup failed' }
