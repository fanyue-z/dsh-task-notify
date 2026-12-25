$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$dotnet = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $dotnet 'csc.exe'
$out = Join-Path (Split-Path -Parent $here) 'lib\desktop'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$stage = Join-Path $here 'obj'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$tmp = Join-Path $stage ("DshNotifyHelper." + $PID + ".exe")
$dest = Join-Path $out 'DshNotifyHelper.exe'
if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
& $csc /nologo /target:winexe /optimize+ /platform:anycpu `
  "/win32manifest:$here\app.manifest" `
  "/out:$tmp" `
  "/r:$dotnet\WPF\PresentationFramework.dll" `
  "/r:$dotnet\WPF\PresentationCore.dll" `
  "/r:$dotnet\WPF\WindowsBase.dll" `
  "/r:$dotnet\System.Xaml.dll" `
  "/r:$dotnet\System.Web.Extensions.dll" `
  "$here\DshNotifyHelper.cs"
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit $LASTEXITCODE" }
if (-not (Test-Path -LiteralPath $tmp)) { throw "csc produced no output" }
# The helper may be running from the destination while DSH is open. Windows
# permits renaming a running image but not overwriting it, so publish by
# moving the previous image aside and then moving the fresh build into place.
if (Test-Path -LiteralPath $dest) {
  $old = Join-Path $stage ("DshNotifyHelper.previous." + (Get-Date -Format 'yyyyMMddHHmmssfff') + ".exe")
  try {
    Move-Item -LiteralPath $dest -Destination $old -Force
  } catch {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw "cannot replace $dest (is it in use?): $($_.Exception.Message)"
  }
  try {
    Move-Item -LiteralPath $tmp -Destination $dest -Force
  } catch {
    if (-not (Test-Path -LiteralPath $dest)) { try { Move-Item -LiteralPath $old -Destination $dest -Force } catch { } }
    throw "cannot publish $dest : $($_.Exception.Message)"
  }
  # An image still in use cannot be deleted. obj/ is only build staging and
  # package.json explicitly lists helper inputs, so these backups are never
  # shipped. Remove older images on later builds once their process exits.
  Get-ChildItem -LiteralPath $stage -Filter 'DshNotifyHelper.previous.*.exe' -ErrorAction SilentlyContinue |
    ForEach-Object { try { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop } catch { } }
} else {
  Move-Item -LiteralPath $tmp -Destination $dest -Force
}
if (-not (Test-Path -LiteralPath $dest)) { throw "helper not published: $dest" }
Write-Host "Built $out\DshNotifyHelper.exe"
