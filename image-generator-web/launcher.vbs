Option Explicit

Dim shell, fso, root, serverPath
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

root = fso.GetParentFolderName(WScript.ScriptFullName)
serverPath = root & "\server.js"
shell.CurrentDirectory = root
shell.Run "cmd /c set AUTO_SHUTDOWN=true&& set IDLE_SHUTDOWN_SECONDS=180&& node """ & serverPath & """", 0, False
WScript.Sleep 1500
shell.Run "http://127.0.0.1:3082", 1, False
