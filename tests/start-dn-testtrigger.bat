@echo off
rem Launch desktop-notifier WITH the test trigger endpoint enabled.
rem Used only for automated verification of the screenshot single-instance fix.
rem The endpoint listens on 127.0.0.1:19800 (/capture triggers a screenshot).
set ELECTRON_RUN_AS_NODE=
set SNAPORA_TEST_TRIGGER=1
cd /d "C:\ixuworkspace\mylog-pc\desktop-notifier"
start "" /b "node_modules\electron\dist\electron.exe" . --user-data-dir="C:\ixuworkspace\mylog-pc\desktop-notifier\.test-userdata"
exit /b 0
