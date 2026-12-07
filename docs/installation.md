# Installation

Schritt für Schritt von einem leeren Server bis zur laufenden Verwaltung. Jede Aussage hier ist an `install.sh`, `bin/saas-instant`, `docker-compose.yml` und dem Code von `apps/control` geprüft. Wo etwas nicht stimmig ist, steht es in „Bekannte Unstimmigkeiten“ am Ende.

## 1. Voraussetzungen

| Was | Wofür |
|---|---|
| Docker, Compose v2, laufender Docker-Dienst | `install.sh` bricht ohne ab (außer mit `--dry-run` oder `--no-start`) |
| `openssl`, `bash` | Erzeugen der Geheimnisse (`openssl rand -hex`) |
| TLS-Reverse-Proxy | Betrieb im Netz (Abschnitt 5) |
| SMTP-Zugang | Anmeldecodes, Rechnungs- und Instanz-Mails |
| Coolify mit API-Token, Projekt, Server (Deploy-Key nur bei privatem Repository) | nur für die Instanzverwaltung (Abschnitt 7) |
| Git-Repository mit der Compose-Definition Ihrer Software | nur für die Instanzverwaltung; es muss den [Instanz-Vertrag](instance-contract.md) erfüllen |

Die Images bauen sich beim ersten Start aus dem Quelltext (`docker compose up -d --build`), das dauert einige Minuten. Die Node-Images (Verwaltung, Oberfläche, Backup-Agent, Anmeldedienst) nutzen Node 22.

## 2. Modus wählen

Der Modus wird bei der Erstinstallation gewählt und in `.saas-instant-mode` festgeschrieben (Datei mit Rechten 444, Inhalt `mode=<modus>`). Danach lehnt `install.sh` einen anderen Modus ab. Wer wechseln will, installiert neu in einem leeren Verzeichnis.

| Modus | Bedeutung |
|---|---|
| `single` | Genau eine Verwaltung, kein Portal. Eine zweite Verwaltung lehnt `install.sh` ab. |
| `portal` | Mehrere Verwaltungen (je eigene Datenbank) und ein Portal mit gemeinsamer Anmeldung (`portal-auth`, OIDC): Liste der Verwaltungen, Konten und Rollen, keine Kundendaten. Siehe [operations/sso.md](operations/sso.md). |

## 3. Installieren

```bash
./install.sh --mode single --software mein-produkt
# oder
./install.sh --mode portal --software produkt-a
```

Optionen (aus `./install.sh --help`):

| Option | Wirkung |
|---|---|
| `--mode single\|portal` | Betriebsart, nur bei der Erstinstallation wählbar |
| `--portal-url <url>` | Modus portal: öffentliche Adresse des Portals (Aussteller der Anmeldung), nur beim ersten Mal |
| `--app-url <url>` | öffentliche Adresse der Verwaltung (nur beim Anlegen) |
| `--admin-email <e>`, `--admin-name <n>` | Modus portal: erstes Portal-Konto |
| `--software <slug>` | Kennung: a-z, 0-9, Bindestrich, 1 bis 40 Zeichen |
| `--name "<Name>"` | Anzeigename der Software, kommt als `product.name` ins Manifest (nur beim Anlegen; 1 bis 200 Zeichen) |
| `--dir <pfad>` | Zielverzeichnis (Vorgabe: der Ordner von `install.sh`) |
| `--host <name>` | Hostname für die Adressen in der `.env` (Vorgabe `localhost`) |
| `--non-interactive` | keine Rückfragen; `--mode` und `--software` sind dann Pflicht |
| `--dry-run` | zeigt, was geschähe; schreibt nichts, auch keinen Modus-Lock, und startet nichts |
| `--no-start` | legt alles an (auch den Modus-Lock), startet aber nichts und braucht kein Docker |
| `--yes` | Bestätigungen mit Ja beantworten |

Was `install.sh` anlegt:

