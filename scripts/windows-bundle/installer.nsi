; ZhiPane Windows Installer (NSIS MUI2, Simplified Chinese, user-level)
Unicode true
SetCompressor /SOLID lzma
SetCompressorDictSize 64

!include "MUI2.nsh"

!define APP_NAME "ZhiPane 知行台"
!define APP_SHORT "ZhiPane"
!define APP_VERSION "0.1.0"
!define APP_PUBLISHER "ZhiPane"
!define APP_EXE "ZhiPane.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ZhiPane"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "ZhiPane-Setup-${APP_VERSION}.exe"
InstallDir "$LOCALAPPDATA\Programs\${APP_SHORT}"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user

Function .onInit
  InitPluginsDir
FunctionEnd

Function un.onInit
  InitPluginsDir
FunctionEnd

!define MUI_ICON "ZhiPane.ico"
!define MUI_UNICON "ZhiPane.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_UNABORTWARNING
!define MUI_UNFINISHPAGE_NOAUTOCLOSE

; --- Chinese UI strings ---
!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${APP_NAME}"
!define MUI_WELCOMEPAGE_TEXT "$\r$\n${APP_NAME} 是集任务、知识笔记与常用导航于一体的个人工作台。$\r$\n$\r$\n本程序会在安装目录内自带本地数据库与服务，无需额外安装 PostgreSQL 或 Docker，数据全部保存在本机。$\r$\n$\r$\n$\r$\n点击“下一步”继续安装。"
!define MUI_DIRECTORYPAGE_TEXT_TOP "选择 ${APP_NAME} 的安装目录。程序、数据库与配置都将保存在此目录下：$\r$\n（建议保留默认路径，或选择有写入权限的目录）"
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "安装完成"
!define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "安装中断"
!define MUI_FINISHPAGE_TITLE "安装完成，正在打开 ${APP_SHORT}"
!define MUI_FINISHPAGE_TEXT "服务已启动，浏览器将自动打开 ${APP_SHORT}。$\r$\n首次打开请注册账号（首位用户为管理员）。$\r$\n$\r$\n您可随时通过桌面快捷方式或开始菜单启动，右键托盘图标可退出程序。"
!define MUI_UNWELCOMEPAGE_TITLE "卸载 ${APP_NAME}"
!define MUI_UNWELCOMEPAGE_TEXT "将移除程序文件与快捷方式。$\r$\n$\r$\n安装目录下的 data 文件夹（数据库、配置与日志）会保留，以便日后重装时继续使用。"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "即将卸载 ${APP_NAME}。data 数据目录将被保留。"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_WELCOME
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "安装" SecInstall
  ; Stop any running instance belonging to this install directory BEFORE
  ; overwriting files, otherwise Windows locks ZhiPane.exe / runtime DLLs.
  ; stop-app.ps1 only targets processes whose executable path is under $INSTDIR.
  SetOutPath "$PLUGINSDIR"
  File "stop-app.ps1"
  nsExec::ExecToStack 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\stop-app.ps1" "$INSTDIR"'
  Pop $0
  Pop $1

  SetOutPath "$INSTDIR"
  File /r "app\*"

  ; Shortcuts
  CreateDirectory "$SMPROGRAMS\${APP_SHORT}"
  CreateShortcut "$SMPROGRAMS\${APP_SHORT}\${APP_SHORT}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\ZhiPane.ico"
  CreateShortcut "$SMPROGRAMS\${APP_SHORT}\卸载 ${APP_SHORT}.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${APP_SHORT}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\ZhiPane.ico"

  ; Uninstaller + registry metadata
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME} ${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\ZhiPane.ico"
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  ; Launch and wait until the web service is ready (ready marker written
  ; right after the browser opens). This keeps the installer on the progress
  ; page — Finish/Close is only reachable once the app is usable.
  DetailPrint "正在启动 ${APP_SHORT} 本地服务，首次启动需要初始化数据库，请稍候..."
  Delete "$INSTDIR\data\ready"
  Exec '"$INSTDIR\${APP_EXE}"'

  StrCpy $1 0
  WaitLoop:
    IfFileExists "$INSTDIR\data\ready" WaitDone
    IntCmp $1 240 0 WaitTick WaitTimeout   ; 240 * 500ms = 120s
    WaitTick:
      Sleep 500
      IntOp $1 $1 + 1
      Goto WaitLoop
    WaitTimeout:
      DetailPrint "启动超时：服务未在 120 秒内就绪，请查看 $INSTDIR\data\logs\launcher.log"
      Goto WaitDone
  WaitDone:
    IfFileExists "$INSTDIR\data\ready" 0 +3
      DetailPrint "服务已就绪，浏览器已打开。"
SectionEnd

; NSIS requires the "un." prefix so this section is compiled into Uninstall.exe
; only — without it, the installer itself runs these Delete commands at the end.
Section "un.卸载" un.SecUninstall
  ; Gracefully stop only our own processes (by executable path under $INSTDIR).
  SetOutPath "$PLUGINSDIR"
  File "stop-app.ps1"
  nsExec::ExecToStack 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\stop-app.ps1" "$INSTDIR"'
  Pop $0
  Pop $1

  Delete "$SMPROGRAMS\${APP_SHORT}\${APP_SHORT}.lnk"
  Delete "$SMPROGRAMS\${APP_SHORT}\卸载 ${APP_SHORT}.lnk"
  RMDir "$SMPROGRAMS\${APP_SHORT}"
  Delete "$DESKTOP\${APP_SHORT}.lnk"

  ; Delete program files but preserve the data directory (database/config/logs).
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\ZhiPane.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir /r "$INSTDIR\runtime"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
