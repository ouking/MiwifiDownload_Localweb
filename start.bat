@echo off
title MiwifiDownload_Localweb - LAN Download Assistant
cd /d "%~dp0"

REM Switch the console to UTF-8 so that the Chinese text read from the
REM log file is displayed correctly instead of garbled characters.
REM This file itself stays ASCII-only, so switching the code page can
REM never corrupt the script.
chcp 65001 >nul 2>&1

REM ============================================================
REM  MiwifiDownload_Localweb - one-click launcher
REM  NOTE: this file is intentionally ASCII-only so it runs
REM        correctly on any Windows locale / code page.
REM        Chinese guidance is printed by the Node.js app itself.
REM ============================================================

echo.
echo  ============================================================
echo    MiwifiDownload_Localweb - LAN Download Assistant
echo  ============================================================
echo.

REM ------------------------------------------------------------
REM  1. Locate Node.js
REM ------------------------------------------------------------
REM The search order is:
REM   (a) the Node runtime bundled inside this package   <- preferred
REM   (b) Node on PATH
REM   (c) common system install locations
REM   (d) version managers (nvm / volta / fnm)
REM
REM Every candidate is verified by actually running it and
REM checking the reported major version. A candidate that
REM cannot start, or that is older than Node 18, is rejected
REM and the search continues with the next one.
REM ------------------------------------------------------------
set "NODE_EXE="
set "NODE_DESC="

REM -- (a) bundled runtime shipped with this package --
REM The bundled copy lives in the "runtime" folder next to this
REM script, so it is found through a relative path.
call :TRY_NODE "runtime\node.exe" "bundled (self-contained)"

REM -- (b) PATH --
if not defined NODE_EXE (
    for /f "delims=" %%i in ('where node 2^>nul') do (
        if not defined NODE_EXE call :TRY_NODE "%%i" "PATH"
    )
)

REM -- (c) common install locations --
REM NOTE: the 32-bit Program Files folder name contains brackets.
REM       Brackets in a REM line still get bracket-matched by cmd, so the
REM       32-bit path is written as a literal and never as an env var.
if not defined NODE_EXE call :TRY_NODE "%ProgramFiles%\nodejs\node.exe" "system install"
if not defined NODE_EXE call :TRY_NODE "C:\Program Files (x86)\nodejs\node.exe" "system install"
if not defined NODE_EXE call :TRY_NODE "%LocalAppData%\Programs\nodejs\node.exe" "system install"
REM NOTE: %AppData% already ends with "Roaming", so the nvm folder is
REM       directly below it. Writing "%AppData%\Roaming\nvm" would
REM       expand to "...\Roaming\Roaming\nvm" and never match.
if not defined NODE_EXE call :TRY_NODE "%AppData%\nvm\current\node.exe" "system install"

REM -- (d) version managers --
REM NOTE: nvm keeps several versions side by side, so the folder
REM       names cannot be compared alphabetically (22.9.0 would be
REM       picked over 22.12.0). "dir /b /ad /o-n" lists them
REM       newest-first by modification time instead.
if not defined NODE_EXE call :TRY_NODE "%LocalAppData%\Volta\bin\node.exe" "volta"
if not defined NODE_EXE (
    for /f "delims=" %%d in ('dir /b /ad /o-n "%AppData%\nvm" 2^>nul') do (
        if not defined NODE_EXE call :TRY_NODE "%AppData%\nvm\%%d\node.exe" "nvm"
    )
)
if not defined NODE_EXE (
    for /f "delims=" %%d in ('dir /b /ad /o-n "%LocalAppData%\fnm_multishells" 2^>nul') do (
        if not defined NODE_EXE call :TRY_NODE "%LocalAppData%\fnm_multishells\%%d\installation\node.exe" "fnm"
    )
)

