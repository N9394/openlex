; OpenLex Windows installer extras (F-37): a working `openlex` command.
;
; electron-builder's NSIS templates call `customInstall` after the app
; files are in place and `customUnInstall` before they are removed.
; customInstall writes openlex.cmd next to OpenLex.exe and adds the
; install folder to the *user* PATH (HKCU\Environment, REG_EXPAND_SZ so
; existing %VAR% entries survive untouched — the same rule
; scripts/install.ps1 follows). The shim runs the bundled engine CLI
; with the app executable itself as Node (ELECTRON_RUN_AS_NODE=1), so no
; separate Node.js install is needed. Uninstall removes both again.
;
; NSIS strings are capped (default ~1024 chars): if the existing user
; PATH is very long we leave it alone and say so in the install log
; instead of risking a truncated write-back. LogicLib (${If}) is
; included by electron-builder's common.nsh before this file.

!ifndef LOGICLIB
  !include LogicLib.nsh
!endif

!macro OpenLexAddToUserPath
  ClearErrors
  ReadRegStr $R0 HKCU "Environment" "Path"
  ${If} $R0 == ""
    WriteRegExpandStr HKCU "Environment" "Path" "$INSTDIR"
  ${Else}
    StrLen $R1 $R0
    ${If} $R1 > 900
      DetailPrint "OpenLex: your user PATH is very long, so it was left unchanged. openlex.cmd is in $INSTDIR - add that folder to your PATH to use the openlex command."
    ${Else}
      ; Contains check on the ;-wrapped PATH for ";$INSTDIR;".
      StrCpy $R2 ";$R0;"
      StrCpy $R3 ";$INSTDIR;"
      StrLen $R4 $R3
      StrCpy $R5 $R2
      ol_add_loop:
        StrCmp $R5 "" ol_add_append
        StrCpy $R6 $R5 $R4
        StrCmp $R6 $R3 ol_add_done
        StrCpy $R5 $R5 "" 1
        Goto ol_add_loop
      ol_add_append:
        ; A trailing ';' would append an empty entry (current folder) - avoid it.
        StrLen $R1 $R0
        IntOp $R1 $R1 - 1
        StrCpy $R6 $R0 1 $R1
        ${If} $R6 == ";"
          WriteRegExpandStr HKCU "Environment" "Path" "$R0$INSTDIR"
        ${Else}
          WriteRegExpandStr HKCU "Environment" "Path" "$R0;$INSTDIR"
        ${EndIf}
      ol_add_done:
    ${EndIf}
  ${EndIf}
!macroend

!macro OpenLexRemoveFromUserPath
  ClearErrors
  ReadRegStr $R0 HKCU "Environment" "Path"
  ${If} $R0 != ""
    StrLen $R1 $R0
    ${If} $R1 <= 900
      ; Remove "$INSTDIR;" (entry plus its following separator, so the
      ; neighbours keep theirs) from the ;-wrapped PATH.
      StrCpy $R2 ";$R0;"
      StrCpy $R3 "$INSTDIR;"
      StrLen $R4 $R3
      StrCpy $R5 $R2
      StrCpy $R7 0
      ol_rm_loop:
        StrCmp $R5 "" ol_rm_done
        StrCpy $R6 $R5 $R4
        StrCmp $R6 $R3 ol_rm_found
        StrCpy $R5 $R5 "" 1
        IntOp $R7 $R7 + 1
        Goto ol_rm_loop
      ol_rm_found:
        StrCpy $R8 $R2 $R7
        StrCpy $R6 $R5 "" $R4
        StrCpy $R9 "$R8$R6"
        ; Strip one leading ';' (the wrapper) when present.
        StrCpy $R8 $R9 1
        ${If} $R8 == ";"
          StrCpy $R9 $R9 "" 1
        ${EndIf}
        ; Strip one trailing ';' (the wrapper) when present.
        StrLen $R1 $R9
        ${If} $R1 > 0
          IntOp $R1 $R1 - 1
          StrCpy $R8 $R9 1 $R1
          ${If} $R8 == ";"
            StrCpy $R9 $R9 $R1
          ${EndIf}
        ${EndIf}
        ${If} $R9 == ""
          DeleteRegValue HKCU "Environment" "Path"
        ${Else}
          WriteRegExpandStr HKCU "Environment" "Path" "$R9"
        ${EndIf}
      ol_rm_done:
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  ; The shim: ELECTRON_RUN_AS_NODE makes OpenLex.exe run the engine CLI
  ; (resources\engine\bin\openlex.js) instead of opening the app — the
  ; same invocation the audit used by hand. %~dp0 keeps it valid after
  ; the install folder moves.
  ClearErrors
  FileOpen $0 "$INSTDIR\openlex.cmd" w
  ${IfNot} ${Errors}
    FileWrite $0 "@echo off$\r$\n"
    FileWrite $0 "setlocal$\r$\n"
    FileWrite $0 "set ELECTRON_RUN_AS_NODE=1$\r$\n"
    FileWrite $0 '"%~dp0OpenLex.exe" "%~dp0resources\engine\bin\openlex.js" %*$\r$\n'
$
'
$
$\n'
    FileWrite $0 "exit /b %ERRORLEVEL%$\r$\n"
    FileClose $0
  ${EndIf}

  !insertmacro OpenLexAddToUserPath

  ; Tell running shells the user environment changed (new terminals pick
  ; up PATH; already-open ones keep theirs until restarted).
  ClearErrors
  SendMessage 0xFFFF 0x001A 0 "STR:Environment" /TIMEOUT=5000
!macroend

!macro customUnInstall
  Delete "$INSTDIR\openlex.cmd"

  !insertmacro OpenLexRemoveFromUserPath

  ClearErrors
  SendMessage 0xFFFF 0x001A 0 "STR:Environment" /TIMEOUT=5000
!macroend
