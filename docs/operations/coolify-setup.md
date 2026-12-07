# Coolify einrichten

saas-instant legt Instanzen über eine Schnittstelle (`Provisioner`) an. In v1
gibt es genau einen Anbieter: **Coolify** (v4, API unter `/api/v1`). Dieses
Dokument beschreibt zwei Dinge: wie die Verwaltung selbst in Coolify läuft und wie
sie Coolify bedient, um Kundeninstanzen anzulegen.

Die Anbindung spricht Coolify über die HTTP-API an und kennt nur diese Aufrufe:
Anwendungen und Version lesen, Anwendung anlegen, Umgebungsvariablen setzen,
Domäne setzen, ausrollen, Deployment abfragen, Anwendung stoppen. Genau **ein**
Aufruf löscht: `DELETE /applications/{uuid}` samt Volumes, 14 Tage nach der
Archivierung einer Instanz (Regel R1/R4, siehe [security-model.md](security-model.md)).
Die Pfade stammen aus `reference/provision-tenant.py`, dem Referenzskript für den
Ablauf. Die automatischen Tests laufen gegen eine Attrappe von Coolify. **Das
erste echte Anlegen ist deshalb zugleich der Testfall.** Abschnitt 5 beschreibt,
wie man das Risiko klein hält.

## Hinweis: Update auf einen Release-Tag

Das Update einer Instanz setzt `git_branch` der Anwendung per `PATCH /applications/{uuid}` auf den Tag (`vX.Y.Z`) und stößt dann das Ausrollen an. Dass Coolify einen Tag in `git_branch` annimmt, ist noch nicht gegen eine echte Coolify-Installation belegt; vor dem ersten Einsatz mit einer Wegwerf-Instanz prüfen. Fällt es durch, wäre `git_commit_sha` der Ausweg. Die Verwaltung braucht dafür nur Schreibrecht auf Anwendungen, kein neues Recht.

## 1. Was vorher stehen muss

- Eine laufende Coolify-Installation mit einem Server, einem Projekt und einer
  Umgebung (üblicherweise `production`).
- Nur bei einem **privaten Repository** (`git@`/ssh): ein **Deploy-Key** in
  Coolify, der lesend am Git-Repository mit der Instanz-Compose hängt. Bei
  einem öffentlichen https-Repository legt die Verwaltung die Anwendung über
  `/applications/public` an, ein Deploy-Key ist dafür nicht nötig. Ein https-Repository muss öffentlich
  lesbar sein; ein privates Repository tragen Sie als `git@`/ssh-Adresse mit Deploy-Key ein.
- Ein **Wildcard-DNS-Eintrag** `*.<basisdomäne>` je App auf den Server (Abschnitt 2, Schritt 1).
- Die **Instanz-Compose** im Git-Repository (Vorlage: `docker-compose.coolify.yml`,
  angepasst auf die Software). Der Dienst, an dem die Domäne hängt, heißt `web`.
- Die Software erfüllt den Instanz-Vertrag ([../instance-contract.md](../instance-contract.md)).
- Ein Postausgang, den alle Instanzen gemeinsam nutzen (Abschnitt 3).

## 2. Erstinstallation in Coolify

Vorlage ist `reference/docker-compose.control.coolify.yml`. Sie hat dieselben sieben
Dienste wie `docker-compose.yml` (`control-db`, `control-api`, `control-web`,
`invoice-renderer`, `backup-agent`, `control-db-roles`, `docker-socket-proxy`); jeder
Unterschied steht mit Begründung in Abschnitt 8. Coolifys Traefik terminiert TLS und
routet die am Dienst `control-web` gesetzte Domain auf `control-web:80`. Der nginx dort
liefert die Oberfläche und leitet `/api` an `control-api` weiter. Alle anderen Dienste
bleiben intern.

Die Beispiele nennen die Verwaltung `apps.green-horizons.eu`, die Apps `hysocial.de` und
`termind.de` und den Server `apps-coolify-01`. Ersetzen Sie sie durch Ihre eigenen Namen.
Was Sie dazu brauchen: Voraussetzungen aus Abschnitt 1 (Coolify mit Projekt und Umgebung;
Deploy-Key nur bei privatem Repository), SSH-Zugang zum Server und ein Postausgang mit Absenderbindung (Froxlor).

**Ehrlicher Stand:** Die Vorlage ist mit `docker compose config` und den Tests geprüft,
aber noch nicht auf einem echten Coolify-Server gelaufen. Was nur dort prüfbar ist, steht
in Schritt 9.

### Schritte

1. **DNS einrichten.** Beim DNS-Anbieter je Name einen A-Eintrag (und AAAA, wenn der
   Server IPv6 hat) auf die IP von `apps-coolify-01` setzen:
   - `apps.green-horizons.eu`
   - `*.hysocial.de` (Wildcard, für `<kunde>.hysocial.de`)
   - `*.termind.de`
   - später ein Wildcard je weitere App (etwa SozioLog)

   Prüfen: `dig +short apps.green-horizons.eu` und `dig +short irgendwas.hysocial.de`
   liefern beide die Server-IP. Ein Wildcard deckt auch die Hauptdomain nicht ab; wer
   `hysocial.de` selbst braucht, legt sie zusätzlich an.

2. **Zertifikate verstehen und Port 80 öffnen.** Traefik holt die Zertifikate per
   **HTTP-01** bei Let's Encrypt. Das hat drei Folgen:
   - Jede Kundensubdomain bekommt beim Ausrollen **ihr eigenes** Zertifikat. Mit HTTP-01
     gibt es kein Wildcard-Zertifikat (das ginge nur über DNS-01 mit API-Zugang zum
     DNS-Anbieter, hier nicht eingerichtet). Die Wildcard-DNS-Einträge aus Schritt 1
     sorgen nur dafür, dass der Name den Server erreicht.
   - **Port 80 muss von außen offen sein** (Firewall des Servers und des Anbieters), sonst
     scheitert die Prüfung, und die Seite zeigt ein selbstsigniertes Zertifikat. Port 443
     natürlich auch.
   - Let's Encrypt hat **Ratenlimits** (unter anderem je registrierter Domain neue
     Zertifikate pro Woche und eine Grenze für wiederholte Ausstellung desselben Namens).
     Aktuelle Werte: <https://letsencrypt.org/docs/rate-limits/>. Wer in kurzer Zeit
     viele Test-Instanzen mit demselben Namen anlegt und löscht, läuft hinein. Legen Sie
     Testinstanzen darum sparsam an und nutzen Sie für Übungen verschiedene Namen.
     Dauert ein Zertifikat länger, hilft „Erneut prüfen“ an der Instanzkarte (Abschnitt 6).

