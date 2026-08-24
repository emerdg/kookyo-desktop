!macro customInstall
  ; Adiciona regra de firewall para permitir tráfego UDP/TCP do app (WebRTC)
  ; Executa com privilégios de administrador
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="Discórdia (WebRTC)" dir=in action=allow program="$INSTDIR\discordia-desktop.exe" protocol=ANY enable=yes profile=ANY'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="Discórdia (WebRTC Out)" dir=out action=allow program="$INSTDIR\discordia-desktop.exe" protocol=ANY enable=yes profile=ANY'
!macroend

!macro customUnInstall
  ; Remove regras de firewall na desinstalação
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Discórdia (WebRTC)"'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Discórdia (WebRTC Out)"'
!macroend