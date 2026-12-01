; Rikkahub installer: ask the user where conversations / config / uploads should live.
;
; This file is `!include`d early by our custom installer template (nsis/installer.template.nsi).
; The actual `Page custom RikkahubDataDirPageCreate RikkahubDataDirPageLeave` directive lives
; in the template itself — placed right after MUI_PAGE_DIRECTORY so the wizard flows:
;   Welcome → License (optional) → Install Dir → Data Dir (this) → Install → Finish.
;
; After files are installed, NSIS_HOOK_POSTINSTALL persists the choice to a plain-text
; handoff file %APPDATA%\com.rikkahub.agentx.desktop\installer-data-dir.txt. The Rust shell consumes
; it on next launch: merges the path into user-config.json (load-modify-save) and deletes
; the file. The installer NEVER writes user-config.json itself — that file has exactly one
; writer (the shell). Previously, this hook overwrote user-config.json with only the
; data_dir field, wiping out other preferences like minimize_to_tray on every update.
; The handoff file is a plain-text raw path (no JSON escaping, no trailing newline).
;
; UPGRADE SAFETY: on re-install, the page reads the previously persisted data_dir from
; user-config.json (written by the Rust shell), falling back to a still-unconsumed
; handoff file (installed but never launched), and SKIPS the page if it finds one.
; Without this, an existing user who once picked e.g. D:\MyData\rikkahub-data would have
; their data_dir silently reset to $INSTDIR\pc-data when they click "Next" on the
; default-prefilled page, orphaning the old files in place. Cover-installs MUST preserve
; the existing choice.
;
; NOTE: We do not define `.onInit` — the Tauri template owns it.

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

Var RIKKAHUB_DATA_DIR
Var RIKKAHUB_DATA_TEXT
Var RIKKAHUB_DATA_BROWSE
Var RIKKAHUB_EXISTING_DATA_DIR
; "1" = user explicitly confirmed their choice on the data-dir page (PageLeave only runs
; when the page is shown). When the page is skipped via Abort on upgrade, $RIKKAHUB_DATA_DIR
; comes from an ANSI read of the old config (non-ASCII paths would be garbled), and writing
; the handoff file there is redundant anyway — skipping the write prevents corrupting the config.
Var RIKKAHUB_DATA_DIR_FROM_PAGE

Function RikkahubDataDirPageCreate
  ${If} $RIKKAHUB_DATA_DIR == ""
    ; Upgrade path: try to recover the user's previously chosen data_dir. If found, skip the
    ; page entirely so cover-install never loses track of their data.
    Call RikkahubReadExistingDataDir
    ${If} $RIKKAHUB_EXISTING_DATA_DIR != ""
      StrCpy $RIKKAHUB_DATA_DIR $RIKKAHUB_EXISTING_DATA_DIR
      Abort
    ${EndIf}
    ; Fresh install: default mirrors the user's chosen install dir (data lives next to exe).
    StrCpy $RIKKAHUB_DATA_DIR "$INSTDIR\pc-data"
  ${EndIf}

  !insertmacro MUI_HEADER_TEXT "Choose Data Directory" "Chat history, settings, and uploaded files will be stored here."

  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ; In-app data directory switching is not yet supported (upgrades also skip this page and
  ; reuse the existing directory), so do not promise changing it later in-app.
  ${NSD_CreateLabel} 0u 0u 100% 30u "Rikkahub stores all chat history, app settings, uploaded files, and exported backups in the directory below.$\r$\nPlease choose carefully: changing this location inside the app is not supported yet."

  ${NSD_CreateLabel} 0u 36u 100% 10u "Data directory:"

  ${NSD_CreateText} 0u 50u 80% 14u "$RIKKAHUB_DATA_DIR"
  Pop $RIKKAHUB_DATA_TEXT

  ${NSD_CreateBrowseButton} 82% 50u 18% 14u "Browse..."
  Pop $RIKKAHUB_DATA_BROWSE
  ${NSD_OnClick} $RIKKAHUB_DATA_BROWSE RikkahubDataDirBrowse

  ${NSD_CreateLabel} 0u 72u 100% 30u "Tip: Choosing a large drive (such as D:) avoids filling up your system drive. Avoid non-ASCII characters in the path if possible."

  nsDialogs::Show
FunctionEnd

Function RikkahubDataDirPageLeave
  ${NSD_GetText} $RIKKAHUB_DATA_TEXT $RIKKAHUB_DATA_DIR
  ${If} $RIKKAHUB_DATA_DIR == ""
    StrCpy $RIKKAHUB_DATA_DIR "$INSTDIR\pc-data"
  ${EndIf}
  StrCpy $RIKKAHUB_DATA_DIR_FROM_PAGE "1"
FunctionEnd

Function RikkahubDataDirBrowse
  nsDialogs::SelectFolderDialog "Choose Data Directory" "$RIKKAHUB_DATA_DIR"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $RIKKAHUB_DATA_TEXT "$0"
  ${EndIf}
FunctionEnd

