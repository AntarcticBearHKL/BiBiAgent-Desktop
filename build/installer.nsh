; O11A1 installer: pick the one folder the Agent may read and write.
; Electron reads HKCU\Software\O11A1\Workspace on first start and seeds
; settings.json with it. The native Agent tools enforce this root themselves.

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

; The uninstaller build reuses this header but never installs the app, so all
; workspace variables, pages and macros stay out of that pass.
!ifndef BUILD_UNINSTALLER

Var O11A1WorkspaceDir
Var O11A1WorkspaceEdit

!macro customInit
  ReadRegStr $0 HKCU "Software\O11A1" "Workspace"
  ${If} $0 == ""
    StrCpy $O11A1WorkspaceDir "$DOCUMENTS\O11A1 Workspace"
  ${Else}
    StrCpy $O11A1WorkspaceDir "$0"
  ${EndIf}
  ${If} $O11A1WorkspaceDir == ""
    StrCpy $O11A1WorkspaceDir "$PROFILE\Documents\O11A1 Workspace"
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom O11A1WorkspacePageCreate O11A1WorkspacePageLeave
!macroend

Function O11A1WorkspacePageCreate
  !insertmacro MUI_HEADER_TEXT "Agent 工作区" "选择 Agent 可以读写的唯一文件夹。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 28u "Agent 只能读写这个文件夹内的内容。绝对路径、..、盘符、网络路径和符号链接逃逸都会被拒绝。"
  Pop $0
  ${NSD_CreateDirRequest} 0 36u 100% 14u "$O11A1WorkspaceDir"
  Pop $O11A1WorkspaceEdit
  ${NSD_OnChange} $O11A1WorkspaceEdit O11A1WorkspaceChanged
  ${NSD_CreateBrowseButton} 0 58u 54u 15u "浏览..."
  Pop $0
  ${NSD_OnClick} $0 O11A1WorkspaceBrowse
  nsDialogs::Show
FunctionEnd

Function O11A1WorkspaceChanged
  Pop $0
  ${NSD_GetText} $O11A1WorkspaceEdit $O11A1WorkspaceDir
FunctionEnd

Function O11A1WorkspaceBrowse
  Pop $0
  ${NSD_GetText} $O11A1WorkspaceEdit $0
  nsDialogs::SelectFolderDialog "选择 Agent 工作区" "$0"
  Pop $1
  ${If} $1 != error
    ${NSD_SetText} $O11A1WorkspaceEdit "$1"
    StrCpy $O11A1WorkspaceDir "$1"
  ${EndIf}
FunctionEnd

Function O11A1WorkspacePageLeave
  ${NSD_GetText} $O11A1WorkspaceEdit $O11A1WorkspaceDir
  ${If} $O11A1WorkspaceDir == ""
    MessageBox MB_ICONEXCLAMATION|MB_OK "请选择 Agent 工作区文件夹。"
    Abort
  ${EndIf}
FunctionEnd

!macro customInstall
  CreateDirectory "$O11A1WorkspaceDir"
  WriteRegStr HKCU "Software\O11A1" "Workspace" "$O11A1WorkspaceDir"
!macroend

!endif
