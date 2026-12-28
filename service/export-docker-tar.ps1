# Exports the wslc-built image-safety-service image as a single classic
# docker-archive tar (`docker load -i`) for a NAS or any other Docker host.
#   .\export-docker-tar.ps1                 # build image if needed, export dist\image-safety-service-1.0.0-docker.tar
#   .\export-docker-tar.ps1 -SkipBuild      # export the image already present in wslc
#   .\export-docker-tar.ps1 -Gzip           # also write dist\image-safety-service-1.0.0-docker.tar.gz
param(
    [string]$Tag = 'image-safety-service:1.0.0',
    [string]$Output = '',
    [switch]$SkipBuild,
    [switch]$Gzip
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $Output) { $Output = Join-Path $root 'dist\image-safety-service-1.0.0-docker.tar' }
if (-not [System.IO.Path]::IsPathRooted($Output)) { $Output = Join-Path $root $Output }
$dist = Split-Path -Parent $Output
if (-not (Test-Path -LiteralPath $dist)) { New-Item -ItemType Directory -Force -Path $dist | Out-Null }

$wslc = Get-Command wslc -ErrorAction SilentlyContinue
if (-not $wslc) { Write-Host 'wslc was not found on PATH.'; exit 1 }

if (-not $SkipBuild) {
    Push-Location $root
    try { & wslc build -t image-safety-service . | Out-Null } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { Write-Host 'wslc build failed.'; exit 1 }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("safety-oci-" + [Guid]::NewGuid().ToString('N') + '.tar')
try {
    & wslc save -o $tmp image-safety-service | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tmp)) { Write-Host 'wslc save failed.'; exit 1 }
    $python = Get-Command python -ErrorAction SilentlyContinue
    if (-not $python) { $python = Get-Command python3 -ErrorAction SilentlyContinue }
    if (-not $python) { Write-Host 'Python 3 is required to convert the OCI archive.'; exit 1 }
    & $python.Source (Join-Path $root 'work\oci-to-docker-archive.py') $tmp $Output $Tag 'image-safety-service:latest'
    if ($LASTEXITCODE -ne 0) { Write-Host 'OCI to docker-archive conversion failed.'; exit 1 }
} finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}

$sha = [System.Security.Cryptography.SHA256]::Create()
$stream = [System.IO.File]::OpenRead($Output)
try { $hash = -join ($sha.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Dispose(); $sha.Dispose() }
$len = (Get-Item -LiteralPath $Output).Length
Write-Host ("{0}: {1:N0} bytes" -f $Output, $len)
Write-Host "sha256 $hash"

if ($Gzip) {
    $gz = $Output + '.gz'
    $in = [System.IO.File]::OpenRead($Output)
    $out = [System.IO.File]::Create($gz)
    try {
        $gzs = New-Object System.IO.Compression.GZipStream($out, [System.IO.Compression.CompressionLevel]::Optimal)
        try { $in.CopyTo($gzs) } finally { $gzs.Dispose() }
    } finally { $in.Dispose(); $out.Dispose() }
    $gsha = [System.Security.Cryptography.SHA256]::Create()
    $gs = [System.IO.File]::OpenRead($gz)
    try { $ghash = -join ($gsha.ComputeHash($gs) | ForEach-Object { $_.ToString('x2') }) } finally { $gs.Dispose(); $gsha.Dispose() }
    Write-Host ("{0}: {1:N0} bytes" -f $gz, (Get-Item -LiteralPath $gz).Length)
    Write-Host "sha256 $ghash"
}

Write-Host "On the target host: docker load -i $(Split-Path -Leaf $Output)"
Write-Host "Then: docker run -d --name image-safety-service --restart unless-stopped -p 8765:8765 $Tag"
exit 0
