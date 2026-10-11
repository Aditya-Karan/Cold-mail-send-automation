@echo off
REM Starts a dedicated Chrome (separate from your daily profile) with remote debugging enabled.
REM First run: log into LinkedIn, install SalesQL from the Chrome Web Store, log into SalesQL.
REM Later runs reuse everything stored in C:\chrome-debug.
REM Close all other windows of this debug Chrome before relaunching.

set CHROME="C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist %CHROME% set CHROME="C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"

start "" %CHROME% --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir="C:\chrome-debug" https://www.linkedin.com
