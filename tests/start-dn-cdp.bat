@echo off
rem Launch desktop-notifier with CDP for acceptance / debugging.
set ELECTRON_RUN_AS_NODE=
cd /d "C:\ixuworkspace\mylog-pc\desktop-notifier"
start "" /b "node_modules\electron\dist\electron.exe" . --user-data-dir="C:\ixuworkspace\mylog-pc\desktop-notifier\.test-userdata" --remote-debugging-port=9333
exit /b 0
