# Docker-Socket-Proxy mit eigener Allowlist, eingebacken statt eingehängt.
# Gebraucht für Coolify (reference/docker-compose.control.coolify.yml): Dort zeigt ein
# relativer Bind-Mount nicht auf die Repo-Dateien, der Proxy liefe ohne Allowlist.
# Die Version muss zu docker-compose.yml passen (tecnativa/docker-socket-proxy:v0.5.0).
#
# PROXY_UNIX_SOCKET (nur Coolify-Vorlage): Coolify hängt jeden Dienst an das Netz der
# Ressource, ein TCP-Port 2375 ohne Anmeldung wäre dort für alle Dienste erreichbar. Ist das
# Argument gesetzt, lauscht haproxy auf KEINEM TCP-Port, sondern nur auf diesem Unix-Socket
# (Rechte 666: mit cap_drop ALL kann haproxy den Besitzer nicht ändern, ein Gruppenrecht für die
# UID 10002 des Backup-Agents ginge nicht). Zugriff hat, wer das benannte Volume einhängt;
# das sind nur Proxy und Agent. Die Allowlist bleibt unverändert,
# ersetzt wird nur die `bind`-Zeile der Vorlage. Leer = unverändert (wie docker-compose.yml).
FROM tecnativa/docker-socket-proxy:v0.5.0
ARG PROXY_UNIX_SOCKET=
COPY haproxy.cfg.template /usr/local/etc/haproxy/haproxy.cfg.template
RUN set -e; f=/usr/local/etc/haproxy/haproxy.cfg.template; \
    if [ -n "$PROXY_UNIX_SOCKET" ]; then \
      echo "$PROXY_UNIX_SOCKET" | grep -Eq '^/[A-Za-z0-9_./-]+$'; \
      mkdir -p "$(dirname "$PROXY_UNIX_SOCKET")"; \
      sed "s|^    bind \${BIND_CONFIG}\$|    bind unix@$PROXY_UNIX_SOCKET mode 666|" "$f" > /tmp/t; \
      grep -q "^    bind unix@$PROXY_UNIX_SOCKET mode 666\$" /tmp/t; \
      cat /tmp/t > "$f"; rm /tmp/t; \
    fi