- `.saas-instant-mode` (nur beim ersten Lauf)
- `installations/<slug>/.env`, Rechte 600: Compose-Projektname, `SAAS_INSTANT_SLUG`, Port (ab 8080, der nächste freie), `CONTROL_APP_URL`, `CONTROL_RP_ID`, `COOKIE_SECURE`, `CONTROL_TRUST_PROXY`, zufällige Werte für `CONTROL_POSTGRES_PASSWORD`, `JWT_SECRET`, `CONTROL_CONFIG_KEY` und für den Backup-Agent (`BACKUP_AGENT_SECRET`, `AGENT_STATE_KEY`, `BACKUP_REPORT_KEY`, `BACKUP_DB_PASSWORD`), und `MANIFEST_HOST_DIR`. Steht im App-Manifest unter `provisioning.instanceDomainBase` eine echte Domain (nicht der Platzhalter `example.com`), trägt `install.sh` sie als `CONTROL_INSTANCE_BASE_DOMAIN` ein (Verweise der Oberfläche auf Instanzen, siehe [manifest.md](manifest.md)). Existiert die `.env` schon, bleiben ihre Werte unverändert.
- `installations/<slug>/manifests/admin.yaml` (Verwaltungs-Manifest) und `installations/<slug>/manifests/apps/<slug>.yaml` (App-Manifest): Kopien von `manifest.example/`, die App-Datei mit Ihrer Kennung als `product.slug`
- im Modus `portal` zusätzlich `portal/portal.env` (Port ab 8090, Aussteller-Adresse und die Geheimnisse des Anmeldedienstes, Rechte 600) und `portal/registry/registry.json` (Liste der Verwaltungen; nur dieses Unterverzeichnis wird in den Portal-nginx gemountet, `portal.env` bleibt außerhalb. Eine ältere `portal/registry.json` verschiebt `install.sh` bzw. `bin/saas-instant` beim nächsten Lauf dorthin)

Danach startet `docker compose` je Verwaltung die Dienste `control-db` (Postgres 16), `control-db-roles` (Einmalauftrag), `control-api`, `control-web`, `invoice-renderer`, `backup-agent` und `docker-socket-proxy`; im Modus `portal` zusätzlich das Portal samt Anmeldedienst. Beim Start der API laufen die Datenbankmigrationen (`prisma migrate deploy`). Das Sicherungsziel richten Sie danach in den Einstellungen ein ([operations/backup-and-recovery.md](operations/backup-and-recovery.md)).

**Wichtig:** Die `.env` enthält Geheimnisse. Nicht einchecken, nicht kopieren, sichern. `CONTROL_CONFIG_KEY` verschlüsselt Werte in der Datenbank (z. B. TOTP-Geheimnisse, Instanz-Tokens); geht er verloren oder wird er getauscht, sind diese Werte unlesbar.

### Weitere Verwaltung (nur Modus portal)

```bash
bin/saas-instant add produkt-b [--name "Produkt B"] [--app-url https://…]
bin/saas-instant portal set-role <email> produkt-b admin|staff|none
```

Die neue Verwaltung meldet über das Portal an und wird beim Anmeldedienst registriert.
Weitere Portal-Befehle (`portal first-account`, `register`, `enable`, `setup-link`,
`unlock`, `clients`, `key-rotate`) zeigt `bin/saas-instant help`.

### Weitere Befehle

```
bin/saas-instant list                 Verwaltungen und Adressen
bin/saas-instant status [slug]        Containerstatus
bin/saas-instant up [slug]            starten (ohne slug: alle, im Modus portal samt Portal)
bin/saas-instant down [slug]          stoppen, Daten bleiben erhalten
bin/saas-instant emergency <slug> …   Notfallkommandos im Container
```

## 4. Erstes Konto und Manifest

Die Verwaltung startet ohne Konto. Das erste Konto legen Sie im Container an; nur solange es kein einziges Konto gibt:

```bash
bin/saas-instant emergency mein-produkt first-account admin@example.com "Vorname Nachname"
```

Das Kommando gibt einen Registrierlink aus (15 Minuten gültig, das Konto bekommt die Rolle `owner`). Im Browser öffnen und dort einen Passkey anlegen. Weitere Notfallkommandos:

