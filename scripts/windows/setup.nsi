Unicode true
RequestExecutionLevel user
ManifestDPIAware true
CRCCheck force
SetCompressor zlib
Name "Widixo"
OutFile "Widixo-Setup-${VERSION}.exe"
InstallDir "$LOCALAPPDATA\Programs\Widixo"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Widixo"
VIAddVersionKey "FileDescription" "Widixo Setup"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Widixo contributors"

!include "MUI2.nsh"
!include "x64.nsh"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Widixo"
!define MUI_ICON "widixo.ico"
!define MUI_UNICON "widixo.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\app\Widixo.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var Stage
Var Backup

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "Widixo requires 64-bit Windows." /SD IDOK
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

Section "Widixo"
  ; Never replace another program's files or an unregistered installation.
  ${If} ${FileExists} "$INSTDIR\app\*.*"
    ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
    ${If} $0 != $INSTDIR
    ${OrIfNot} ${FileExists} "$INSTDIR\app\Uninstall.exe"
      MessageBox MB_ICONSTOP|MB_OK "The Widixo application folder is already in use." /SD IDOK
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
  File /r "Widixo\*"
  WriteUninstaller "$Stage\Uninstall.exe"
  IfErrors failed

  ; A failed network or verification step leaves the previous version in place.
  DetailPrint "Preparing yt-dlp, FFmpeg and FFprobe..."
  prepare:
    ClearErrors
    ExecWait '"$Stage\Widixo.exe" --prepare-tools' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "Widixo couldn't download or verify the media tools. Check your connection and try again." /SD IDCANCEL IDRETRY prepare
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
  Rename "$Stage" "$INSTDIR\app"
  ${If} ${Errors}
    ${If} $Backup != ""
      Rename "$Backup" "$INSTDIR\app"
    ${EndIf}
    Goto failed
  ${EndIf}
  StrCpy $Stage ""

  WriteRegStr HKCU "${KEY}" "DisplayName" "Widixo"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "Publisher" "Widixo"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\app\Widixo.exe"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\app\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\app\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  CreateDirectory "$SMPROGRAMS\Widixo"
  ${IfNot} ${FileExists} "$SMPROGRAMS\Widixo\Widixo.lnk"
    CreateShortcut "$SMPROGRAMS\Widixo\Widixo.lnk" "$INSTDIR\app\Widixo.exe"
    WriteRegDWORD HKCU "${KEY}" "StartMenuShortcut" 1
  ${EndIf}
  ${IfNot} ${FileExists} "$DESKTOP\Widixo.lnk"
    CreateShortcut "$DESKTOP\Widixo.lnk" "$INSTDIR\app\Widixo.exe"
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
    MessageBox MB_ICONSTOP|MB_OK "Close Widixo and check that the application folder is writable, then try again." /SD IDOK
    Call Cleanup
    Abort
  done:
SectionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext current
  SetOutPath "$TEMP"
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ; A superseded build removes only its own application files.
  ${If} "$0\app" == $INSTDIR
    ReadRegDWORD $1 HKCU "${KEY}" "StartMenuShortcut"
    ${If} $1 == 1
      Delete "$SMPROGRAMS\Widixo\Widixo.lnk"
      RMDir "$SMPROGRAMS\Widixo"
    ${EndIf}
    ReadRegDWORD $1 HKCU "${KEY}" "DesktopShortcut"
    ${If} $1 == 1
      Delete "$DESKTOP\Widixo.lnk"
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
