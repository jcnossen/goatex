; GOATeX for Windows: a per-user installer (no administrator rights).
; Installs a staged distribution into %LOCALAPPDATA%\Programs\GOATeX, adds a Start menu
; entry and an uninstaller, and (optional, on by default) opens .tex files with GOATeX.
; Build it with tools/build-windows-installer.sh DIST OUTPUT [VERSION].
Unicode true
ManifestDPIAware true

!ifndef DIST
  !error "Pass -DDIST=<the staged folder with goatex-desktop.exe>"
!endif
!ifndef OUTFILE
  !define OUTFILE "GOATeX-Setup-x64.exe"
!endif
!ifndef VERSION
  !define VERSION "dev"
!endif
!ifndef ASSETS
  !define ASSETS "../assets"
!endif
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GOATeX"
!define PROGID "GOATeX.tex"
!define EXE "goatex-desktop.exe"

Name "GOATeX"
OutFile "${OUTFILE}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\GOATeX"
InstallDirRegKey HKCU "Software\GOATeX" "InstallDir"
SetCompressor /SOLID lzma
; (the starters' preamble formats, preamble/*, are about 19 MB each and nearly the same:
; a window this large compresses each after the first to under a megabyte)
SetCompressorDictSize 64
BrandingText "GOATeX ${VERSION}"

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

!define MUI_ICON "${ASSETS}/goat.ico"
!define MUI_UNICON "${ASSETS}/goat.ico"
!define MUI_COMPONENTSPAGE_NODESC
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Start GOATeX"
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "GOATeX" SecApp
  SectionIn RO
  SetOutPath "$INSTDIR"
  ; (the shipped preamble formats are for this engine: an older install's would stay, unused)
  RMDir /r "$INSTDIR\preamble"
  File /r "${DIST}/*"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\GOATeX" "InstallDir" "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\GOATeX.lnk" "$INSTDIR\${EXE}"

  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "GOATeX"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "GOATeX"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" $0

  ; "Open with" lists GOATeX for .tex files.
  WriteRegStr HKCU "Software\Classes\Applications\${EXE}" "FriendlyAppName" "GOATeX"
  WriteRegStr HKCU "Software\Classes\Applications\${EXE}\shell\open\command" "" '"$INSTDIR\${EXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\${EXE}\SupportedTypes" ".tex" ""
SectionEnd

Section "Open .tex files with GOATeX" SecTex
  WriteRegStr HKCU "Software\Classes\${PROGID}" "" "LaTeX document"
  WriteRegStr HKCU "Software\Classes\${PROGID}\DefaultIcon" "" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "Software\Classes\${PROGID}\shell\open\command" "" '"$INSTDIR\${EXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\.tex\OpenWithProgids" "${PROGID}" ""
  ; The default for this user unless another default is set here. Windows may still ask
  ; once which app to use, when other apps also registered .tex (it lets no installer decide).
  ReadRegStr $0 HKCU "Software\Classes\.tex" ""
  ${If} $0 == ""
    WriteRegStr HKCU "Software\Classes\.tex" "" "${PROGID}"
  ${EndIf}
  ; Settings > Apps > Default apps > GOATeX.
  WriteRegStr HKCU "Software\GOATeX\Capabilities" "ApplicationName" "GOATeX"
  WriteRegStr HKCU "Software\GOATeX\Capabilities" "ApplicationDescription" "LaTeX editor with a live typeset page"
  WriteRegStr HKCU "Software\GOATeX\Capabilities\FileAssociations" ".tex" "${PROGID}"
  WriteRegStr HKCU "Software\RegisteredApplications" "GOATeX" "Software\GOATeX\Capabilities"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd

Section "Uninstall"
  ; Only what the installer put here (the list comes from the staged folder).
  !include "${UNLIST}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\GOATeX.lnk"

  ReadRegStr $0 HKCU "Software\Classes\.tex" ""
  ${If} $0 == "${PROGID}"
    DeleteRegValue HKCU "Software\Classes\.tex" ""
  ${EndIf}
  DeleteRegValue HKCU "Software\Classes\.tex\OpenWithProgids" "${PROGID}"
  DeleteRegKey /ifempty HKCU "Software\Classes\.tex\OpenWithProgids"
  DeleteRegKey /ifempty HKCU "Software\Classes\.tex"
  DeleteRegKey HKCU "Software\Classes\${PROGID}"
  DeleteRegKey HKCU "Software\Classes\Applications\${EXE}"
  DeleteRegValue HKCU "Software\RegisteredApplications" "GOATeX"
  DeleteRegKey HKCU "Software\GOATeX"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd
