@echo off
setlocal
cd /d "%~dp0"

where blood >nul 2>nul
if errorlevel 1 (
    echo Blood was not found on PATH. Install Blood 0.0.25 or newer to rebuild.
    pause
    exit /b 1
)

if not exist "server\package.blood" (
    echo Missing server\package.blood.
    pause
    exit /b 1
)

set "TOOL=%~dp0work\linux-toolchain"
if not exist "%TOOL%\sysroot\usr\lib\x86_64-linux-gnu\Scrt1.o" (
    echo Missing Linux sysroot: %TOOL%\sysroot
    echo Run the sysroot fetch script from WSL Ubuntu 22.04+ ^(see README^).
    pause
    exit /b 1
)

if not exist "%TOOL%\x86_64-unknown-linux-gnu-clang.exe" (
    where clang >nul 2>nul
    if errorlevel 1 (
        echo clang was not found on PATH. Install LLVM 16+ to build the Linux cross wrapper.
        pause
        exit /b 1
    )
    clang -std=c11 -O2 -D_CRT_SECURE_NO_WARNINGS "%TOOL%\linux-clang-wrapper.c" -o "%TOOL%\x86_64-unknown-linux-gnu-clang.exe"
    if errorlevel 1 (
        echo Failed to build the clang cross wrapper.
        pause
        exit /b 1
    )
)

if not exist "bin" mkdir "bin"

pushd "server"
blood pkg lock
if errorlevel 1 goto :fail_gui
blood check
if errorlevel 1 goto :fail_gui
set "BLOOD_CC=%TOOL%\x86_64-unknown-linux-gnu-clang.exe"
blood build safety_server.main --target x86_64-unknown-linux-gnu -o "..\bin\safety-server-linux-x64"
if errorlevel 1 goto :fail_gui
set "BLOOD_CC="
popd

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pack-linux.ps1"
if errorlevel 1 goto :fail

echo Built bin\safety-server-linux-x64 (Linux x86-64 headless server; model, config and libonnxruntime.so packed inside)
exit /b 0

:fail_gui
set "BLOOD_CC="
popd
:fail
echo Build failed.
pause
exit /b 1