| Kommando | Wirkung |
|---|---|
| `emergency <slug> enrollment <kennung>` | Link zum Anlegen eines Passkeys (15 Minuten) |
| `emergency <slug> password <kennung>` | Link zum Setzen eines neuen Passworts (15 Minuten) |
| `emergency <slug> unlock <kennung>` | Kontosperre und Fehlversuche zurücksetzen |

`<kennung>` ist Benutzername oder E-Mail-Adresse. Es gibt kein „Passwort vergessen“ per E-Mail.

Dann die Manifeste anpassen: `installations/<slug>/manifests/`, Felder siehe [manifest.md](manifest.md). Die Manifeste werden **nur beim Start** gelesen. Ein ungültiges Manifest verhindert den Start (mit allen Fehlern in der Log-Ausgabe); ein fehlendes Verzeichnis führt zu neutralen Vorgaben ohne App und einer Warnung. Weitere Apps: je eine Datei `apps/<slug>.yaml` im selben Verzeichnis. Nach Änderungen:

```bash
bin/saas-instant down mein-produkt && bin/saas-instant up mein-produkt
```

## 5. TLS und Betrieb hinter einem Proxy

`install.sh` richtet die Verwaltung für den lokalen Test über `http` ein (`COOKIE_SECURE=0`, `CONTROL_TRUST_PROXY=1`); mit `--app-url https://…` setzt es stattdessen `COOKIE_SECURE=1`, `CONTROL_TRUST_PROXY=2` und leitet `CONTROL_RP_ID` aus der Adresse ab. Für den Betrieb im Netz stellen Sie einen TLS-Proxy vor `control-web` (veröffentlichter Port, Vorgabe 8080, standardmäßig nur an `127.0.0.1` gebunden; `CONTROL_WEB_BIND` ändert das, dann muss der Port durch eine Firewall außerhalb von Docker geschützt sein, weil `X-Forwarded-For` sonst frei wählbar ist) und passen in `installations/<slug>/.env` an:

```bash
CONTROL_APP_URL=https://verwaltung.example.com
CONTROL_RP_ID=verwaltung.example.com
COOKIE_SECURE=1
CONTROL_TRUST_PROXY=2
```

Der TLS-Proxy muss `X-Forwarded-For` selbst setzen (anhängen oder überschreiben) und auf demselben Host laufen oder `CONTROL_WEB_BIND` auf seine Adresse stehen.

Zum Betrieb gehört:

- `JWT_SECRET` wird beim Start geprüft: mindestens 32 Zeichen und kein Beispielwert, sonst startet die Verwaltung nicht. `install.sh` erzeugt einen passenden Wert.
- „Abmelden“ beendet alle Sitzungen des Kontos, nicht nur die des aktuellen Geräts.
- Eine Sitzung endet spätestens 90 Tage nach der Anmeldung, auch wenn sie laufend erneuert wird.
- Ein TOTP-Code ist nur einmal verwendbar; derselbe Code wird innerhalb seines Zeitfensters nicht ein zweites Mal angenommen.
- Der Docker-Port von `control-web` ist standardmäßig an `127.0.0.1` gebunden (`CONTROL_WEB_BIND`, Vorgabe `127.0.0.1`).

Danach `bin/saas-instant up <slug>` (Compose erzeugt den Container mit den neuen Werten neu).

