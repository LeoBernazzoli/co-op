@echo off
rem `coop` for PowerShell and cmd, which do not run the shell script beside this file.
setlocal
rem Not a node.exe that lies in the repository this is run in.
set NoDefaultCurrentDirectoryInExePath=1
node "%~dp0..\dist\coop.mjs" %*