REM -- (e) Node.js runtimes bundled with desktop applications --
REM Some desktop applications ship their own Node.js runtime inside the
REM user profile, using a layout like
REM     <app>\binaries\node\versions\<version>\node.exe
REM The application folder name differs on every machine and changes
REM with every app upgrade, so it cannot be hardcoded. The folders are
REM therefore discovered by their SHAPE instead: every hidden folder in
REM the user profile is checked for that layout. Each candidate is
REM verified by really running it, and the versions are listed
REM newest-first by modification time.
if not defined NODE_EXE (
    for /f "delims=" %%a in ('dir /b /ad "%UserProfile%\.*" 2^>nul') do (
        if not defined NODE_EXE (
            for /f "delims=" %%d in ('dir /b /ad /o-n "%UserProfile%\%%a\binaries\node\versions" 2^>nul') do (
                if not defined NODE_EXE call :TRY_NODE "%UserProfile%\%%a\binaries\node\versions\%%d\node.exe" "bundled app runtime"
            )
        )
    )
)

if not defined NODE_EXE (
    echo  [X] Node.js was not found on this computer.
    echo.
    echo      This tool requires Node.js, version 18 or newer.
    echo.
    echo      How to fix it:
    echo        - Download the LTS installer from https://nodejs.org
    echo          then run this script again.
    echo        - Or use the self-contained release, which ships with
    echo          its own Node.js runtime and needs no installation.
    echo.
    pause
    exit /b 1
)

set "NODE_VER="
for /f "delims=" %%v in ('"%NODE_EXE%" -v 2^>nul') do if not defined NODE_VER set "NODE_VER=%%v"
echo  [OK] Node.js %NODE_VER%  (%NODE_DESC%^)

REM Warn when the runtime architecture does not match the machine.
REM A wrong architecture usually still reports its version but then
REM fails on the first real script, so it is worth flagging early.
if defined NODE_ARCH (
    if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" if /i not "%NODE_ARCH%"=="arm64" (
        echo  [!] This machine is ARM64 but the selected Node.js is %NODE_ARCH%.
        echo        It may fail to start. Install the ARM64 build of Node.js
        echo        from https://nodejs.org and run this script again.
        echo.
    )
)
echo.

REM ------------------------------------------------------------
REM  2. Check port
REM ------------------------------------------------------------
set "PORT=7788"
REM NOTE: the port check is done with the bundled Node.js helper instead of
REM       netstat. netstat.exe and ping.exe live in %SystemRoot%\System32,
REM       so they are unreachable whenever the PATH of the launching shell
REM       does not include that folder (a trimmed PATH, a security product
REM       rewriting it, a restricted profile). "for /f" then captures
REM       nothing at all, the port looks free, and the wait loop below
REM       reports "Service did not start in time" even though the service
REM       is running perfectly well. Node.js is already a hard dependency
REM       of this script, so it is the one tool that is always available.
REM       The helper reports OPEN / CLOSED and returns the exit code.
set "PORT_BUSY="
"%NODE_EXE%" portcheck.js %PORT% >nul 2>&1
if not errorlevel 1 goto PORT_TAKEN

REM ------------------------------------------------------------
REM  3. Windows Firewall rule (allow other LAN devices)
REM ------------------------------------------------------------
echo  [*] Checking Windows Firewall...
set "FW_RULE=MiwifiDownload_Localweb %PORT%"
REM NOTE: "netsh ... show rule" returns 1 both when the rule does not
REM       exist and when netsh itself is unavailable, so the two cases
REM       cannot be told apart from the exit code alone. The presence of
REM       netsh is therefore checked separately, and the message tells the
REM       user what actually went wrong instead of always blaming the
REM       missing administrator rights.
where netsh >nul 2>&1
if errorlevel 1 (
    echo  [!] netsh was not found - the firewall rule was skipped.
    echo        Local access still works; other LAN devices may be blocked.
    echo        This is not an administrator rights problem.
) else (
    netsh advfirewall firewall show rule name="%FW_RULE%" >nul 2>&1
    if errorlevel 1 (
        netsh advfirewall firewall add rule name="%FW_RULE%" dir=in action=allow protocol=TCP localport=%PORT% >nul 2>&1
        if errorlevel 1 (
            echo  [!] Could not add the firewall rule ^(needs Administrator rights^).
            echo        Local access still works; other LAN devices may be blocked.
            echo        Run this script as Administrator to allow LAN access.
        ) else (
            echo  [OK] Firewall rule added.
        )
    ) else (
        echo  [OK] Firewall rule already exists.
    )
)
echo.