| Variable | Bedeutung und Folge bei falschem Wert |
|---|---|
| `COOKIE_SECURE` | `1` setzt das `Secure`-Flag der Cookies; sie gelten dann nur über HTTPS. Vorgabe im Code und im Compose ist `1`. Hinter TLS **muss** `1` stehen. Bleibt `0` hinter TLS, sind die Sitzungs-Cookies nicht auf HTTPS beschränkt. Steht `1` bei reinem `http`, schlägt die Anmeldung fehl, weil der Browser die Cookies nicht annimmt. |
| `CONTROL_APP_URL` | Öffentliche Adresse der Oberfläche mit Schema (und Port, falls nicht Standard). Sie ist der einzige erlaubte CORS-Ursprung, der von WebAuthn erwartete Origin und die Basis der Notfall-Links. Stimmt sie nicht mit der Adresse im Browser überein, scheitern API-Aufrufe und Passkeys. |
| `CONTROL_RP_ID` | Relying-Party-ID für Passkeys: die **nackte Domain** ohne Schema und ohne Port, passend zu `CONTROL_APP_URL`. Passkeys sind an diese ID gebunden. **Wird sie später geändert, funktionieren bereits registrierte Passkeys nicht mehr.** Daher vor dem ersten Passkey richtig setzen. |
| `CONTROL_RP_NAME` | Name im Passkey-Dialog des Browsers. |
| `CONTROL_TOTP_ISSUER` | Name in der Authenticator-App. |
| `CONTROL_TRUST_PROXY` | Anzahl der Proxys vor der API, denen `X-Forwarded-For` geglaubt wird: `1` = nur das mitgelieferte nginx in `control-web`, `2` = zusätzlich ein TLS-Proxy davor. Bestimmt die IP im Audit-Log und im Rate-Limit. Zu hoch ist gefährlich (ein selbst gesetzter `X-Forwarded-For` wird geglaubt, das Rate-Limit lässt sich umgehen), zu niedrig zeigt nur die Proxy-Adresse. Ein leerer Wert gilt als 0, ein ungültiger bricht den Start ab. |
| `CONTROL_INQUIRY_TRUST_PROXY` | Dasselbe für den öffentlichen Anfrageweg (`/api/public`, `/api/consent/subscription`), dessen Kette länger ist, weil das Formular über das nginx der Webseite kommt. Die Zahl nennt, wie viele Einträge von rechts in `X-Forwarded-For` bis zum Besucher zu überspringen sind. Sie ist der Rückfall; Vorrang hat die Kopfzeile `x-sender-ip`, die das nginx der Webseite selbst schreibt. Sie greift nur mit gültigem `CONTROL_INQUIRY_KEY`. Vorgabe im mitgelieferten `docker-compose.yml`: `2` (Webseiten-nginx, `control-web`, keine weiteren Proxys). Steht davor ein TLS-Proxy, ist es `3`. Die Coolify-Referenz `reference/docker-compose.control.coolify.yml` hat zwei Traefik in der Kette (Traefik, Webseiten-nginx, Traefik, `control-web`) und steht deshalb auf `4`. Zu hoch macht die Herkunft im Nachweis und das Rate-Limit fälschbar, zu niedrig lässt alle Besucher ein Kontingent teilen. Ein ungültiger Wert (keine ganze Zahl >= 1) bricht den Start ab. |

Hinweise zum Proxy:

- Er muss `Host` und `X-Forwarded-For` unverändert bzw. anhängend weiterreichen.
- `docker-compose.yml` veröffentlicht `control-web` als `${CONTROL_WEB_PORT}:80` auf **allen** Schnittstellen. Läuft der Proxy auf demselben Host, sperren Sie den Port per Firewall nach außen oder binden Sie ihn selbst an `127.0.0.1`; sonst ist die Verwaltung auch ohne TLS erreichbar.
- Das mitgelieferte nginx (`control-web`) proxyt `/api/` an `control-api:3001` und maskiert Token-Pfade im Zugriffslog. Ein eigener Proxy davor sollte Token-Pfade (`/api/intake/…`, `/api/consent/…`, Notfall-Links) ebenfalls nicht im Klartext protokollieren.
- Im Modus `portal` schreibt `install.sh` die Adressen in `portal/registry/registry.json` aus `CONTROL_APP_URL` der Verwaltungen (Vorgabe `http://<host>:<port>`; hinter TLS beim Anlegen `--app-url https://…` angeben). Ein erneuter `install.sh`- oder `add`-Lauf schreibt die Datei neu.
- Der Betrieb mit Coolify für die Verwaltung selbst ist in `reference/docker-compose.control.coolify.yml` skizziert (Traefik terminiert TLS, nur `control-web` bekommt eine Domain). Das ist eine Vorlage, kein getesteter Weg.