3. **Server vorbereiten: Manifest-Verzeichnis.** Die Verwaltung liest ihre Manifeste aus
   einem Verzeichnis auf dem Host (die Vorlage hängt `/data/saas-instant/manifests` nur
   lesend ein). Es gibt in Coolify kein `install.sh`, also legen Sie es per SSH an. Fehlt
   das Verzeichnis, startet `control-api` absichtlich nicht (kein leeres Verzeichnis, keine
   Beispieldaten). Vorlage ist `manifest.example` aus diesem Repository:

   ```bash
   sudo mkdir -p /data/saas-instant/manifests/apps
   # Dateien aus dem Repository auf den Server kopieren (scp, rsync oder git clone), dann:
   sudo cp manifest.example/admin.yaml /data/saas-instant/manifests/admin.yaml
   sudo cp manifest.example/apps/beispiel-app.yaml /data/saas-instant/manifests/apps/hysocial.yaml
   sudo cp manifest.example/apps/beispiel-app.yaml /data/saas-instant/manifests/apps/termind.yaml
   ```

   Danach je Datei anpassen (Beschreibung aller Felder: [../manifest.md](../manifest.md)):
   - `admin.yaml`: Absender, Impressum, Rechnungsaussteller. `provisioning.ownApplications`:
     der Name der Coolify-Anwendung der Verwaltung selbst, damit der Abgleich sie nicht als
     verwaist meldet.
   - `apps/hysocial.yaml` und `apps/termind.yaml`: der Dateiname **muss** zu `product.slug`
     passen. Je App `provisioning.instanceDomainBase` (`hysocial.de` bzw. `termind.de`),
     `provisioning.repository` und `provisioning.composePath` der Instanz-Compose.
     Für die Sicherung `provisioning.backup.composeProjectPattern: "{applicationId}"`,
     denn unter Coolify heißt das Compose-Projekt einer Instanz nach der UUID der
     Anwendung, nicht nach der Subdomain.
   - Die Domain der Instanzen steht **nur** hier je App, nicht in der Umgebung
     (`CONTROL_INSTANCE_BASE_DOMAIN` bleibt leer, siehe Schritt 7 und Abschnitt 3).

   Rechte, damit der Container (Benutzer `node`) die Dateien lesen kann:
   `sudo chmod -R a+rX /data/saas-instant/manifests`. Geheimnisse gehören **nicht** in die
   Manifeste (sie liegen im Klartext in der Datenbank und in Sicherungen).

4. **Postfächer in Froxlor anlegen.** Der Postausgang ist ein Postfix mit
   Absenderbindung: Das angemeldete Konto darf nur unter **eigenen** Adressen einliefern,
   sonst weist er jede Mail mit `553 Sender address rejected` ab (und nach außen sieht man
   nichts davon). Alle Mails der Verwaltung laufen über **eine** Anmeldung (`SMTP_USER`).
   Mindestens nötig:
   - Postfach `noreply@green-horizons.eu`: das Konto für `SMTP_USER` und `SMTP_FROM`.
     Auf demselben Konto laufen auch die Mails der Kundeninstanzen
     (`CONTROL_INSTANCE_SMTP_*`; ein eigenes Konto geht, ist aber nicht nötig).

   Optional, nur wenn Sie getrennte Absender wollen. Jede dieser Adressen muss in Froxlor
   existieren (Postfach, oder Alias, das dem Konto zugeordnet ist), **bevor** Sie sie in
   Schritt 7 eintragen, und liegt auf `MAIL_DOMAIN`:
   `MAIL_SENDER_INVOICE` (Rechnungen), `MAIL_SENDER_BROADCAST` (Rundmail),
   `MAIL_RETURN_PATH` (Rückläufer; muss **gelesen** werden), dazu `MAIL_REPLY_TO` und
   `MAIL_UNSUBSCRIBE_MAILTO` (kein Sender-Check, aber ein Mensch muss mitlesen).
   Ohne diese Werte nutzen Rechnung, Rundmail und Rückweg `SMTP_FROM`. Beim Start bricht
   die Verwaltung ab, wenn `SMTP_FROM`, `MAIL_SENDER_*` oder `MAIL_RETURN_PATH` nicht auf
   `MAIL_DOMAIN` liegen. SPF, DMARC und DKIM der Domain: [billing.md](billing.md), Abschnitt 6.

5. **Coolify-API-Token und UUIDs.** Die Verwaltung braucht ein eigenes Token und drei
   Kennungen (Server, Projekt, Umgebung; Deploy-Key nur bei privatem Repository).
   1. API einschalten, falls aus: in Coolify *Settings → Advanced → API Access*. Ist dort
      eine Liste erlaubter IP-Adressen gesetzt, muss die Adresse des Verwaltungs-Containers
      im Coolify-Netz dazugehören, sonst bleibt sie leer.
   2. *Keys & Tokens → API tokens*: neues Token, Name zum Beispiel `verwaltung`. Rechte,
      Löschrecht und Gründe: Abschnitt 3 („API-Token“). Das Token wird nur **einmal**
      angezeigt; sofort in den Passwortmanager.
   3. UUIDs über die Oberfläche (sie stehen in der Adresszeile: `/server/<uuid>`,
      `/project/<uuid>`, *Keys & Tokens → Private Keys →* Schlüssel öffnen) oder per
      `curl` auf dem Server. Das Token nicht in die Shell-Historie schreiben (Leerzeichen
      vor dem Befehl, oder Variable aus einer Datei lesen):

      ```bash
       read -rs TOKEN                                   # Token einfügen, Enter
       API=http://localhost:8000/api/v1
       curl -s -H "Authorization: Bearer $TOKEN" $API/version
       curl -s -H "Authorization: Bearer $TOKEN" $API/servers        | jq '.[] | {name, uuid}'
       curl -s -H "Authorization: Bearer $TOKEN" $API/projects       | jq '.[] | {name, uuid}'
       curl -s -H "Authorization: Bearer $TOKEN" $API/security/keys  | jq '.[] | {name, uuid}'
       curl -s -H "Authorization: Bearer $TOKEN" $API/projects/<projekt-uuid> | jq '.environments[] | .name'
      ```

      `/version` antwortet mit der Version; `401` heißt Token falsch. Ältere Coolify-Versionen
      führen die Schlüssel unter `/private-keys`. Ohne `jq` die rohe Antwort lesen.
      Die Umgebung heißt üblicherweise `production`.

6. **Ressource in Coolify anlegen.**
   1. *Projects →* Ihr Projekt *→* Umgebung `production` *→ + New Resource →* Git-Quelle
      (privates Repository mit Deploy-Key, oder öffentlich), Server `apps-coolify-01`.
   2. Repository und Branch (`main`) eintragen.
   3. **Build Pack: Docker Compose.** **Base Directory** `/`, **Docker Compose Location**
      `/reference/docker-compose.control.coolify.yml`. **Base Directory `/` ist Pflicht:**
      Alle Pfade in der Datei (`build.context`, `dockerfile`) gelten ab der Repo-Wurzel,
      mit einem anderen Wert findet der Bau nichts. Lokal löst Compose sie relativ zur
      Datei auf; Prüfen deshalb nur mit `docker compose --project-directory . -f
      reference/docker-compose.control.coolify.yml config`.
   4. Weiter. Coolify liest die Datei und listet die Dienste.
   5. Am Dienst **`control-web`** die Domain `https://apps.green-horizons.eu` eintragen. An
      **keinen anderen Dienst** eine Domain setzen.
   6. In den Einstellungen der Ressource **„Connect to predefined network“ AUS lassen**.
      Die Einstellung hängt alle Dienste an das gemeinsame Netz aller Coolify-Anwendungen,
      auch Datenbank und Docker-Proxy. Die Vorlage setzt keine eigenen Netze: Den Docker-Proxy
      schützt ein Unix-Socket statt eines Netzes, die Coolify-API erreicht `control-api` über
      den Host (beides Abschnitt 8).
   7. Noch **nicht** ausrollen.

