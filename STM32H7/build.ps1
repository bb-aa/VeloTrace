param([string]$UV4="F:\keil5\UV4\UV4.exe")
$ErrorActionPreference="Stop"
Set-Location $PSScriptRoot
$proj=(Resolve-Path MDK-ARM/STM32H743.uvprojx).Path
$log="$PWD\verify.log"
$build=Start-Process $UV4 -ArgumentList "-r `"$proj`" -j0 -o `"$log`"" -WindowStyle Hidden -Wait -PassThru
Get-Content $log -Tail 8
exit $build.ExitCode
