Unicode true
RequestExecutionLevel user
Name "DevNow"
OutFile "${OUT}/DevNow-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\DevNow"
SetCompressor /SOLID lzma
!define Uninstall "Software\Microsoft\Windows\CurrentVersion\Uninstall\DevNow"

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section
    SetOutPath "$INSTDIR"
    File /oname=DevNow.exe "${OUT}/devnow-client.exe"
    File "${LOADER}"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    CreateShortcut "$SMPROGRAMS\DevNow.lnk" "$INSTDIR\DevNow.exe"
    WriteRegStr HKCU "${Uninstall}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${Uninstall}" "DisplayName" "DevNow"
    WriteRegStr HKCU "${Uninstall}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    Exec '"$INSTDIR\DevNow.exe"'
SectionEnd

Section "Uninstall"
    Delete "$SMPROGRAMS\DevNow.lnk"
    Delete "$INSTDIR\DevNow.exe"
    Delete "$INSTDIR\WebView2Loader.dll"
    Delete "$INSTDIR\Uninstall.exe"
    RMDir "$INSTDIR"
    DeleteRegKey HKCU "${Uninstall}"
SectionEnd