7. **Umgebungsvariablen setzen** (Reiter *Environment Variables* der Ressource). Coolify
   legt nach dem Lesen der Datei die Variablen der Tabelle an. **Jede Pflichtvariable
   vor dem ersten Ausrollen setzen;** leer ist nie ein gültiger Wert (Hintergrund:
   Abschnitt 4). Geheimnisse in Coolify **nicht als Build-Variable** markieren, nur zur
   Laufzeit (sonst stehen sie im Deploy-Log). Geheimnisse erzeugen Sie selbst:

   ```bash
   openssl rand -hex 32     # je Geheimnis ein eigener Wert, nicht wiederverwenden
   ```

   | Variable | | Wert und Wirkung |
   |---|---|---|
   | `CONTROL_POSTGRES_PASSWORD` | Pflicht | Geheimnis. Leer: die Datenbank startet bei der **ersten** Einrichtung des Volumes nicht. Ein bestehendes Volume behält sein altes Passwort, ein späteres Ändern der Variable hilft dort nicht |
   | `JWT_SECRET` | Pflicht | Geheimnis, mindestens 32 Zeichen, sonst startet `control-api` nicht |
   | `CONTROL_CONFIG_KEY` | Pflicht | Geheimnis, mindestens 32 Zeichen, sonst startet `control-api` nicht. **Getrennt vom Datenbank-Dump aufbewahren;** wer ihn tauscht, verliert die verschlüsselten Werte |
   | `BACKUP_AGENT_SECRET` | Pflicht | Geheimnis, mindestens 32 Zeichen. Signiert die Anfragen an den Agenten, gilt auf dem Coolify-Host als Root-gleich (Abschnitt 8) |
   | `BACKUP_REPORT_KEY` | Pflicht | Geheimnis, mindestens 32 Zeichen. Leer: der Agent startet trotzdem, aber die Meldewege antworten 404, es gibt keine Sicherung |
   | `AGENT_STATE_KEY` | Pflicht | Geheimnis, mindestens 32 Zeichen. Leer: der Agent startet nicht |
   | `BACKUP_DB_PASSWORD` | Pflicht | Geheimnis. Passwort der Leserolle `backup_agent`. Leer: `control-db-roles` endet trotzdem mit 0 und löscht das Passwort der Rolle, die Anmeldung des Agenten über das Netz scheitert |
   | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | Pflicht | Postausgang aus Schritt 4. Port 465 = SMTPS, 587 = STARTTLS. Ohne `SMTP_HOST` kommen keine Anmeldecodes an |
   | `SMTP_FROM` | Pflicht, **von Hand anlegen** | z. B. `Verwaltung <noreply@green-horizons.eu>`. Die Vorlage reicht ihn nur durch, ohne Vorgabe: ungesetzt gelten `mail.senderName` und `mail.senderAddress` im Admin-Manifest; **gesetzt, auch leer, überstimmt er das Manifest** (leer ergäbe einen leeren Absender, nie leer anlegen). Die Adresse muss in Froxlor als Postfach des Kontos `SMTP_USER` existieren (Schritt 4), sonst weist der Postausgang jede Mail ab |
   | `MAIL_DOMAIN` | Pflicht, entweder oder | Entweder im Admin-Manifest `mail.domain: green-horizons.eu` setzen oder in Coolify von Hand `MAIL_DOMAIN=green-horizons.eu` anlegen. Ohne beides gilt die Domain der Manifest-Absenderadresse. Gesetzt überstimmt die Variable das Manifest. Alle Absender liegen auf dieser Domain |
   | `CONTROL_INSTANCE_SMTP_HOST`, `_PORT`, `_USER`, `_PASS`, `_FROM` | Pflicht für Instanzen | Geteilter Postausgang aller Kundeninstanzen. Ohne `_HOST` und `_FROM` lehnt die Verwaltung das Anlegen ab. `_FROM` muss dem Konto `_USER` gehören |
   | `CONTROL_COOLIFY_TOKEN` | Pflicht für Instanzen | Token aus Schritt 5. Leer: Instanzverwaltung aus (503) |
   | `CONTROL_COOLIFY_PROJECT_UUID`, `_SERVER_UUID` | Pflicht für Instanzen | UUIDs aus Schritt 5 |
   | `CONTROL_COOLIFY_DEPLOY_KEY_UUID` | nur bei privaten Repositories (`git@`/ssh) | UUID des Deploy-Keys aus Schritt 5; bei https-Repositories nicht nötig |
   | `CONTROL_COOLIFY_API_URL` | optional | Vorgabe `http://host.docker.internal:8000/api/v1` (über den Host, Schritt 9.8) |
   | `CONTROL_COOLIFY_BRANCH`, `_UMGEBUNG` | optional | Vorgaben `main`, `production` |
   | `CONTROL_APP_URL`, `CONTROL_RP_ID` | optional | Vorgaben `https://apps.green-horizons.eu` und `apps.green-horizons.eu`; ändern, wenn die Domain anders heißt (RP-ID nackt, ohne Schema und Port) |
   | `COOKIE_SECURE`, `CONTROL_TRUST_PROXY`, `CONTROL_INQUIRY_TRUST_PROXY` | optional | Vorgaben `1`, `2`, `4`; nicht ändern, solange die Proxy-Kette gleich bleibt (Abschnitt 8) |
   | `CONTROL_INSTANCE_BASE_DOMAIN` | **leer lassen** | Eine gesetzte Variable schlägt das Manifest und gilt für **alle** Apps. Die Domain je App steht im App-Manifest (Schritt 3) |
   | `MANIFEST_HOST_DIR` | optional | Vorgabe `/data/saas-instant/manifests` (Schritt 3) |
   | `RESTORE_DENY_PROJECTS` | optional, **vor der ersten Sicherung prüfen** | Vorgabe `coolify*,proxy,source`; echte Namen in Schritt 9.6 prüfen |
   | `SOURCE_COMMIT` | optional | Commit, der ausgerollt wird; erscheint in `/api/version` |
   | `CONTROL_INQUIRY_KEY`, `CONTROL_INQUIRY_RECIPIENT` | optional | Nur für den öffentlichen Anfrageweg der Webseite. Leer: der Weg antwortet 404 |
   | `MAIL_SENDER_INVOICE`, `_BROADCAST`, `MAIL_RETURN_PATH`, `MAIL_REPLY_TO`, `MAIL_UNSUBSCRIBE_MAILTO`, `CONTROL_COOLIFY_OWN_APPLICATIONS`, `CONTROL_INVOICE_*` und weitere | optional, **von Hand hinzufügen** | Die Vorlage reicht sie nur durch (ungesetzt = Vorgabe des Codes oder Manifest). Coolify legt dafür keinen Eintrag an; wer einen Wert braucht, fügt die Variable mit genau diesem Namen hinzu. **Nie leer anlegen:** ein leerer Wert überstimmt das Manifest (etwa ein leerer Absender). Beschreibung: `apps/control/.env.example` |

   Danach prüfen: kein Pflichtwert ist leer, keiner enthält einen Satz (etwa „muss gesetzt
   sein“), jedes Geheimnis ist ein eigener Zufallswert.

8. **Erster Start.** *Deploy.* Der erste Bau dauert mehrere Minuten (Oberfläche, API,
   Backup-Agent und der Rechnungsdienst mit Chromium und Java). Erwartet:
   - Alle Dienste laufen, **außer** `control-db-roles`: Der Auftrag legt die Leserolle an und
     beendet sich mit Code 0. Coolify kann ihn als „beendet“ zeigen; das ist richtig.
   - Beim Start laufen die Migrationen von selbst.
   - **Erstes Konto anlegen:** im Terminal des Dienstes `control-api` (Ressource →
     *Terminal*) `node dist/cli/emergency.js first-account <email> <name>`
     ([emergency-access.md](emergency-access.md)). Der Befehl gibt einen Link aus.