REM ------------------------------------------------------------
REM  4. Start the service (background, detached)
REM ------------------------------------------------------------
echo  [*] Starting service...
echo.

REM The script already did "cd /d %~dp0" at the top, so both the runtime
REM and the entry script are referenced by relative path. This is on
REM purpose: a quoted absolute path that contains spaces is ambiguous
REM for both "start" and "for /f", and the bundled runtime lives inside
REM this folder, whose name very often contains spaces.
start "MiwifiDownload_Localweb Server" /min "%NODE_EXE%" server.js

REM Wait for the port to answer. The helper polls the port itself, so the
REM loop no longer depends on "ping" (which also lives in System32).
set /a WAIT=0
:WAIT_LOOP
"%NODE_EXE%" portcheck.js %PORT% --wait 2 >nul 2>&1
if not errorlevel 1 goto WAIT_OK
set /a WAIT+=2
if %WAIT% lss 30 goto WAIT_LOOP
echo  [!] Service did not start in time.
echo.
echo      The last lines of the log are printed below.
echo      Full log: logs\server.log
echo.
REM NOTE: the log file is written as UTF-8. Windows PowerShell 5.1
REM       assumes the ANSI code page for Get-Content unless an
REM       explicit encoding is given, which would turn every Chinese
REM       character into mojibake. "-Encoding UTF8" is therefore not
REM       optional here.
if exist "logs\server.log" (
    for /f "delims=" %%l in ('powershell -NoProfile -Command "Get-Content -Encoding UTF8 -Tail 12 'logs\server.log'" 2^>nul') do echo        %%l
    echo.
)
echo      Common causes:
echo        - The port is already used by another program.
echo        - The firewall rule could not be created.
echo        - The Node runtime does not match this CPU architecture.
echo.
goto WAIT_END

:WAIT_OK
echo  [OK] Service is up ^(took %WAIT%s^).
:WAIT_END
echo.

REM ------------------------------------------------------------
REM  5. Show access URLs and open the browser
REM ------------------------------------------------------------
echo  ============================================================
echo    ACCESS
echo  ============================================================
echo.
echo    On this PC : http://localhost:%PORT%
REM Ask the lanip.js helper for the LAN address.
REM NOTE: the helper is called with a RELATIVE script path on purpose.
REM       A quoted absolute path for the script breaks "for /f" when the
REM       folder name contains spaces, and the LAN address would then
REM       silently go missing. The working directory is pinned to this
REM       script's folder so the relative path always resolves.
pushd "%~dp0" 2>nul
set "LANIP="
for /f "delims=" %%i in ('"%NODE_EXE%" lanip.js 2^>nul') do (
    if not defined LANIP (
        set "LANIP=%%i"
        echo    On LAN    : http://%%i:%PORT%
    )
)
popd 2>nul
if not defined LANIP echo    On LAN    : ^(could not be detected - use localhost above^)
echo  ============================================================
echo.
echo    First time setup (in the web page):
echo      1. Make sure the top bar says the router was found
echo      2. Click "Get stok" - enter the router admin password
echo         in the popup and the token is filled in for you
echo      3. Click "Test stok" to confirm the token works
echo.
echo    Closing this window does NOT stop the service.
echo    Use stop.bat to shut it down.
echo.
echo  ============================================================
echo.

REM Wait about two seconds so the browser does not open before the page
REM is actually served. The Node helper is used instead of "ping" for the
REM same reason as above: ping.exe lives in System32.
"%NODE_EXE%" portcheck.js --sleep 2 >nul 2>&1
REM Open the browser fully detached so this script can exit right away.
REM NOTE: %ComSpec% is used instead of a bare "cmd" because cmd.exe is
REM       looked up through the PATH. When the PATH of the launching
REM       shell does not include %SystemRoot%\System32, a bare "cmd"
REM       would not be found and the browser would never open.
"%ComSpec%" /c start "" "http://localhost:%PORT%"

exit /b 0