; --- Recover existing data_dir --------------------------------------------------------
; Primary source: user-config.json, whose sole writer is the Rust shell
; (serde_json::to_string_pretty). It emits one line of the form:
;   `  "data_dir": "<json-escaped-path>"`
; with a fixed 2-space indent. We search for the literal prefix `"data_dir": "` (13 chars)
; and read until the next `"`. The path is JSON-escaped so `\\` becomes `\` via
; RikkahubUnescapeJson. Anything else (missing file, malformed JSON, `data_dir: null`)
; falls through to the secondary source: a still-unconsumed installer handoff file
; (raw path, single line) from an install that was never launched. Both missing leaves
; $RIKKAHUB_EXISTING_DATA_DIR empty, and the caller falls back to a fresh-install
; default — safe by design.
Function RikkahubReadExistingDataDir
  StrCpy $RIKKAHUB_EXISTING_DATA_DIR ""

  IfFileExists "$APPDATA\com.rikkahub.agentx.desktop\user-config.json" 0 rded_handoff

  ClearErrors
  FileOpen $0 "$APPDATA\com.rikkahub.agentx.desktop\user-config.json" r
  IfErrors rded_handoff

rded_loop:
  ClearErrors
  FileRead $0 $1
  IfErrors rded_close

  ${StrLoc} $2 $1 '"data_dir": "' ">"
  StrCmp $2 "" rded_loop

  IntOp $2 $2 + 13    ; len('"data_dir": "') == 13
  StrCpy $3 $1 "" $2

  ${StrLoc} $4 $3 '"' ">"
  StrCmp $4 "" rded_close
  StrCpy $3 $3 $4

  Push $3
  Call RikkahubUnescapeJson
  Pop $RIKKAHUB_EXISTING_DATA_DIR

rded_close:
  FileClose $0

rded_handoff:
  ; If user-config.json has no data_dir, check for an unconsumed handoff file (installed but never launched).
  StrCmp $RIKKAHUB_EXISTING_DATA_DIR "" 0 rded_done
  IfFileExists "$APPDATA\com.rikkahub.agentx.desktop\installer-data-dir.txt" 0 rded_done
  ClearErrors
  FileOpen $0 "$APPDATA\com.rikkahub.agentx.desktop\installer-data-dir.txt" r
  IfErrors rded_done
  ; Newer handoff files are UTF-16LE with BOM (FF FE); older installers wrote ANSI.
  ; Sniff the BOM: FileReadUTF16LE skips the BOM automatically (NSIS 3.0b3+), else fall back to FileRead.
  FileReadByte $0 $2
  FileReadByte $0 $3
  FileSeek $0 0 SET
  ClearErrors
  ${If} $2 = 255
  ${AndIf} $3 = 254
    FileReadUTF16LE $0 $1
  ${Else}
    FileRead $0 $1
  ${EndIf}
  FileClose $0
  IfErrors rded_done
  StrCpy $RIKKAHUB_EXISTING_DATA_DIR $1
rded_done:
FunctionEnd

; --- Tauri post-install hook --------------------------------------------------------
; Persist the user's choice to the plain-text handoff file. The Rust shell consumes it
; on next launch (merge into user-config.json, then delete). We deliberately do NOT
; write user-config.json here: rewriting a JSON we don't fully parse clobbers every
; field we don't know about (this is how minimize_to_tray kept resurrecting on updates).
;
; Two key safeguards:
; 1. Only write the handoff when the user actually confirmed on the page (FROM_PAGE gate).
;    On upgrade (page skipped), the config already holds the same value; rewriting it is
;    redundant and would corrupt non-ASCII paths read back as ANSI. Silent installs (/S)
;    also skip the custom page and do not write.
; 2. Use FileWriteUTF16LE /BOM instead of FileWrite: Unicode NSIS FileWrite uses the system
;    ANSI codepage, which breaks UTF-8 decoding in the shell for non-ASCII paths. The shell
;    decodes both UTF-16LE(BOM) and UTF-8 for backward compatibility.
; No trailing newline — the shell and RikkahubReadExistingDataDir read the line as-is.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $RIKKAHUB_DATA_DIR != ""
  ${AndIf} $RIKKAHUB_DATA_DIR_FROM_PAGE == "1"
    CreateDirectory "$APPDATA\com.rikkahub.agentx.desktop"
    FileOpen $1 "$APPDATA\com.rikkahub.agentx.desktop\installer-data-dir.txt" w
    FileWriteUTF16LE /BOM $1 '$RIKKAHUB_DATA_DIR'
    FileClose $1
    CreateDirectory "$RIKKAHUB_DATA_DIR"
  ${EndIf}
!macroend

; JSON unescape helper: turns `\\` into `\`. Other escapes (e.g. `\"`, `\n`) are left
; alone — our paths only contain backslashes. Stack in/out, same convention as escape.
Function RikkahubUnescapeJson
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $1 0
  StrCpy $2 ""
unesc_loop:
  StrCpy $3 $0 1 $1
  StrCmp $3 "" unesc_done
  StrCmp $3 "\" 0 unesc_keep
  IntOp $1 $1 + 1
  StrCpy $3 $0 1 $1
  StrCmp $3 "" unesc_trailing
  StrCmp $3 "\" 0 unesc_other
  StrCpy $2 "$2\"
  IntOp $1 $1 + 1
  Goto unesc_loop
unesc_other:
  StrCpy $2 "$2\$3"
  IntOp $1 $1 + 1
  Goto unesc_loop
unesc_trailing:
  StrCpy $2 "$2\"
  Goto unesc_done
unesc_keep:
  StrCpy $2 "$2$3"
  IntOp $1 $1 + 1
  Goto unesc_loop
unesc_done:
  Pop $3
  Pop $1
  Exch $2
  Exch
  Pop $0
FunctionEnd