9. **Kontrolle.** Auf dem Server per SSH und im Browser:
   1. `curl -s https://apps.green-horizons.eu/api/health` antwortet. Die Antwort zeigt nur
      den Zustand des Tresors (`status: locked` oder `unlocked`), **nichts** zum Postausgang.
   2. Die Oberfläche lädt, die Sicherheits-Kopfzeilen sind da (CSP, HSTS,
      `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`),
      geschützte Routen antworten ohne Anmeldung mit 401, das Rate-Limit der Anmeldung
      greift (fünf Versuche je Minute).
   3. Anmeldung mit dem Konto aus Schritt 8. **Mailtest:** als zweiten Faktor „Code per
      E-Mail“ einrichten; der Code muss im Postfach ankommen. Kommt nichts, zeigt sich der
      Fehler als Aufgabe „Der Postausgang … ist gestört“ unter „Heute“, im Log von
      `control-api` („Postausgang (<rolle>) gestört“) und, angemeldet, unter
      `GET /api/access/outbox` (häufigste Ursache: Absenderadresse gehört nicht zum
      Konto, Schritt 4).
   4. **Der Proxy hat keinen TCP-Port.** Coolify hängt jeden Dienst an das Netz der Ressource;
      ein Port 2375 ohne Anmeldung wäre dort für alle Dienste (und bei „Connect to predefined
      network“ für alle Anwendungen) erreichbar. Die Vorlage lässt den Proxy deshalb nur auf
      einem Unix-Socket im Volume `docker-proxy-socket` lauschen. Am Server messen
      (Namen mit `docker ps --format '{{.Names}}' | grep -E 'proxy|control'`):

      ```bash
      docker exec <control-web-container> wget -qO- -T 5 http://docker-socket-proxy:2375/version   # muss scheitern (Name unbekannt oder Verbindung verweigert)
      docker exec <control-api-container> wget -qO- -T 5 http://docker-socket-proxy:2375/version   # ebenso
      docker exec <docker-socket-proxy-container> sh -c 'cat /proc/net/tcp /proc/net/tcp6 | grep -c " 0A "'   # 0 = kein lauschender TCP-Port
      docker inspect <docker-socket-proxy-container> --format '{{range .Mounts}}{{.Name}} {{end}}'   # nur das Socket-Volume (und docker.sock)
      docker volume ls | grep docker-proxy-socket
      ```

      Erwartet: die beiden `wget` scheitern, die Zählung ist `0`. Antwortet einer der Aufrufe
      mit Daten oder 403, lauscht der Proxy doch im Netz: Proxy stoppen (`docker stop`), die
      Verwaltung ohne Sicherung weiterlaufen lassen und den Befund melden, bevor Kunden angelegt
      werden. Nur der Agent hängt das Volume ein; `docker volume inspect` zeigt es, und kein
      anderer Dienst der Vorlage nennt `docker-proxy-socket`.
   5. **Allowlist des Proxys wirkt** (sie liegt im Image, nicht in einem Mount). Der Agent
      spricht den Socket an; von Hand aus dem Agenten-Container:
      `docker exec <backup-agent-container> node -e 'require("http").get({socketPath:"/sockets/docker.sock",path:"/version"},r=>{console.log(r.statusCode);r.resume()})'`
      muss **403** ausgeben. `/containers/json` ergäbe 200. Die Vorgabe des Images würde
      `/version` erlauben.
   6. **Projektnamen für die Sperrliste (Pflicht vor der ersten Sicherung):**
      `docker inspect coolify coolify-proxy --format '{{index .Config.Labels "com.docker.compose.project"}}'`
      zeigt, wie Coolify selbst heißt. Der Stack in `/data/coolify/source` heißt vermutlich `source`. Weicht etwas von `coolify*,proxy,source` ab, `RESTORE_DENY_PROJECTS`
      in Coolify anpassen. Andere Container auf dem Server (Webseiten, Kunden) gehören bei
      Bedarf ebenfalls auf die Liste.
   7. Sicherung nach [backup-and-recovery.md](backup-and-recovery.md) einrichten und die
      Rückspielprobe machen. Erst nach 9.6.
   8. **Coolify-API aus dem Container erreichbar:**
      `docker exec <control-api-container> node -e 'fetch("http://host.docker.internal:8000/api/v1/version").then(r=>console.log(r.status))'`
      antwortet mit `401` (ohne Token, die Adresse stimmt) oder `200`. Schlägt es fehl
      (Verbindungsfehler): lauscht Coolify auf dem Host auf `0.0.0.0:8000`
      (`ss -ltn | grep :8000`; Bindung nur an `127.0.0.1` trägt nicht), und lässt die Firewall
      (ufw, Anbieter) Verbindungen vom Docker-Netz zum Host auf Port 8000 zu? Erst danach der
      Ausweichweg über das Netz `coolify` (Abschnitt 3).
      **Von außen gesperrt:** Von einem Rechner außerhalb des Servers müssen
      `curl -m 5 http://<server-ipv4>:8000/api/v1/version` und
      `curl -m 5 'http://[<server-ipv6>]:8000/api/v1/version'` scheitern (Timeout oder
      Verbindungsfehler). Antwortet einer, ist die Coolify-API öffentlich: Port 8000 in der
      Hetzner-Firewall für IPv4 und IPv6 sperren und erneut prüfen.

10. **Übergang zur ersten Instanz.** Weiter mit Abschnitt 3 (API anbinden; die Variablen
    stehen schon) und Abschnitt 5: erst der lesende Trockenlauf, dann **eine
    Wegwerf-Instanz** (etwa `test1.hysocial.de`) anlegen, ansehen und archivieren. Dabei
    holt Traefik das erste Zertifikat dieser Subdomain (Schritt 2). Erst danach echte Kunden.

## 3. Coolify an die Verwaltung anbinden

Je Wert gilt die Rangfolge **Umgebungsvariable, dann Manifest (Abschnitt
`provisioning`), dann neutrale Vorgabe**. Fehlen Token oder Adresse, antwortet die
Instanzverwaltung sichtbar mit `503` (`coolify_nicht_eingerichtet`), statt still
nichts zu tun.