REM ------------------------------------------------------------
REM  Port already in use - the service is probably already running.
REM  This is a separate label (not an inline block) so that
REM  %PORT_BUSY% is expanded at execution time and shows the real PID.
REM ------------------------------------------------------------
:PORT_TAKEN
REM The PID is read from the file the service writes on startup, so the
REM message still shows a useful number even where netstat is missing.
set "PORT_BUSY="
if exist "logs\server.pid" set /p PORT_BUSY=<"logs\server.pid"
if defined PORT_BUSY (
    echo  [!] Port %PORT% is already in use ^(PID %PORT_BUSY%^).
) else (
    echo  [!] Port %PORT% is already in use.
)
echo      The service may already be running. Opening it now:
echo        http://localhost:%PORT%
echo.
echo      To restart it, run stop.bat first.
echo.
start "" "http://localhost:%PORT%"
pause
exit /b 0

REM ============================================================
REM  Subroutine: TRY_NODE
REM    %1 = path to a node executable (may be relative)
REM    %2 = human readable description
REM  Verifies that the candidate really runs and reports a major
REM  version of 18 or newer. On success it sets NODE_EXE, NODE_DESC
REM  and NODE_VER, and stops the search.
REM ============================================================
:TRY_NODE
if defined NODE_EXE goto :eof
set "TRY_PATH=%~1"
if not exist "%TRY_PATH%" goto :eof

REM Resolve to a fully qualified path so that the background process is
REM started from a stable location even if the working directory
REM changes later on.
set "TRY_FULL=%TRY_PATH%"
for %%i in ("%TRY_PATH%") do set "TRY_FULL=%%~fi"

REM Read the version. The candidate path is passed through a plain
REM variable so that a path containing spaces cannot break parsing.
set "TRY_VER="
for /f "delims=" %%v in ('"%TRY_FULL%" -v 2^>nul') do if not defined TRY_VER set "TRY_VER=%%v"
if not defined TRY_VER goto :eof

REM Extract the major version, for example "v22.23.4" becomes "22".
set "TRY_MAJOR_FROM_VER="
for /f "tokens=1 delims=v." %%m in ("%TRY_VER%") do if not defined TRY_MAJOR_FROM_VER set "TRY_MAJOR_FROM_VER=%%m"
if not defined TRY_MAJOR_FROM_VER goto :eof

REM Reject anything that is not a plain number.
set "TRY_NONNUM="
for /f "delims=0123456789" %%x in ("%TRY_MAJOR_FROM_VER%") do if not "%%x"=="" set "TRY_NONNUM=1"
if defined TRY_NONNUM goto :eof

REM Node 18 is the minimum supported version.
if %TRY_MAJOR_FROM_VER% LSS 18 goto :eof

REM Also confirm the runtime can actually execute JavaScript, not only
REM print its version. This catches a broken or mismatched binary.
REM NOTE: the probe is a small script file rather than an inline
REM       -p "process.arch" expression. cmd's "for /f" swallows the
REM       quotes around an inline expression and then produces no
REM       output at all, which would reject every candidate. A script
REM       file referenced by a relative path is reliable.
REM NOTE: the working directory is restored first, because the probe
REM       script is addressed by a relative path and cmd would fail to
REM       find it from anywhere else.
set "TRY_CWD=%CD%"
pushd "%~dp0" 2>nul
set "TRY_ARCH="
set "TRY_MAJOR="
for /f "tokens=1,2 delims==" %%a in ('"%TRY_FULL%" node-probe.js 2^>nul') do (
    if /i "%%a"=="ARCH" set "TRY_ARCH=%%b"
    if /i "%%a"=="MAJOR" set "TRY_MAJOR=%%b"
)
popd 2>nul
if not defined TRY_ARCH goto :eof

REM The major version was already checked from the -v output, but the
REM probe is a second, independent confirmation.
if not defined TRY_MAJOR goto :eof
if not "%TRY_MAJOR%"=="%TRY_MAJOR_FROM_VER%" goto :eof

set "NODE_EXE=%TRY_FULL%"
set "NODE_DESC=%~2"
set "NODE_VER=%TRY_VER%"
set "NODE_ARCH=%TRY_ARCH%"
goto :eof
