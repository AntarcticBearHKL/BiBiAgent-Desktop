; BiiBiiAgent installer: pick the one folder the Agent may read and write.
; Electron reads HKCU\Software\BiiBiiAgent\Workspace on first start and seeds
; settings.json with it. The native Agent tools enforce this root themselves.

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

; The uninstaller build reuses this header but never installs the app, so all
; workspace variables, pages and macros stay out of that pass.
!ifndef BUILD_UNINSTALLER

Var BiiBiiAgentWorkspaceDir
Var BiiBiiAgentWorkspaceEdit

!macro customInit
  ReadRegStr $0 HKCU "Software\BiiBiiAgent" "Workspace"
  ${If} $0 == ""
    StrCpy $BiiBiiAgentWorkspaceDir "$DOCUMENTS\BiiBiiAgent Workspace"
  ${Else}
    StrCpy $BiiBiiAgentWorkspaceDir "$0"
  ${EndIf}
  ${If} $BiiBiiAgentWorkspaceDir == ""
    StrCpy $BiiBiiAgentWorkspaceDir "$PROFILE\Documents\BiiBiiAgent Workspace"
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom BiiBiiAgentWorkspacePageCreate BiiBiiAgentWorkspacePageLeave
!macroend

Function BiiBiiAgentWorkspacePageCreate
  !insertmacro MUI_HEADER_TEXT "Agent 工作区" "选择 Agent 可以读写的唯一文件夹。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 28u "Agent 只能读写这个文件夹内的内容。绝对路径、..、盘符、网络路径和符号链接逃逸都会被拒绝。"
  Pop $0
  ${NSD_CreateDirRequest} 0 36u 100% 14u "$BiiBiiAgentWorkspaceDir"
  Pop $BiiBiiAgentWorkspaceEdit
  ${NSD_OnChange} $BiiBiiAgentWorkspaceEdit BiiBiiAgentWorkspaceChanged
  ${NSD_CreateBrowseButton} 0 58u 54u 15u "浏览..."
  Pop $0
  ${NSD_OnClick} $0 BiiBiiAgentWorkspaceBrowse
  nsDialogs::Show
FunctionEnd

Function BiiBiiAgentWorkspaceChanged
  Pop $0
  ${NSD_GetText} $BiiBiiAgentWorkspaceEdit $BiiBiiAgentWorkspaceDir
FunctionEnd

Function BiiBiiAgentWorkspaceBrowse
  Pop $0
  ${NSD_GetText} $BiiBiiAgentWorkspaceEdit $0
  nsDialogs::SelectFolderDialog "选择 Agent 工作区" "$0"
  Pop $1
  ${If} $1 != error
    ${NSD_SetText} $BiiBiiAgentWorkspaceEdit "$1"
    StrCpy $BiiBiiAgentWorkspaceDir "$1"
  ${EndIf}
FunctionEnd

Function BiiBiiAgentWorkspacePageLeave
  ${NSD_GetText} $BiiBiiAgentWorkspaceEdit $BiiBiiAgentWorkspaceDir
  ${If} $BiiBiiAgentWorkspaceDir == ""
    MessageBox MB_ICONEXCLAMATION|MB_OK "请选择 Agent 工作区文件夹。"
    Abort
  ${EndIf}
FunctionEnd

!macro customInstall
  CreateDirectory "$BiiBiiAgentWorkspaceDir"
  WriteRegStr HKCU "Software\BiiBiiAgent" "Workspace" "$BiiBiiAgentWorkspaceDir"
!macroend

!endif