## 6. Postausgang

Ohne `SMTP_HOST` verschickt die Verwaltung nichts; Anmeldecodes landen dann nur in der Server-Konsole. Für den Betrieb setzen Sie in der `.env`:

```bash
SMTP_HOST=smtp.example.com
SMTP_PORT=587          # 465 = SMTPS, 587/25 = STARTTLS
SMTP_USER=...
SMTP_PASS=...
SMTP_FROM=Mein Produkt <noreply@example.com>
```

- `SMTP_FROM` aus der Umgebung hat Vorrang vor `mail.senderName`/`mail.senderAddress` des Manifests. Der Compose gibt `SMTP_FROM` immer weiter (leer, wenn in der `.env` nicht gesetzt), und ein leerer Wert zählt als gesetzt. Setzen Sie `SMTP_FROM` deshalb ausdrücklich.
- Mit `NODE_ENV=production` (Vorgabe im Compose) prüft der Start, dass alle Absenderadressen auf der Maildomäne liegen (`mail.domain`, sonst die Domäne von `mail.senderAddress`); sonst startet die Verwaltung nicht.
- `SMTP_TLS_ERZWINGEN=0` ist in Produktion nicht zulässig.
- Die Mailtexte sind in v1 deutsch.

## 7. Instanzverwaltung mit Coolify

Ohne `CONTROL_COOLIFY_TOKEN` bleibt die Instanzverwaltung sichtbar aus (HTTP 503); alle anderen Bereiche laufen unverändert. Nötig sind:

1. In Coolify ein **eigenes API-Token** für die Verwaltung. Es braucht lesende Rechte auf Anwendungen und Server sowie das Recht, Anwendungen anzulegen, **und Anwendungen zu löschen**: Seit 1.2.0 löscht die Verwaltung eine archivierte Instanz 14 Tage nach der Archivierung samt Volumes (Regel R1/R4, siehe [operations/security-model.md](operations/security-model.md)). **Bestandsinstallationen:** Das bisherige Token (ohne Löschrecht) um das Löschrecht erweitern, sonst schlägt die Löschung sichtbar fehl (Aufgabe „Löschung fehlgeschlagen“); es geht nichts verloren, die Instanz bleibt stehen.
2. Die UUIDs von Projekt und Server (bei privatem Repository auch des Deploy-Keys) aus Ihrer Coolify-Installation.
3. Ein Git-Repository mit der Compose-Definition Ihrer Software (Vorlage: `docker-compose.coolify.yml`, die den [Instanz-Vertrag](instance-contract.md) zeigt) und, nur bei einem privaten Repository (`git@`/ssh), der Deploy-Key mit Lesezugriff darauf. Ein öffentliches https-Repository braucht keinen Deploy-Key.
4. SMTP-Daten, die jede neue Instanz mitbekommt. Ohne Host und Absender wird **keine** Instanz angelegt.
5. Im App-Manifest den Abschnitt `provisioning` (Basisdomain, Präfix, Pfade, Repository), siehe [manifest.md](manifest.md).

Umgebungsvariablen, die der Code liest (`apps/control/src/coolify/coolify.config.ts` für den Anbieter, `apps/control/src/instances/instance-contract.service.ts` für den Instanz-Vertrag; Rangfolge: Umgebung, dann Manifest, dann Vorgabe):

