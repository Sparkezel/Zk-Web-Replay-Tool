@echo off
rem Drag & drop one or more .sdfz replays onto this file to extract BOTH logs,
rem each into its own folder next to the dropped replay:
rem   full\     big log  (every chat line, including lobby/autohost relays)
rem   stripped\ small log (chat, polls and votes only - lobby lines excluded)
rem Folders are created automatically if they do not exist yet.
for %%A in (%*) do python "%~dp0sdfz_chat.py" "%%~A" -o "%%~dpAfull\%%~nA-chat.txt" --chatlog "%%~dpAstripped\%%~nA-chatlog.txt"
pause
