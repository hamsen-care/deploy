@echo off
chcp 65001 >nul
cd /d %~dp0
echo 正在启动公网分享（电脑与手机不同网络也能一起玩）...
node share.js %*
pause