| Variable | Bedeutung |
|---|---|
| `CONTROL_COOLIFY_TOKEN` | API-Token; ohne ihn ist die Anbindung aus |
| `CONTROL_COOLIFY_API_URL` | Vorgabe `http://localhost:8000/api/v1`; muss mit `http` beginnen |
| `CONTROL_COOLIFY_PROJECT_UUID`, `CONTROL_COOLIFY_SERVER_UUID`, `CONTROL_COOLIFY_DEPLOY_KEY_UUID` | gehören zu Ihrer Coolify-Installation, keine Vorgabe; der Deploy-Key ist nur bei privaten Repositories (`git@`/ssh) nötig |
| `CONTROL_COOLIFY_BRANCH` | Branch der Instanz-Compose (Vorgabe `main`), gilt für alle Apps. Repository und Compose-Pfad stehen je App im Manifest (`provisioning.repository`, `provisioning.composePath`). |
| `CONTROL_COOLIFY_UMGEBUNG` | Coolify-Umgebung (Vorgabe `production`) |
| `CONTROL_COOLIFY_OWN_APPLICATIONS` | kommagetrennte eigene Anwendungen, die der Abgleich nicht als verwaist meldet |
| `CONTROL_INSTANCE_BASE_DOMAIN`, `CONTROL_INSTANCE_PREFIX` | überschreiben `provisioning.instanceDomainBase` und `provisioning.instancePrefix` **für alle Apps** (bei mehreren Apps besser im jeweiligen Manifest setzen) |
| `CONTROL_INSTANCE_SETUP_PATH`, `CONTROL_INSTANCE_SETUP_STATUS_PATH`, `CONTROL_INSTANCE_METRICS_PATH` | überschreiben die Pfade des Instanz-Vertrags **für alle Apps** |
| `CONTROL_INSTANCE_SMTP_HOST`, `_PORT`, `_USER`, `_PASS`, `_FROM` | Postausgang der Instanzen; `HOST` und `FROM` sind Pflicht |
| `CONTROL_METRICS_FETCH_ENABLED`, `CONTROL_RECONCILIATION_ENABLED` | `nein` schaltet den nächtlichen Kennzahlenabruf (04:00) bzw. den Abgleich mit Coolify (04:30) ab |
| `CONTROL_BACKUP_KEY` | Schlüssel, mit dem sich der Backup-Agent bei `GET /api/internal/backup-plan` und `POST /api/backups` ausweist; derselbe Wert wie `BACKUP_REPORT_KEY` des Agents, das mitgelieferte Compose setzt ihn daraus ([operations/backup-and-recovery.md](operations/backup-and-recovery.md)) |
| `RECHNUNGSDIENST_URL` | Adresse des Rechnungsdienstes für PDF/A-3. Das Compose startet den Dienst `invoice-renderer` (Quelle `tools/invoice-renderer`, nur im Compose-Netz, ohne Port nach außen) und setzt `http://invoice-renderer:8080`; Vorgabe im Code ohne Compose `http://rechnungsdienst:8080`; ausdrücklich leer = PDF-Erzeugung aus |

**Ehrlicher Stand:** Diese Anbindung ist nur gegen eine Attrappe getestet. Machen Sie die erste Inbetriebnahme mit einer Test-Instanz und beobachten Sie Coolify dabei. Die Verwaltung legt an, stoppt und löscht archivierte Instanzen nach 14 Tagen; wenn das Anlegen scheitert, steht die Anwendung unter Umständen in Coolify und muss dort von Hand aufgeräumt werden (die Verwaltung löscht nur archivierte Instanzen nach Ablauf der Frist).

## 8. Weitere Betriebsvariablen

Auswahl der im Code gelesenen Variablen, die nicht Teil der Pflichtwerte sind:

