; Tauri's NSIS installer only adds files: an overwrite install never clears
; the previous payload, so a stale resources/server/node_modules keeps
; shadowing the freshly installed one through Node's nearest-module
; resolution and crashes the server at import time (issue #72).
;
; NSIS_HOOK_PREINSTALL runs before the installer writes any file, after it
; has confirmed the app is not running. node_modules is pure payload —
; nothing writes into it at runtime — so dropping it here is always safe:
; the installer immediately writes a complete fresh tree over it.
;
; The same goes for the page cache (issue #149): the package ships no
; server\route-cache, Next writes one at runtime from the build's prerendered
; pages and reads it before them, so an upgrade would keep serving the old UI.
; desktop-server.cjs repeats this check on start for installs made before the
; hook existed.
!macro NSIS_HOOK_PREINSTALL
  RMDir /r "$INSTDIR\resources\server\node_modules"
  RMDir /r "$INSTDIR\resources\server\.next-desktop\server\route-cache"
!macroend

; Register dartbin-pi:// URL scheme under HKCU so terminal one-liners work on Windows.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\dartbin-pi" "" "URL:DartBin Pi Protocol"
  WriteRegStr HKCU "Software\Classes\dartbin-pi" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\dartbin-pi\DefaultIcon" "" "$INSTDIR\${MAINBINARYNAME}.exe,0"
  WriteRegStr HKCU "Software\Classes\dartbin-pi\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\dartbin-pi"
!macroend