| Variable | Bedeutung |
|---|---|
| `CONTROL_COOLIFY_API_URL` | API-Adresse, z. B. `http://<host>:8000/api/v1`; muss mit `http://` oder `https://` beginnen. Vorgabe der Vorlage: `http://host.docker.internal:8000/api/v1` |
| `CONTROL_COOLIFY_TOKEN` | API-Token, **eigenes** für die Verwaltung |
| `CONTROL_COOLIFY_PROJECT_UUID` | Projekt, in dem Instanzen entstehen (keine Vorgabe) |
| `CONTROL_COOLIFY_SERVER_UUID` | Server der Instanzen (keine Vorgabe) |
| `CONTROL_COOLIFY_DEPLOY_KEY_UUID` | Deploy-Key des Compose-Repositories, nur bei privaten Repositories (`git@`/ssh) nötig (keine Vorgabe); ein https-Repository muss öffentlich lesbar sein |
| (Manifest) `provisioning.repository`, `provisioning.composePath` | Git-Adresse und Compose-Pfad der Instanz-Compose, **je App**; es gibt keine Umgebungsvariable und keinen Rückfall auf eine andere App. Fehlt das Repository, scheitert der Aufbau mit Meldung. |
| `CONTROL_COOLIFY_BRANCH` | Branch, Vorgabe `main`, für alle Apps |
| `CONTROL_COOLIFY_UMGEBUNG` | Coolify-Umgebung, üblicherweise `production` |
| `CONTROL_INSTANCE_BASE_DOMAIN` | Basisdomäne der Instanzen, alternativ `provisioning.instanceDomainBase`. Die Umgebungsvariable **schlägt das Manifest und gilt für alle Apps**; bei mehreren Apps mit eigenen Domains (`hysocial.de`, `termind.de`) leer lassen und die Domain je App im App-Manifest setzen |
| `CONTROL_INSTANCE_PREFIX` | Präfix der Coolify-Anwendungen: `<präfix>-<subdomain>` |
| `CONTROL_INSTANCE_SMTP_HOST`, `_PORT`, `_USER`, `_PASS`, `_FROM` | Postausgang, den die Verwaltung an **jede** neue Instanz weiterreicht. Eine Umgebungsvariable je App gibt es nicht; `mail.senderName` im App-Manifest betrifft nur Mails der Verwaltung. Abweichen je App geht nur über `provisioning.instanceEnv` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_FROM`); `SMTP_PASS` bleibt der geteilte Wert |
| `CONTROL_COOLIFY_OWN_APPLICATIONS` | eigene Anwendungen (mit Präfix), die der Abgleich nicht als verwaist meldet |

Fehlen `_SMTP_HOST` oder `_SMTP_FROM`, **lehnt die Verwaltung das Anlegen ab**,
schon bei der Vorschau. Eine Instanz ohne Mailversand wäre stumm, weil weder
Einladungen noch Passwort-Zurücksetzen ankämen. `_FROM` muss eine Adresse sein,
die der Postausgang für das angemeldete Konto zulässt.

### API-Token

In Coolify unter *Keys & Tokens → API tokens* ein **eigenes Token für die
Verwaltung** anlegen. Nicht das persönliche des Betreibers oder das eines Skripts
wiederverwenden: Sonst lässt sich später nicht unterscheiden, wer was angelegt
hat, und ein Widerruf träfe immer beide.

- Rechte so klein wie möglich: lesen, schreiben, deployen. **Kein `root`.**
- **Ein Token mit `write` ist auf diesem Server root-gleich** (wer es hat, kann
  Anwendungen mit eigenen Containern und Mounts anlegen) und gilt für das **ganze
  Coolify-Team**, nicht nur für die Verwaltung. Wenn möglich ein eigenes Coolify-Team
  für die Verwaltung anlegen und das Token dort ausstellen.
- **Kein `read:sensitive`.** Dann sieht das Token keine Geheimnisse anderer
  Anwendungen. Die Verwaltung ist darauf eingerichtet (siehe unten, „Das Token
  sieht die Compose-Datei nicht“).
- **Das Token braucht das Löschrecht**, weil die Verwaltung archivierte Instanzen
  nach 14 Tagen löscht. Fehlt es, schlägt die Löschung mit 403 fehl: Die
  Instanz bleibt stehen, es entsteht die Aufgabe „Löschung fehlgeschlagen“, und
  es geht nichts verloren. **Bestandsinstallationen:** das Token in Coolify um
  das Löschrecht erweitern (oder ein neues ausstellen und `CONTROL_COOLIFY_TOKEN`
  tauschen). Coolify-Tokens unterscheiden Schreiben und Löschen nicht fein; dass
  nur archivierte Instanzen nach Ablauf der Frist gelöscht werden, garantiert
  der Code der Verwaltung (`coolify/no-delete-path.spec.ts`), nicht das Token.
  Das Token nur dafür ausgeben, nicht weiter. Die Löschung lässt sich mit
  `CONTROL_PURGE_ENABLED=nein` abschalten.
- Ablegen im Passwortmanager und als Geheimnis in der Umgebung der Verwaltung,
  nie im Repository.

### Erreichbarkeit der API aus dem Container

`localhost` zeigt im Container auf den Container selbst. Zwei Wege tragen, je
nach Server:

1. **Vorgabe der Vorlage:** `http://host.docker.internal:8000/api/v1`. Die Compose bringt
   dafür `extra_hosts: host.docker.internal:host-gateway` mit. Das trägt nur, wenn Coolify auf
   dem Host auf `0.0.0.0:8000` lauscht (nicht nur an `127.0.0.1`) und die Firewall
   Container-zu-Host auf 8000 nicht sperrt (Prüfung: Abschnitt 2, Schritt 9.8).
   Unter Linux gibt es `host.docker.internal` nur durch diese `extra_hosts`-Zeile, und nur in
   dem Dienst, der sie trägt (hier `control-api`). Gemessen auf `apps-coolify-01` (Coolify
   4.7.10): Coolify lauscht auf `0.0.0.0:8000` und `[::]:8000`, ufw ist aus; Port 8000 muss
   in der Hetzner-Firewall von außen gesperrt bleiben.
2. **Ausweichweg:** `http://coolify:8080/api/v1` über Coolifys eigenes Docker-Netz. In der
   Vorlage ist das Netz `coolify` an `control-api` auskommentiert; einkommentieren und
   `CONTROL_COOLIFY_API_URL` setzen. **Risiko:** Das Netz gilt in beide Richtungen. Andere
   Container dort erreichten `control-api:3001` am nginx vorbei (ohne die Sperre von
   `/api/internal`, ohne Leeren von `x-backup-key`, mit fälschbarem `X-Forwarded-For`), und
   `control-api` erreichte Coolifys Datenbank, Redis und Traefik. Nur nehmen, wenn Weg 1
   nicht geht. „Connect to predefined network“ bleibt auch hier **aus**.

Ist die Coolify-API von außen gesperrt, lässt sich für **Prüfungen von Hand** ein
SSH-Tunnel nutzen (`ssh -fN -L 8000:localhost:8000 <server>`). Er dient nur dem
Trockenlauf, nicht dem Betrieb der Verwaltung.

## 4. Fallen, die Coolify aufstellt

Jede dieser Fallen hat bei der ersten Inbetriebnahme einen Ausfall verursacht und
ist inzwischen im Code oder in Tests abgefangen. Sie gelten genauso für jede
neue Compose-Datei.

### Pflichtform `${VAR:?Meldung}`: die Meldung wird zum Wert

Coolify liest die Compose-Datei und legt für jede erwähnte Variable einen Eintrag
an. Bei der Pflichtform nimmt es **die Fehlermeldung als Wert** und erzeugt keinen
Zufallswert. Ein Datenbankpasswort, das aus einem Satz der Compose-Datei besteht,
hat null Entropie. Eine Prüfung „mindestens 32 Zeichen“ gibt dabei keine
Entwarnung: Länge ist keine Zufälligkeit.

Regel für jedes Anlegen über Oberfläche oder API:

1. Nach dem Anlegen und **vor dem ersten Ausrollen** jeden Wert überschreiben, der
   in der Compose-Datei als `:?` geführt ist.
2. Gegenprüfen, dass kein Wert den Wortlaut einer Fehlermeldung (zum Beispiel
   „muss gesetzt sein“) enthält.
3. Geheimnisse mit `openssl rand -hex 32` erzeugen, nicht von Coolify.

Postgres übernimmt sein Passwort nur bei der **ersten** Einrichtung. Fällt der
Fehler erst nach dem Ausrollen auf, genügt das Ändern der Variable nicht, die
Anwendung muss samt Volume neu angelegt werden.

Die Vorlage der Verwaltung (`reference/docker-compose.control.coolify.yml`) führt deshalb
**kein** `:?`, sondern für jedes Geheimnis `${VAR:-}` (leer, nie ein Klartext-Platzhalter).
Leer bricht den Start ab (Datenbank, `JWT_SECRET`, `CONTROL_CONFIG_KEY`, Backup-Agent)
oder schaltet den Weg sichtbar ab (`BACKUP_REPORT_KEY`, `CONTROL_COOLIFY_TOKEN`). Die
Form `${VAR:?}` mit **leerer** Meldung sperrte nach Coolifys Dokumentation das Ausrollen
bei leerem Wert; das ist hier nicht am echten Server nachgemessen und deshalb nicht
verwendet. Die Tabelle in Abschnitt 2, Schritt 7, nennt jedes Geheimnis; vor dem ersten
Ausrollen sind alle gesetzt.

Für die Instanzen sichert das ein Test: `compose-required.spec.ts` liest die
Instanz-Compose und prüft, dass die Verwaltung **jede** `:?`-Variable selbst
setzt. Kommt dort eine hinzu, fällt der Test. Wer eine Pflichtvariable ergänzt,
ergänzt sie auch in `ENVIRONMENT_VARIABLES` (`instance.rules.ts`).