| Variable | Bedeutung |
|---|---|
| `APP_TIMEZONE` | Zeitzone des Containers (Vorgabe `Europe/Berlin`); bestimmt, welcher Kalendertag „heute“ ist |
| `CONTROL_SCHEDULE_ENABLED` | `nein` schaltet den täglichen Zeitplan (03:00) ab |
| `CONTROL_AUTO_UPDATE_ENABLED` | `ja` schaltet die nächtliche Update-Automatik (05:00) ein; Vorgabe `nein`. Die Versionsprüfung (03:45) läuft immer |
| `CONTROL_PURGE_ENABLED` | `nein` schaltet die automatische Löschung archivierter Instanzen (03:15, 14 Tage nach der Archivierung) ab; Vorgabe `ja` |
| `CONTROL_OUTBOX_PROBE_ENABLED` | `nein` schaltet die stündliche Probe des Postausgangs ab (Beim Start läuft sie ebenfalls) |
| `CONTROL_INQUIRY_KEY`, `CONTROL_INQUIRY_RECIPIENT` | Schlüssel des Newsletter-Weges (der Anfrageweg je App hat einen eigenen Schlüssel je App) und Empfängeradresse (alternativ `mail.inquiryTo`) |
| `DEMO_URL`, `DEMO_LOGIN_USER`, `DEMO_LOGIN_PASS` | Zugangsdaten der öffentlichen Demo, die bei einer Demo-Anfrage an die anfragende Person gehen |
| `CONTROL_MAIL_BASE_URL` | Basis-URL in Mails, falls abweichend von `CONTROL_APP_URL` |
| `MAIL_DOMAIN`, `MAIL_SENDER_INVOICE`, `MAIL_SENDER_BROADCAST`, `MAIL_REPLY_TO`, `MAIL_RETURN_PATH`, `MAIL_UNSUBSCRIBE_MAILTO` | Absender-Feinsteuerung; die letzte Adresse ergänzt den Abmeldeverweis im Kopf der Rundmail |
| `CONTROL_CONSENT_CLEANUP` | `nein` schaltet das stündliche Entfernen unbestätigter Newsletter-Eintragungen (nach 72 Stunden) ab |
| `CONTROL_BROADCAST_ENABLED`, `CONTROL_BROADCAST_PER_RUN`, `CONTROL_BROADCAST_INTERVAL_MS`, `CONTROL_BROADCAST_RETRY_MINUTES` | Versandlauf der Rundmails: ein/aus, Mails je Lauf (Vorgabe 20), Abstand zwischen zwei Mails in ms (Vorgabe 5000), Grundabstand der Wiederholung in Minuten (Vorgabe 15) |
| `AUTH_MODE`, `PORTAL_ISSUER`, `PORTAL_INTERNAL_URL`, `PORTAL_CLIENT_ID`, `PORTAL_CLIENT_SECRET`, `PORTAL_POST_LOGOUT_URI` | Anmeldung über das Portal; `install.sh` setzt sie im Modus `portal` ([operations/sso.md](operations/sso.md)) |
| `BACKUP_AGENT_URL`, `BACKUP_AGENT_SECRET`, `BACKUP_REPORT_KEY` | Verbindung zum Backup-Agent (Vorgabe `http://backup-agent:8787`); `install.sh` erzeugt die Geheimnisse |
| `SAAS_INSTANT_SLUG` | Kennung der Installation (nur `install.sh` und `bin/saas-instant` lesen sie); die Verwaltung selbst ist an keine App gebunden |
| `CONTROL_INVOICE_*` | Ausstellerangaben der Rechnung (überschreiben `billing.issuer`); wirken nur als Startwert, bis die Firmendaten in der Datenbank stehen (danach gilt Einstellungen → Firmendaten). `CONTROL_INVOICE_DATE_RETROACTIVE_DAYS` und `CONTROL_INVOICE_DATE_AHEAD_DAYS` begrenzen das Rechnungsdatum und gelten immer |

Die vollständige, kommentierte Liste steht in `apps/control/.env.example`. `docker-compose.yml` reicht alle diese Variablen unter ihrem Namen im Code an `control-api` durch: Was in der `.env` steht, kommt im Container an; was fehlt, bleibt dort ungesetzt, und die Vorgabe des Codes (oder des Manifests) gilt. Neue Variablen im Code gehören in den `environment:`-Block von `control-api` (Schreibweise `NAME:` ohne Wert).

## 9. Prüfen

```bash
docker compose --env-file .env.example config -q   # Compose-Datei gegen Beispielwerte prüfen
bin/saas-instant status <slug>
tests/install.test.sh                               # Test von install.sh und bin/saas-instant (ohne Docker, mit --no-start/--dry-run)
```

## Bekannte Unstimmigkeiten

Stand der Prüfung dieser Dokumentation. Das sind Fehler im Repository, keine Absicht.


Zurzeit sind keine offenen Punkte bekannt.
