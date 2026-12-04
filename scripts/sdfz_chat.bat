@echo off
rem Drag & drop a .sdfz replay onto this file to extract its chat log.
rem Works without a .py file association: passes dropped files as arguments.
python "%~dp0sdfz_chat.py" %*
pause