### Der Präfix `COOLIFY_` gehört Coolify

Coolify setzt in jeden verwalteten Container eigene Variablen mit dem Präfix
`COOLIFY_`, darunter `COOLIFY_BRANCH` mit Anführungszeichen im Wert. Hießen die
eigenen Variablen genauso, würde die Verwaltung Coolifys Wert lesen und etwa
`git_branch: "\"main\""` senden, was Coolify mit `422` abweist. Das Anlegen
scheiterte dann, obwohl kein Wert falsch gesetzt war.

Deshalb heißen alle Variablen `CONTROL_COOLIFY_*`. Alte Namen ohne `CONTROL_`
werden mit Warnung weiter gelesen, `COOLIFY_BRANCH` gar nicht mehr. Zusätzlich
werden Anführungszeichen abgestreift, und Branch und API-Adresse werden geprüft.
Passt etwas nicht, bleibt die Instanzverwaltung sichtbar aus, statt Coolify eine
Anfrage zu schicken, die es ablehnt.

### Coolify liest die Compose-Datei erst beim ersten Ausrollen

Nach dem Anlegen über die API parst Coolify die Compose-Datei in einem
eingereihten Hintergrundjob, ohne verlässliche Frist. Bis dahin weist es jede
Domäne mit `422 … without docker_compose_raw` ab. Eine API-Route, die das Lesen
auslöst, gibt es nicht. Beim Ausrollen liest Coolify die Datei dagegen
synchron. Der Aufbau einer Instanz läuft deshalb so:

1. Anwendung anlegen, Umgebungsvariablen setzen
2. **erstes Ausrollen ohne Domäne** (liest die Compose-Datei, startet die
   Container mit allen Geheimnissen, noch ohne Route und Zertifikat)
3. Domäne setzen (bei genau dem 422 alle 3 Sekunden erneut, höchstens 40-mal)
4. **zweites Ausrollen** mit Domäne und Zertifikat
5. Health-Check, dann Status `aktiv`

Das kostet einige Minuten, hängt dafür an nichts, was sich nicht nachlesen lässt.
Ein später nachkommender Hintergrundjob stört nicht.

### Das Token sieht die Compose-Datei nicht

`docker_compose_raw` ist bei Coolify ein sensibles Feld. Ohne `read:sensitive`
fehlt es in den Antworten ganz. Die Verwaltung fragt deshalb nie nach dem Zustand
der Compose-Datei, sondern lässt das Setzen der Domäne selbst antworten (siehe
oben). `provisioning-without-read-access.spec.ts` hält fest, dass der Aufbau kein
Feld liest, dessen Sichtbarkeit das Token bestimmt.

**Regel für jeden Nachweis gegen Coolify:** immer mit dem Token der Verwaltung
prüfen, nicht mit einem Voll-Token. Sonst bleibt die Berechtigung ungeprüft, auf
die es ankommt.

### Eigene Anwendungen im Abgleich ausblenden

Der tägliche Abgleich liest alle Anwendungen von Coolify und **meldet** (nie
korrigiert) Abweichungen zum Register. Eigene Anwendungen, die nach dem
Namensschema `<präfix>-<name>` heißen, etwa die Verwaltung selbst, würden dort
dauerhaft als „keine passende Organisation“ erscheinen. Sie gehören in
`CONTROL_COOLIFY_OWN_APPLICATIONS` (kommagetrennt, mit Präfix) oder in
`provisioning.ownApplications` im Manifest. Die Variable **ersetzt** die Liste im
Manifest, sie ergänzt sie nicht. Gesetzt und leer heißt „nichts ausblenden“.
Wie viele Anwendungen ein Lauf ausgeblendet hat, steht in dessen Logzeile.

Eine Kundeninstanz kann diese Liste nicht verdecken: Beim Vergeben einer
Subdomain wird auch gegen die Anwendungsnamen in Coolify geprüft, und ist Coolify
nicht erreichbar, gilt die Subdomain vorsorglich als vergeben.

## 5. Erste Inbetriebnahme: Trockenlauf und Wegwerf-Instanz

**Schritt 1, rein lesend.** Mit dem Token der Verwaltung nur die lesenden Aufrufe
prüfen und die **Feldnamen** der Antworten mit dem vergleichen, was
`apps/control/src/coolify` ausliest. Ein umbenanntes Feld fällt hier auf und nicht
beim ersten echten Kunden.

| Aufruf | Zweck |
|---|---|
| `GET /api/v1/version` | Token und Erreichbarkeit stehen (`401` = Token falsch) |
| `GET /api/v1/servers` | die Server-UUID existiert |
| `GET /api/v1/projects` | die Projekt-UUID existiert |
| `GET /api/v1/applications` | Namensschema und Statusfelder stimmen mit dem Abgleich überein |

Meldet der Abgleich dabei Abweichungen, ist das kein Fehlschlag, sondern sein
Zweck.

**Schritt 2, eine Wegwerf-Instanz.** Der Trockenlauf beweist das Anlegen selbst
nicht. Dagegen helfen die Pflicht-Vorschau (zeigt Subdomain, Datenbankname,
Umgebungsvariablen und Kennzahlen-Token **bevor** etwas passiert und gilt
15 Minuten) und die sichtbare Fehlerführung. Wer das Risiko klein halten will,
legt beim ersten Mal bewusst eine Wegwerf-Instanz an und archiviert sie danach.
Archivieren heißt stoppen und Status setzen; gelöscht wird erst 14 Tage später,
automatisch. Bis dahin kostet es einen belegten Namen im Register, und es ist der
einzige Weg, den ganzen Pfad zu sehen, ohne einen echten Kunden zu benutzen.

## 6. Wenn das Anlegen scheitert

Der Zustand bleibt sichtbar statt still halb. Die Instanzkarte zeigt, welcher Fall
vorliegt:

| Ausgang | Was die Karte anbietet |
|---|---|
| gescheitert, in Coolify ist nichts entstanden | „Erstellung verwerfen“ |
| gescheitert, in Coolify steht eine Anwendung | dort von Hand löschen, dann „Erstellung verwerfen“ |
| ausgerollt, antwortet noch nicht (meist Zertifikat unterwegs) | „Erneut prüfen“ (reiner Lesezugriff auf die Instanz) |
| fertig | Status `aktiv`, Einladungslink |

Die Verwaltung löscht in Coolify nur archivierte Instanzen nach Ablauf der Frist
(R1), deshalb ist das Aufräumen einer halben Anwendung ein Handgriff in Coolify. „Erstellung verwerfen“ **fragt
Coolify**: Kennt es die Anwendung nicht mehr (404), gilt der Zustand als „nie
angelegt“. Ein Ausfall von Coolify zählt **nicht** als gelöscht, dann bleibt es
bei der Ablehnung. Eine laufende Instanz wird archiviert, nicht verworfen.

Eine Erstellung, die länger als 15 Minuten läuft, gilt als hängend
(`STUCK_MINUTES` in `instance.rules.ts`). Zeitgrenzen: 600 Sekunden je Ausrollen, 180 Sekunden für den
Health-Check danach.

## 7. Prüfliste

