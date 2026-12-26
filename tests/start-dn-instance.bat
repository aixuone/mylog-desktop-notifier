@echo off
rem ============================================================
rem  Launch desktop-notifier instance for acceptance.
rem  - Detach from shell (start) so it survives parent task exit.
rem  - MUST clear ELECTRON_RUN_AS_NODE, otherwise Electron degrades
rem    into plain Node and fails to start.
rem  - Uses .test-userdata so it does not touch the default profile.
rem  ============================================================
set ELECTRON_RUN_AS_NODE=
cd /d "C:\ixuworkspace\mylog-pc\desktop-notifier"
start "" /b "node_modules\electron\dist\electron.exe" . --user-data-dir="C:\ixuworkspace\mylog-pc\desktop-notifier\.test-userdata"
exit /b 0
