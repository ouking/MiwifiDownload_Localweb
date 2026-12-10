@echo off
title Stop MiwifiDownload_Localweb
cd /d "%~dp0"

REM ASCII-only on purpose (see start.bat for details).

echo.
echo  ============================================================
echo    Stop MiwifiDownload_Localweb
echo  ============================================================
echo.

set "PORT=7788"
set "FOUND=0"

REM The service writes its own PID into logs\server.pid on startup and
REM removes that file when it exits, so the process can be found without
REM netstat. netstat.exe lives in %SystemRoot%\System32 and is not
REM reachable whenever the PATH of the launching shell does not include
REM that folder, which used to make this script report "no running
REM instance" while the service was in fact still up.
set "SRVPID="
if exist "logs\server.pid" set /p SRVPID=<"logs\server.pid"

REM Fall back to netstat when the PID file is missing, for instance
REM because the service was started from a different folder.
if not defined SRVPID (
    for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
        if not defined SRVPID set "SRVPID=%%p"
    )
)

REM Stopping the process is done by Node.js rather than by taskkill.
REM taskkill.exe lives in %SystemRoot%\System32, so a shell whose PATH
REM does not include that folder cannot reach it. The symptom was a
REM confusing "Administrator rights may be required" message, while the
REM exit code 9009 actually said "command not found". Node.js is
REM already required by this tool, so it is the one executable that is
REM always available.
REM
REM The service records the runtime that started it in logs\server.exe,
REM which is the exact binary that is needed to stop it again. That is
REM tried first; the discovery chain below is the fallback for a service
REM that was started from somewhere else.
set "NODE_EXE="
if exist "logs\server.exe" set /p NODE_EXE=<"logs\server.exe"
if defined NODE_EXE if not exist "%NODE_EXE%" set "NODE_EXE="
if not defined NODE_EXE call :TRY_NODE "runtime\node.exe" "bundled"
if not defined NODE_EXE (
    for /f "delims=" %%i in ('where node 2^>nul') do (
        if not defined NODE_EXE call :TRY_NODE "%%i" "PATH"
    )
)
if not defined NODE_EXE call :TRY_NODE "%ProgramFiles%\nodejs\node.exe" "system install"
if not defined NODE_EXE call :TRY_NODE "C:\Program Files (x86)\nodejs\node.exe" "system install"
if not defined NODE_EXE call :TRY_NODE "%LocalAppData%\Programs\nodejs\node.exe" "system install"
if not defined NODE_EXE call :TRY_NODE "%AppData%\nvm\current\node.exe" "system install"
if not defined NODE_EXE call :TRY_NODE "%LocalAppData%\Volta\bin\node.exe" "volta"
if not defined NODE_EXE (
    for /f "delims=" %%d in ('dir /b /ad /o-n "%AppData%\nvm" 2^>nul') do (
        if not defined NODE_EXE call :TRY_NODE "%AppData%\nvm\%%d\node.exe" "nvm"
    )
)
if not defined NODE_EXE (
    for /f "delims=" %%a in ('dir /b /ad "%UserProfile%\.*" 2^>nul') do (
        if not defined NODE_EXE (
            for /f "delims=" %%d in ('dir /b /ad /o-n "%UserProfile%\%%a\binaries\node\versions" 2^>nul') do (
                if not defined NODE_EXE call :TRY_NODE "%UserProfile%\%%a\binaries\node\versions\%%d\node.exe" "bundled app runtime"
            )
        )
    )
)

if defined SRVPID (
    echo    Stopping process %SRVPID% ...
    if defined NODE_EXE (
        "%NODE_EXE%" killproc.js %SRVPID% >nul 2>&1
        if errorlevel 1 (
            echo    [!] Could not stop %SRVPID% - the process may be protected.
            echo        End it in Task Manager, or run this script with the
            echo        same rights the service was started with.
        ) else (
            set "FOUND=1"
        )
    ) else (
        echo    [!] Node.js was not found, so the process cannot be stopped.
        echo        Open Task Manager and end the process that listens on
        echo        port %PORT%.
    )
)

if exist "logs\server.pid" del /q "logs\server.pid" >nul 2>&1

if "%FOUND%"=="1" (
    echo.
    echo  [OK] Service stopped.
) else (
    echo    No running instance was stopped ^(port %PORT% may still be busy^).
)

REM Clean up the firewall rule. netsh.exe also lives in System32, so the
REM failure is ignored on purpose: the rule is harmless without it and
REM is removed again on the next stop.
netsh advfirewall firewall delete rule name="MiwifiDownload_Localweb %PORT%" >nul 2>&1

echo.
exit /b 0

REM ============================================================
REM  Subroutine: TRY_NODE
REM    %1 = path to a node executable
REM    %2 = human readable description
REM  Verifies that the candidate really runs. On success it sets
REM  NODE_EXE and NODE_DESC.
REM ============================================================
:TRY_NODE
if defined NODE_EXE goto :eof
set "TRY_PATH=%~1"
if not exist "%TRY_PATH%" goto :eof
set "TRY_FULL=%TRY_PATH%"
for %%i in ("%TRY_PATH%") do set "TRY_FULL=%%~fi"
set "TRY_VER="
for /f "delims=" %%v in ('"%TRY_FULL%" -v 2^>nul') do if not defined TRY_VER set "TRY_VER=%%v"
if not defined TRY_VER goto :eof
set "NODE_EXE=%TRY_FULL%"
set "NODE_DESC=%~2"
goto :eof