- [ ] Eigenes Token ohne `root` und ohne `read:sensitive`, mit Löschrecht; `write` ist root-gleich, wenn möglich eigenes Coolify-Team (automatische Löschung nach 14 Tagen)
- [ ] Alle Geheimnisse der Verwaltung (Abschnitt 2, Schritt 7) vor dem ersten Ausrollen gesetzt, keins leer, keins ein Satz
- [ ] Manifest-Verzeichnis auf dem Server angelegt und befüllt, `chmod -R a+rX` (Abschnitt 2, Schritt 3)
- [ ] Postfächer in Froxlor für `SMTP_FROM` und jede gesetzte `MAIL_*`-Adresse vorhanden
- [ ] Nach dem ersten Ausrollen: Proxy ohne TCP-Port (aus `control-web` scheitert der Zugriff), Allowlist (403) und `RESTORE_DENY_PROJECTS` geprüft (Abschnitt 2, Schritt 9)
- [ ] `CONTROL_CONFIG_KEY` getrennt vom Datenbank-Dump gesichert
- [ ] `CONTROL_COOLIFY_API_URL` aus dem Container erreichbar (Schritt 9.8)
- [ ] Projekt- und Server-UUID gesetzt (Deploy-Key-UUID nur bei privatem Repository), Repository und Compose-Pfad stimmen
- [ ] Postausgang für Instanzen gesetzt (`CONTROL_INSTANCE_SMTP_*`)
- [ ] Eigene Anwendungen in `CONTROL_COOLIFY_OWN_APPLICATIONS` eingetragen
- [ ] Trockenlauf lesend bestanden, danach Wegwerf-Instanz angelegt und archiviert
- [ ] Sicherung und Rückspielprobe eingerichtet ([backup-and-recovery.md](backup-and-recovery.md))

## 8. Abgleich mit docker-compose.yml

`reference/docker-compose.control.coolify.yml` und `docker-compose.yml` beschreiben
dieselbe Verwaltung. Wer eine der beiden ändert, prüft die andere mit. Gesichert sind
nur Zeitzone (`timezone.spec.ts`) und Proxy-Kette (`forwarded-for.spec.ts`) durch Tests;
der Rest dieser Tabelle ist Handarbeit.

| Dienst, Punkt | docker-compose.yml | Coolify-Vorlage | Warum |
|---|---|---|---|
| **Dienste** | sieben | dieselben sieben | |
| **control-db**: Image, Volume, Healthcheck | `postgres:16-alpine`, `control-db-data`, `pg_isready` | gleich | |
| control-db: Passwort | `${CONTROL_POSTGRES_PASSWORD:?Meldung}` | `${…:-}` (leer) | Coolify nimmt bei `:?Meldung` die Meldung als Wert (Abschnitt 4) |
| **control-api**: Build, Zeitzone, `NODE_ENV`, Port | gleich | gleich | |
| control-api: Adressen | `CONTROL_APP_URL` `http://localhost:8080`, `CONTROL_RP_ID` `localhost` | `https://apps.green-horizons.eu`, `apps.green-horizons.eu` | Betrieb hinter TLS auf der Domain der Verwaltung |
| control-api: `COOKIE_SECURE` | Vorgabe `1` | Vorgabe `1` | gleich |
| control-api: `CONTROL_TRUST_PROXY` | Vorgabe `1` (nginx) | Vorgabe `2` (Traefik, nginx) | Länge der Proxy-Kette; zu hoch macht `X-Forwarded-For` fälschbar |
| control-api: `CONTROL_INQUIRY_TRUST_PROXY` | Vorgabe `2` | Vorgabe `4` | in der Coolify-Kette zwei Traefik; siehe `apps/control/.env.example` |
| control-api: `JWT_SECRET`, `CONTROL_CONFIG_KEY`, `BACKUP_AGENT_SECRET`, `BACKUP_REPORT_KEY`, `CONTROL_BACKUP_KEY` | `:?Meldung` | `${…:-}` (leer; `CONTROL_BACKUP_KEY` aus `BACKUP_REPORT_KEY`) | wie `control-db`: kein Klartext-Satz als Geheimnis. Leer bricht den Start ab oder schaltet den Weg ab |
| control-api: `SMTP_*`, `MAIL_DOMAIN` | `SMTP_HOST/USER/PASS/FROM` leer (`${…:-}`) bzw. durchgereicht, Port `587`, TLS `1` | `SMTP_HOST/USER/PASS`, Port, TLS gleich; `SMTP_FROM` und `MAIL_DOMAIN` nur durchgereicht | eine Vorgabe überstimmte `mail.*` im Admin-Manifest dauerhaft. Wert entweder im Manifest oder von Hand in Coolify (Schritt 7) |
| control-api: `MAIL_SENDER_*`, `MAIL_RETURN_PATH`, `MAIL_REPLY_TO`, `MAIL_UNSUBSCRIBE_MAILTO` | durchgereicht | durchgereicht | gleich; leer überstimmt Manifest und Rückfall, deshalb nie leer |
| control-api: `CONTROL_COOLIFY_*`, `CONTROL_INSTANCE_SMTP_*`, `CONTROL_INSTANCE_BASE_DOMAIN` | durchgereicht | `${…:-}`, `API_URL`, `BRANCH`, `UMGEBUNG`, `SMTP_PORT` mit Vorgabe | in der Coolify-Oberfläche sichtbar; der Code behandelt leer wie ungesetzt |
| control-api: `CONTROL_COOLIFY_OWN_APPLICATIONS` und übrige optionale Werte | durchgereicht | durchgereicht | gleich. Leer wäre schädlich: der Wert ersetzt die Liste im Manifest |
| control-api: `RECHNUNGSDIENST_URL` | `${…-http://invoice-renderer:8080}` | fester Wert `http://invoice-renderer:8080` | leer schaltet die PDF-Erzeugung ab; Coolifys Umgang mit der Form ohne Doppelpunkt ist offen |
| control-api: Manifeste | `${MANIFEST_HOST_DIR:?…}:/app/manifests:ro` (`install.sh` setzt den Wert) | Bind `${MANIFEST_HOST_DIR:-/data/saas-instant/manifests}`, nur lesend, `create_host_path: false` | kein `install.sh`; Pfad ist kein Geheimnis. Fehlt das Verzeichnis, bricht der Start ab statt mit leerem Verzeichnis zu laufen |
| control-api: `extra_hosts`, `depends_on` | `host.docker.internal`, `control-db` gesund | gleich | |
| control-api: Coolify-API | `CONTROL_COOLIFY_API_URL` durchgereicht | Vorgabe `http://host.docker.internal:8000/api/v1` über `extra_hosts`; das Netz `coolify` nur auskommentiert | Das Netz `coolify` gilt in beide Richtungen (Abschnitt 3); Weg über den Host: Coolify lauscht auf `0.0.0.0:8000`, Container-zu-Host auf 8000 darf nicht gesperrt sein; von außen bleibt 8000 gesperrt (Schritt 9.8) |
| control-api: Netze | nur `default` | gleich (Netz der Ressource) | |
| **invoice-renderer** | `expose 8080`, `cap_drop`, `no-new-privileges` | gleich | |
| **backup-agent**: Dienst, Volume, Härtung, Netze | `backup-agent-state`, `read_only`, `cap_drop`, `default` + `docker-api` | `default` (Netz der Ressource); dazu Volume `docker-proxy-socket` (nur lesend), `DOCKER_HOST=unix:///sockets/docker.sock` | der Agent verbindet sich über den Unix-Socket statt über TCP; Netz `docker-api` entfällt |
| backup-agent: Geheimnisse, DB-Passwort | `:?Meldung` | `${…:-}` (leer: `BACKUP_AGENT_SECRET`, `AGENT_STATE_KEY` der Agent startet nicht, `BACKUP_REPORT_KEY` er startet, meldet aber nichts, `BACKUP_DB_PASSWORD` siehe unten) | wie oben |
| control-api: `DATABASE_URL` | `…${CONTROL_POSTGRES_PASSWORD}…` | `…${CONTROL_POSTGRES_PASSWORD:-}…` | gleiche Variable, mit leerer Vorgabe, damit Compose ohne Env nicht warnt; leer scheitert die Anmeldung an der Datenbank |
| control-db-roles: `PGPASSWORD`, `BACKUP_DB_PASSWORD` | `:?Meldung` | `${…:-}` (leer) | wie oben. Leeres `PGPASSWORD`: der Auftrag scheitert (`ON_ERROR_STOP`), der Agent wartet auf `service_completed_successfully` und startet nicht. Leeres `BACKUP_DB_PASSWORD`: der Auftrag endet mit 0, setzt aber das Passwort der Rolle zurück; die Anmeldung des Agenten über das Netz scheitert, die Sicherung der Verwaltung fällt sichtbar aus (nur Text, das SQL ist unverändert) |
| backup-agent: `AGENT_COMPOSE_PROJECT` | `${COMPOSE_PROJECT_NAME:-}` | entfällt | der Agent erkennt seinen Stack über die Labels; `COMPOSE_PROJECT_NAME` ist unter Coolify nicht verlässlich gesetzt, ein leerer Eintrag könnte die Projektbenennung stören |
| backup-agent: `RESTORE_DENY_PROJECTS` | Vorgabe leer (eingebaut `saas-instant-*`) | Vorgabe `coolify*,proxy,source` | unter Coolify heißen Projekte nach UUID; `saas-instant-*` trifft nichts. Die Namen sind eine Annahme, Schritt 9.6 |
| **control-db-roles** | Bind-Mount `./ops/control-db/backup-agent-role.sql` | `build:` aus `ops/control-db/Dockerfile.roles` (SQL im Image) | relativer Bind-Mount zeigt unter Coolify nicht verlässlich auf die Repo-Dateien |
| **docker-socket-proxy**: Image | `tecnativa/docker-socket-proxy:v0.5.0` | `build:` aus `ops/docker-proxy/Dockerfile` (`FROM` dieselbe Version) | wie oben; ohne Allowlist liefe der Proxy mit der Vorgabe des Images |
| docker-socket-proxy: Allowlist | Bind-Mount `haproxy.cfg.template` | ins Image kopiert | wie oben; **gleiche Datei** |
| docker-socket-proxy: Socket, `read_only`, `cap_drop` | `docker.sock:ro`, bewusst ohne `read_only` | gleich | |
| docker-socket-proxy: Listener und Netz | TCP 2375 im Netz `docker-api` (`internal: true`) | **Unix-Socket** `/sockets/docker.sock` (Rechte 666) im Volume `docker-proxy-socket`, kein TCP-Port, kein Netz `docker-api` | Coolify hängt jeden Dienst an das Netz der Ressource, ein Port ohne Anmeldung wäre dort für alle Dienste erreichbar; ein Netz mit festem Subnetz wäre keine verlässliche Grenze. Umsetzung: Build-Argument `PROXY_UNIX_SOCKET` in `ops/docker-proxy/Dockerfile` ersetzt nur die `bind`-Zeile der Vorlage, die Allowlist bleibt dieselbe Datei. Rechte 666, weil haproxy mit `cap_drop: ALL` den Besitzer nicht ändern kann; Zugriff hat, wer das Volume einhängt (nur Proxy und Agent) |
| **control-web**: Ports | `127.0.0.1:${CONTROL_WEB_PORT:-8080}:80` | kein `ports:`, `expose 80` | Traefik leitet an den Container; ein Host-Port umginge ihn und machte `X-Forwarded-For` fälschbar |
| control-web: Domain | keine (TLS-Proxy davor, von Hand) | in Coolify am Dienst gesetzt | Traefik terminiert TLS |
| control-web: Build-Argument | `VITE_INSTANCE_BASE_DOMAIN` aus `CONTROL_INSTANCE_BASE_DOMAIN` | gleich (leer lassen) | mit mehreren Apps gibt es keine gemeinsame Basisdomain |
| **Volumes** | `control-db-data`, `backup-agent-state` | gleich | |
| **Netze** | `docker-api` (`internal: true`) nur für Agent und Proxy | kein eigenes Netz (kein `docker-api`, kein `coolify`); alle Dienste im Netz der Ressource | siehe Proxy-Zeile und Coolify-API-Zeile. „Connect to predefined network“ bleibt aus, sonst hingen auch Datenbank und Proxy am gemeinsamen Netz aller Anwendungen |
| **Healthchecks** | nur `control-db` | gleich | |
| **Docker-Socket** | `/var/run/docker.sock:ro` nur im Proxy | gleich, **aber** auf dem Coolify-Host sieht er alle Container | siehe unten |

