Unicode true
RequestExecutionLevel user
ManifestDPIAware true
CRCCheck force
SetCompressor zlib
Name "${PRODUCT}"
OutFile "${SETUP}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "FileDescription" "${PRODUCT} Setup"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "${COMPANY}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "x64.nsh"
!include "Win\WinError.nsh"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT}"
!define MUI_ICON "widixo.ico"
!define MUI_UNICON "widixo.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\app\${PRODUCT}.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
Page custom OfferCodex ChooseCodex
Page instfiles PrepareCodex
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var Stage
Var Backup
Var MissingCodex
Var CodexCheckbox
Var InstallCodex

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "${PRODUCT} requires 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  SetShellVarContext current
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ${If} $0 != ""
    StrCpy $INSTDIR $0
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0)'
FunctionEnd

Function Cleanup
  SetOutPath "$TEMP"
  ${If} $Stage != ""
    RMDir /r "$Stage"
    Delete "$Stage"
    StrCpy $Stage ""
  ${EndIf}
  RMDir "$INSTDIR"
FunctionEnd

Function .onInstFailed
  Call Cleanup
FunctionEnd

Section "${PRODUCT}" Main
  ; Never replace another program's files or an unregistered installation.
  ${If} ${FileExists} "$INSTDIR\app\*.*"
    ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
    ${If} $0 != $INSTDIR
    ${OrIfNot} ${FileExists} "$INSTDIR\app\Uninstall.exe"
      MessageBox MB_ICONSTOP|MB_OK "The ${PRODUCT} application folder is already in use." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ClearErrors
  CreateDirectory "$INSTDIR"
  IfErrors failed
  GetTempFileName $Stage "$INSTDIR"
  IfErrors failed
  Delete "$Stage"
  SetOutPath "$Stage"
  File /r "${PRODUCT}\*"
  WriteUninstaller "$Stage\Uninstall.exe"
  IfErrors failed

  ; A failed network or verification step leaves the previous version in place.
  DetailPrint "Preparing yt-dlp, FFmpeg and FFprobe..."
  prepare:
    ClearErrors
    ExecWait '"$Stage\${PRODUCT}.exe" --prepare-tools --check-codex' $0
    ${If} ${Errors}
      StrCpy $0 1
    ${EndIf}
    ${If} $0 == 2
      StrCpy $MissingCodex 1
    ${ElseIf} $0 != 0
      MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "${PRODUCT} couldn't download or verify the media tools. Check your connection and try again." /SD IDCANCEL IDRETRY prepare
      Call Cleanup
      Abort
    ${EndIf}

  SetOutPath "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\app\Uninstall.exe"
    GetTempFileName $Backup "$INSTDIR"
    IfErrors failed
    Delete "$Backup"
    Rename "$INSTDIR\app" "$Backup"
    IfErrors failed
  ${EndIf}
  ; Windows can still hold files in the staged app after --prepare-tools exits.
  ; Match the launcher's exit wait and polling interval. MoveFile never replaces
  ; an existing destination, and reports the reason for a failed rename.
  System::Call 'kernel32::GetTickCount() i.r2'
  publish:
  System::Call 'kernel32::MoveFileW(w "$Stage", w "$INSTDIR\app") i.r0 ?e'
  Pop $1
  ${If} $0 == 0
    ${If} $1 == ${ERROR_ACCESS_DENIED}
    ${OrIf} $1 == ${ERROR_SHARING_VIOLATION}
    ${OrIf} $1 == ${ERROR_LOCK_VIOLATION}
      System::Call 'kernel32::GetTickCount() i.r1'
      IntOp $1 $1 - $2
      ${If} $1 < 60000
        Sleep 200
        Goto publish
      ${EndIf}
    ${EndIf}
    ${If} $Backup != ""
      Rename "$Backup" "$INSTDIR\app"
    ${EndIf}
    Goto failed
  ${EndIf}
  StrCpy $Stage ""

  WriteRegStr HKCU "${KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "Publisher" "${COMPANY}"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\app\${PRODUCT}.exe"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\app\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\app\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  CreateDirectory "$SMPROGRAMS\${PRODUCT}"
  ${IfNot} ${FileExists} "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk"
    CreateShortcut "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk" "$INSTDIR\app\${PRODUCT}.exe"
    WriteRegDWORD HKCU "${KEY}" "StartMenuShortcut" 1
  ${EndIf}
  ${IfNot} ${FileExists} "$DESKTOP\${PRODUCT}.lnk"
    CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\app\${PRODUCT}.exe"
    WriteRegDWORD HKCU "${KEY}" "DesktopShortcut" 1
  ${EndIf}

  ; Each previous build knows exactly which hashed assets it owns.
  ${If} $Backup != ""
    ExecWait '"$Backup\Uninstall.exe" /S _?=$Backup'
    Delete "$Backup\Uninstall.exe"
    RMDir "$Backup"
  ${EndIf}
  Goto done
  failed:
    MessageBox MB_ICONSTOP|MB_OK "Close ${PRODUCT} and check that the application folder is writable, then try again." /SD IDOK
    Call Cleanup
    Abort
  done:
SectionEnd

; The optional download runs in its own progress step before launching the editor.
; Silent installs never select this section.
Section /o "Codex CLI" Codex
  DetailPrint "Downloading and verifying Codex CLI..."
  retryCodex:
    ClearErrors
    ExecWait '"$INSTDIR\app\${PRODUCT}.exe" --install-codex' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      MessageBox MB_ICONEXCLAMATION|MB_YESNO "Codex CLI couldn't be installed. Retry the download?" /SD IDNO IDYES retryCodex
    ${EndIf}
SectionEnd

Function OfferCodex
  ${If} $MissingCodex != 1
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "Optional tools" ""
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateCheckbox} 0 0 100% 14u "Install Codex CLI"
  Pop $CodexCheckbox
  ; The editor is already installed. Continuing with the box clear simply finishes.
  GetDlgItem $0 $HWNDPARENT 1
  ${NSD_SetText} $0 "$(^NextBtn)"
  GetDlgItem $0 $HWNDPARENT 2
  EnableWindow $0 0
  nsDialogs::Show
FunctionEnd

Function ChooseCodex
  ${NSD_GetState} $CodexCheckbox $InstallCodex
FunctionEnd

Function PrepareCodex
  ${If} $InstallCodex != ${BST_CHECKED}
    Abort
  ${EndIf}
  SectionSetFlags ${Main} 0
  SectionSetFlags ${Codex} ${SF_SELECTED}
  !insertmacro MUI_HEADER_TEXT "Installing Codex CLI" ""
FunctionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext current
  SetOutPath "$TEMP"
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ; A superseded build removes only its own application files.
  ${If} "$0\app" == $INSTDIR
    ReadRegDWORD $1 HKCU "${KEY}" "StartMenuShortcut"
    ${If} $1 == 1
      Delete "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk"
      RMDir "$SMPROGRAMS\${PRODUCT}"
    ${EndIf}
    ReadRegDWORD $1 HKCU "${KEY}" "DesktopShortcut"
    ${If} $1 == 1
      Delete "$DESKTOP\${PRODUCT}.lnk"
    ${EndIf}
    DeleteRegKey HKCU "${KEY}"
  ${EndIf}
  !include "remove.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  ${If} "$0\app" == $INSTDIR
    RMDir "$0"
  ${EndIf}
SectionEnd
