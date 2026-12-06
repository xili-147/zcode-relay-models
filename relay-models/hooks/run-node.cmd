: << 'CMDBLOCK'
@echo off
REM Polyglot launcher: cmd.exe runs the batch part, Unix runs the sh part.
REM Usage: run-node.cmd <script.js> [args...]
REM Uses ZCode's bundled Electron runtime, so this works without Node/Python on PATH.

if "%~1"=="" exit /b 1
setlocal
set "SCRIPT=%~1"
set "NODE_EXE="

if defined ZCODE_NODE_FALLBACK_EXEC_PATH if exist "%ZCODE_NODE_FALLBACK_EXEC_PATH%" set "NODE_EXE=%ZCODE_NODE_FALLBACK_EXEC_PATH%"

if not defined NODE_EXE call :FROM_REGISTRY
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\ZCode\ZCode.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\ZCode\ZCode.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\ZCode\ZCode.exe" set "NODE_EXE=%LOCALAPPDATA%\ZCode\ZCode.exe"
if not defined NODE_EXE if exist "%PROGRAMFILES%\ZCode\ZCode.exe" set "NODE_EXE=%PROGRAMFILES%\ZCode\ZCode.exe"
if not defined NODE_EXE if exist "%PROGRAMFILES%\ZCode Desktop\ZCode.exe" set "NODE_EXE=%PROGRAMFILES%\ZCode Desktop\ZCode.exe"
if not defined NODE_EXE if exist "%PROGRAMFILES(X86)%\ZCode\ZCode.exe" set "NODE_EXE=%PROGRAMFILES(X86)%\ZCode\ZCode.exe"

if not defined NODE_EXE for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%N"

if not defined NODE_EXE exit /b 127
set "ELECTRON_RUN_AS_NODE=1"
"%NODE_EXE%" "%SCRIPT%" %2 %3 %4 %5 %6 %7 %8 %9
exit /b %ERRORLEVEL%

:FROM_REGISTRY
for /f "tokens=2,*" %%A in ('reg query "HKCU\Software\Classes\zcode\shell\open\command" /ve 2^>nul ^| find "REG_SZ"') do call :PARSE_EXE "%%~B"
exit /b 0

:PARSE_EXE
set "RAW=%~1"
if not defined RAW exit /b 0
for /f "tokens=1 delims=" %%F in ("%RAW%") do if exist "%%~F" set "NODE_EXE=%%~F"
exit /b 0
CMDBLOCK

SCRIPT="$1"
shift
if command -v node >/dev/null 2>&1; then
  exec node "$SCRIPT" "$@"
fi
echo "run-node: node not found" >&2
exit 127
