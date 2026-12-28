# Appends the Linux ONNX Runtime library, the model and its config to
# bin\safety-server-linux-x64 so the headless Linux server is a single self-contained file.
# Same overlay format as pack-gui.ps1 / server\src\bundle.blood (little-endian):
#   footer (last 16 bytes): payload_offset: u64, magic "SGBNDL01"
#   at payload_offset:      count: u32, entries { kind: u32, offset: u64, len: u64 },
#                           then the entry data (kind 1 = library, 2 = model, 3 = config).
# Re-running replaces the previous payload instead of stacking a second one.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$exe = Join-Path $root 'bin\safety-server-linux-x64'
$lib = Join-Path $root 'assets\linux-x64\libonnxruntime.so'
$model = Join-Path $root 'models\image-safety-classifier-xs.onnx'
$config = Join-Path $root 'models\image-safety-classifier-xs-config.json'

foreach ($f in @($exe, $lib, $model, $config)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) {
        Write-Host "Missing $f"
        exit 1
    }
}

$magic = [System.Text.Encoding]::ASCII.GetBytes('SGBNDL01')
$libBytes = [System.IO.File]::ReadAllBytes($lib)
$modelBytes = [System.IO.File]::ReadAllBytes($model)
$configBytes = [System.IO.File]::ReadAllBytes($config)

$fs = [System.IO.File]::Open($exe, 'Open', 'ReadWrite', 'None')
try {
    $length = $fs.Length
    $baseLength = [int64]$length
    while ($baseLength -ge 16) {
        $fs.Position = $baseLength - 16
        $tail = New-Object byte[] 16
        [void]$fs.Read($tail, 0, 16)
        $magicOk = $true
        for ($i = 0; $i -lt 8; $i++) {
            if ($tail[8 + $i] -ne $magic[$i]) { $magicOk = $false; break }
        }
        if (-not $magicOk) { break }
        $prev = [BitConverter]::ToUInt64($tail, 0)
        if ($prev -ge [uint64]$baseLength) { break }
        $baseLength = [int64]$prev
    }

    $fs.SetLength($baseLength)
    $fs.Position = $baseLength
    $headerLen = [uint64](4 + 3 * 20)
    $libOff = $headerLen
    $modelOff = $libOff + [uint64]$libBytes.Length
    $configOff = $modelOff + [uint64]$modelBytes.Length

    $w = New-Object System.IO.BinaryWriter($fs)
    $w.Write([uint32]3)
    $w.Write([uint32]1); $w.Write([uint64]$libOff); $w.Write([uint64]$libBytes.Length)
    $w.Write([uint32]2); $w.Write([uint64]$modelOff); $w.Write([uint64]$modelBytes.Length)
    $w.Write([uint32]3); $w.Write([uint64]$configOff); $w.Write([uint64]$configBytes.Length)
    $w.Write($libBytes)
    $w.Write($modelBytes)
    $w.Write($configBytes)
    $w.Write([uint64]$baseLength)
    $w.Write($magic)
    $w.Flush()
    $fs.Flush($true)
    $newLength = $fs.Length
} finally {
    $fs.Dispose()
}

$sha = [System.Security.Cryptography.SHA256]::Create()
$stream = [System.IO.File]::OpenRead($exe)
try { $hashBytes = $sha.ComputeHash($stream) } finally { $stream.Dispose(); $sha.Dispose() }
$hash = -join ($hashBytes | ForEach-Object { $_.ToString('x2') })
Write-Host ("Packed payload into bin\safety-server-linux-x64: {0} -> {1} bytes (lib {2}, model {3}, config {4})" -f $baseLength, $newLength, $libBytes.Length, $modelBytes.Length, $configBytes.Length)
Write-Host "sha256 $hash"
exit 0