### Der Docker-Socket auf einem Coolify-Host

`/var/run/docker.sock` zeigt hier auf **alle** Container des Servers: Coolify selbst,
Traefik und alle Kundeninstanzen. Das ist auch bei `docker-compose.yml` so, nur ist die
Menge unter Coolify größer und enthält die Steuerung des Servers.

- **Erreichbarkeit:** Der Proxy hat keinen TCP-Port, nur den Unix-Socket im Volume `docker-proxy-socket`; nur der Agent hängt es ein. Das gilt unabhängig davon, an welche Netze Coolify die Dienste hängt.
- **Allowlist:** gilt unverändert (sie liegt im Image des Proxys). Sie erlaubt sechs
  Aufrufe, aber nicht „nur Container dieses Projekts“: Container ansehen, starten,
  stoppen und `exec` gelten für **jeden** Container des Hosts. Wer `BACKUP_AGENT_SECRET`
  kennt (und damit den Agenten steuert), kann also in jedem Container Befehle ausführen,
  auch in dem von Coolify.
- **`AGENT_COMPOSE_PROJECT`:** entfällt; der Agent liest sein eigenes Projekt aus den
  Labels seines Containers (unter Coolify die UUID der Ressource). Seinen eigenen Stack
  schließt er so weiterhin als Wiederherstellungsziel aus.
- **`RESTORE_DENY_PROJECTS`:** Die eingebaute Sperre `saas-instant-*` trifft unter
  Coolify nichts, denn Projekte heißen dort nach der UUID. Die Liste muss daher die
  Stacks von Coolify nennen (Vorgabe `coolify*,proxy,source`; die echten Namen sind
  eine Annahme und vor der ersten Sicherung in Schritt 9.6 zu prüfen). Eine Wiederherstellung geht ohnehin nur in einen **neuen** Stack mit
  **leerer** Datenbank, der nicht im Sicherungsplan steht.
- **Empfehlung:** Auf dem Server, auf dem Coolify läuft, `BACKUP_AGENT_SECRET` wie ein
  Root-Passwort behandeln (eigener Zufallswert, nur in Coolify, nie in Chat, Ticket oder
  Repository) und die Messung aus Schritt 9.4 (Proxy ohne TCP-Port) nach jedem Ausrollen wiederholen, das
  die Compose-Datei geändert hat. Wer Coolify und Kundenstacks vom Agenten strikt trennen
  will, betreibt die Verwaltung auf einem eigenen Server, den Coolify mitverwaltet.

### Relative Bind-Mounts

Nach der Coolify-Dokumentation lösen sich relative Pfade eines Docker-Compose-Build-Packs
auf das Verzeichnis der Ressource auf, nicht auf den Klon des Repositories. Eine Datei, die
dort fehlt, legt Docker als **leeres Verzeichnis** an (Fehler `not a directory`); für
Datei-Mounts verlangt Coolify „Preserve repository during deployment“ oder `content:`.
Bei der Allowlist wäre das fatal: der Proxy liefe mit der Vorgabe des Images. Die Vorlage
vermeidet deshalb jeden Mount aus dem Repository und bäckt die zwei Dateien per
`build:` ins Image. Das Gleiche gilt für jede neue Datei, die ein Dienst braucht.
