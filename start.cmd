@echo off
cd /d "%~dp0"
rem Update to the latest version before starting (only for a git clone on the main branch,
rem fast-forward only, so local changes are never overwritten). Set ENCHANTER_NO_UPDATE=1 to skip.
if not "%ENCHANTER_NO_UPDATE%"=="1" if exist ".git" (
  where git >nul 2>nul && (
    for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD 2^>nul') do if "%%b"=="main" (
      echo Checking for updates...
      git pull --ff-only --quiet || echo Could not update automatically. Starting the current version.
    )
  )
)
start "" http://localhost:8787
node server.js
