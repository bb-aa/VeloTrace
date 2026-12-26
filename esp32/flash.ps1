param([Parameter(Mandatory=$true)][ValidatePattern('^COM[0-9]+$')][string]$Port)
$ErrorActionPreference='Stop'
$python="$HOME\.espressif\python_env\idf6.1_py3.11_env\Scripts\python.exe"
if (!(Test-Path -LiteralPath $python)) { $python='python' }
Push-Location "$PSScriptRoot\build"
try {
    foreach ($part in 'bootloader\bootloader.bin','partition_table\partition-table.bin','moto_epath.bin','flash_args') {
        if (!(Test-Path -LiteralPath $part)) { throw "Missing $part. Run build.ps1 first." }
    }
    & $python -m esptool --chip esp32c3 -p $Port -b 460800 --before usb-reset --after hard-reset write-flash '@flash_args'
    if ($LASTEXITCODE -ne 0) { throw 'Flash failed' }
} finally { Pop-Location }
