$ErrorActionPreference="Stop"
Set-Location $PSScriptRoot
$env:IDF_PATH="C:\esp\v6.1\esp-idf"
$env:IDF_PYTHON_ENV_PATH="$HOME\.espressif\python_env\idf6.1_py3.11_env"
$env:ESP_IDF_VERSION="6.1"
$env:IDF_TARGET="esp32c3"
$env:ESP_ROM_ELF_DIR="C:\Espressif\tools\esp-rom-elfs\20241011"
$env:Path="$env:IDF_PYTHON_ENV_PATH\Scripts;C:\Espressif\tools\cmake\4.0.3\bin;C:\Espressif\tools\ninja\1.12.1;C:\Espressif\tools\riscv32-esp-elf\esp-15.2.0_20251204\riscv32-esp-elf\bin;$env:Path"
& "$env:IDF_PYTHON_ENV_PATH\Scripts\python.exe" "$env:IDF_PATH\tools\idf.py" build
exit $LASTEXITCODE
