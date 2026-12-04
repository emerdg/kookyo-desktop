!macro customInstall
  ; Libera o tráfego do app no Firewall do Windows (conexões WebRTC entre participantes).
  ; Remove antes as regras antigas com o nome Discórdia, se existirem.
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Discórdia (WebRTC)"'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Discórdia (WebRTC Out)"'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="Kookyö (WebRTC)" dir=in action=allow program="$INSTDIR\kookyo-desktop.exe" protocol=ANY enable=yes profile=ANY'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="Kookyö (WebRTC Out)" dir=out action=allow program="$INSTDIR\kookyo-desktop.exe" protocol=ANY enable=yes profile=ANY'
!macroend

!macro customUnInstall
  ; Remove as regras de firewall na desinstalação.
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Kookyö (WebRTC)"'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Kookyö (WebRTC Out)"'
!macroend
