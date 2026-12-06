# Architektur

Aufbau von saas-instant, soweit er für Betrieb und Anbindung einer eigenen Software wichtig ist. Aussagen sind am Code geprüft; Dateinamen stehen dabei, wo sich Nachlesen lohnt.

## Bausteine

```
Repository
├── apps/control     Verwaltung: NestJS-API (Prisma, Postgres) + React-Oberfläche (Vite)
├── apps/portal      Portal (nginx + Oberfläche): Liste der Verwaltungen aus portal/registry/registry.json, Konten und Zugriffe
├── apps/portal-auth Anmeldedienst des Portals (NestJS, OIDC, eigene Postgres), nur im Modus portal
├── apps/backup-agent  Backup-Agent: verschlüsselte Sicherungen, Wiederherstellung, Löschung archivierter Instanzen im Speicher (Node/TypeScript, kein NestJS)
├── tools/invoice-renderer  Rechnungsdienst: erzeugt das PDF/A-3
├── packages/shared  gemeinsamer Code (Datum, Mailrahmen, Organisationsname, Firmenprofil ...)
├── packages/auth-core  gemeinsamer Anmeldecode (Passwort, TOTP, Passkey, Wiederherstellungscodes, Sperre)
├── packages/ui      gemeinsame UI-Bausteine
├── ops/             Datenbankrolle des Agents, Allowlist des docker-socket-proxy, nginx-Vorlagen
├── tests/           Installationstest (install.test.sh) und Ende-zu-Ende-Suiten (tests/e2e)
├── docker-compose.yml             Control-Stack einer Verwaltung
├── docker-compose.coolify.yml     Vorlage der INSTANZ (Vertrag, nicht Ihre Software)
├── manifest.example/              Vorlagen: admin.yaml und apps/<slug>.yaml
├── install.sh, bin/saas-instant   Installation und Betrieb
└── reference/                     Vorlagen und Referenz (Coolify-Compose der Verwaltung, Provisionierungsskript)
```

Eine laufende Verwaltung besteht aus diesen Containern:

| Dienst | Aufgabe |
|---|---|
| `control-db` | Postgres 16, genau eine Datenbank `control` |
| `control-api` | NestJS-Anwendung; beim Start `prisma migrate deploy`, dann die API unter dem Präfix `/api` |
| `control-web` | nginx: liefert die Oberfläche aus und proxyt `/api/` an `control-api:3001`. Er ist der einzige veröffentlichte Dienst. |
| `invoice-renderer` | Rechnungsdienst: erzeugt das PDF/A-3 (siehe [operations/billing.md](operations/billing.md)), nur im Compose-Netz, ohne Anmeldung |
| `backup-agent` | Backup-Agent (Abschnitt „Backup-Agent“): Sicherungen und Wiederherstellung, kein veröffentlichter Port |
| `control-db-roles` | Einmalauftrag bei jedem Start: legt die schreibgeschützte Datenbankrolle `backup_agent` an bzw. gleicht sie an, beendet sich danach |
| `docker-socket-proxy` | einziger Dienst mit Docker-Socket (nur lesend gemountet), Allowlist, nur für den Agent erreichbar |

Der Compose-Dienstname `control-api` ist fest; eine Prüfung (`timezone.spec.ts`) verlässt sich darauf.

## Eine Verwaltung, viele Apps

Eine Verwaltung betreut viele Apps (z. B. SozioLog, Termind) und alle Kunden. Jede App bringt ein eigenes [Manifest](manifest.md) mit (Name, Preise, Absendername, Anbindung der Instanzen); das Verwaltungs-Manifest trägt, was für alle gilt (Aussteller der Rechnungen, Mail-Grundeinstellungen, Oberfläche). Die Apps stehen in der Tabelle `App`, gespiegelt aus den App-Manifesten; Preislisten gehören je einer App. Die Verwaltung ist nicht an eine App gebunden.

## Modi: `single` und `portal`

Der Modus wird bei der Erstinstallation festgelegt und in `.saas-instant-mode` festgeschrieben (`install.sh` und `bin/saas-instant` lesen die Datei; sie hat Rechte 444). Er ist danach unveränderlich: `install.sh` verweigert einen abweichenden Modus mit einer Fehlermeldung.

- **`single`:** genau eine Verwaltung. Eine zweite Installation unter demselben Wurzelverzeichnis lehnt `install.sh` ab.
- **`portal`:** beliebig viele Verwaltungen (`bin/saas-instant add <slug>`) und ein Portal ohne Kundendaten. Das Portal lädt `registry.json` (Einträge mit `slug`, `name`, `url`), zeigt je Eintrag eine Karte und verlinkt nur auf `http`/`https`-Adressen. Der Container läuft schreibgeschützt, ohne Linux-Capabilities und mit `no-new-privileges`. `install.sh` erzeugt die `registry.json` aus den `.env`-Dateien und den Manifesten der Verwaltungen; die Adressen stammen aus `CONTROL_APP_URL` (ohne `--app-url`: `http://<host>:<port>`, siehe Einschränkungen im README).

Die Anmeldung hängt vom Modus ab. Im Modus `single` gehört sie der einzelnen Verwaltung. Im Modus `portal` melden sich alle Verwaltungen über den Anmeldedienst `portal-auth` an (OpenID Connect mit PKCE; Rollen `admin` und `staff` je Verwaltung, Step-up für sensible Aktionen); lokal gibt es dann nur noch den Notzugang. Ablauf und Betrieb: [operations/sso.md](operations/sso.md).

## Organisationsstatus

Eine Organisation hat einen von fünf Status (`CompanyStatus`): `inquiry` (Anfrage), `trial` (Testphase, 14 Tage ab `instanceStartDate`), `paying` (Zahlend), `exempt` (Beitragsbefreit: keine Rechnungs- und Stufenaufgaben) und `ended` (Beendet). Gewechselt wird von Hand (mit Notiz und Audit-Eintrag) oder vom Zeitplan, der nur `trial` nach `paying` setzt. Der Wechsel auf `ended` setzt `endedAt`; jeder Wechsel weg davon löscht es und setzt damit die Löschfrist zurück. Die Altwerte aus Versionen vor 1.2.0 (`demo`, `pilot_*`, `review_pending`, `dormant`) bildet die Migration auf die fünf ab ([rename-glossary.md](rename-glossary.md)).

## Provisioner

Die Verwaltung weiß nicht, wie eine Instanz entsteht, nur dass es einen Anbieter gibt, der drei Dinge kann (dazu kommt die eine Löschung, siehe Regel R1) (`apps/control/src/provisioning/provisioner.ts`):

| Operation | Wirkung |
|---|---|
| `create(request, hooks)` | Instanz anlegen: Anwendung erzeugen, Umgebung setzen, Domain hängen, ausrollen; kehrt zurück, wenn das Ausrollen durch ist, oder wirft `ProvisioningFailedError` mit lesbarem Grund |
| `status()` / `status(ref)` | Auskunft über alle bzw. eine Instanz; `null`, wenn der Anbieter sie nicht kennt |
| `stop(ref)` | Instanz stoppen; die Daten bleiben bestehen |

Es gibt in v1 genau einen Anbieter, `CoolifyProvisioner` (`apps/control/src/coolify/`). Jede Instanz trägt ihren Anbieter (`Instance.provider`) und ihre Kennung dort (`Instance.providerRef`); die `ProvisionerRegistry` (`provisioning/provisioner-registry.ts`) liefert je Name den passenden `Provisioner`, neue Instanzen bekommen den ersten eingetragenen. Ein zweiter Anbieter wird in seinem eigenen Ordner geschrieben und in `CoolifyModule` (dort steht die einzige Stelle, die die Registry zusammensetzt) als weiterer Eintrag ergänzt. Der Betriebszustand ist neutral (`running | stopped | failed | unknown`); die Übersetzung aus der Sprache des Anbieters leistet nur dessen Provisioner. Außerhalb von `coolify/` kommt der Name Coolify in keinem Bezeichner vor; `src/no-provider-names.spec.ts` prüft das mit einer kurzen, begründeten Ausnahmeliste. Der anbieterunabhängige Instanz-Vertrag (Domain, Pfade, Versanddaten, Umgebungsvorlagen) liegt in `instances/instance-contract.service.ts`.

Ablauf des Coolify-Anbieters bei `create`: Anwendung anlegen (die Referenz, bei Coolify die UUID, wird sofort festgehalten), Umgebungsvariablen setzen, ein erstes Mal ausrollen (Coolify liest dabei die Compose-Datei), Domain setzen (bei Coolifys Antwort „ohne Compose-Datei“ mit Geduld wiederholt), Quellstand festhalten, ein zweites Mal ausrollen. Zeitgrenze je Ausrollen 600 s.

Ablauf aus Sicht der Verwaltung (`InstanceService`, `InstanceProvisioningService`): Eine Organisation hat **höchstens eine** Instanz. Die Subdomain wird vor dem Anlegen gegen die Datenbank und gegen Coolify auf Verfügbarkeit geprüft; eine Vorschau (gültig 15 Minuten) zeigt vorab, was angelegt würde. Das Anlegen läuft im Hintergrund, der Fortschritt steht in der Instanzkarte. Danach wartet die Verwaltung auf die Gesundheitsprüfung der Instanz (`healthPath`) und setzt sie erst dann von `provisioning` auf `active`. Hängt eine Erstellung länger als 15 Minuten, gilt sie als festgefahren.

Jede neue Instanz bekommt **frische Zufallsgeheimnisse**, nichts wird zwischen Kunden geteilt, dazu die Variablen des [Instanz-Vertrags](instance-contract.md). Fehlen die SMTP-Daten für Instanzen, wird beim Anbieter gar nichts angelegt.

Die vollständige Umgebung jeder Instanz (alle Geheimnisse) wird beim Anlegen **verschlüsselt** in `Instance.environmentEncrypted` abgelegt (AES-256-GCM mit dem Schlüssel aus `CONTROL_CONFIG_KEY`, also ohne entsperrten Tresor). Sie steht nie in einer API-Antwort, einem Log oder dem Audit-Log. Der Schlüssel gehört **getrennt vom Datenbank-Backup** gesichert; siehe [Sicherheitsmodell](operations/security-model.md).

## Regel R1: nie löschen, außer 90 Tage nach der Archivierung

> Die Verwaltung kennt genau eine Datenbank (`control`). Es gibt keine zweite `DATABASE_URL`, keinen SQL-Zugang zu Kundeninstanzen und keinen Codepfad, der ein Deployment oder eine Datenbank löscht. **Einzige Ausnahme (seit 1.2.0):** die automatische Löschung einer archivierten Instanz 90 Tage nach der Archivierung (`PurgeService`).

Wie das gesichert ist:

- Die Provisioner-Schnittstelle hat außer `create`, `status` und `stop` genau eine Löschmethode, `deleteApplication`, und genau einen Aufrufer: `instances/purge.service.ts`. Was dort nicht steht, lässt sich nirgends aufrufen.
- `coolify/no-delete-path.spec.ts` prüft über den Quellbaum: abschließende Methodenliste des Clients, genau ein HTTP-DELETE (in `deleteApplication`, gegen `/applications/{uuid}`), Löschaufrufe nur an den benannten Stellen, kein Löschaufruf gegen die Beweismodelle (Instanz, Kennzahl, Sicherung, Audit-Log) außer im `PurgeService`, dessen Reihenfolge und Bedingungen der Test ebenfalls festhält.
- **Die Löschung** (täglich 03:15, abschaltbar mit `CONTROL_PURGE_ENABLED=nein`, nur bei entsperrtem Tresor), je Instanz, nur wenn die Organisation seit 90 Tagen `ended` ist (`endedAt`, ein Neustart setzt die Frist zurück) UND die Instanz seit 90 Tagen archiviert ist (`archivedAt`); eine nicht beendete Organisation wird nie gelöscht und erscheint als Aufgabe „Löschung fehlgeschlagen“: Warnmail an die Admins 14 und 3 Tage vorher (je Frist einmal, nur Subdomain und Datum) → Coolify-Anwendung samt Volumes löschen (404 = erledigt) → der Backup-Agent löscht `instances/<subdomain>/` im Sicherungsziel (nie `invoices/`) und meldet `purged` → erst dann löscht die Verwaltung die Zeilen `InstanceRestore`, `Backup`, `Metric`, `Instance` → die Organisation: ohne Rechnungen `completeDelete`, mit Rechnungen `contactDataDelete` (die Hülle bleibt für die Rechnungen). Rechnungen, Rechnungsarchiv und Audit-Log bleiben immer. Schlägt ein Schritt fehl, bleibt der Rest stehen, der nächste Lauf macht dort weiter, und nach zwei Tagen über der Frist entsteht die Aufgabe „Löschung fehlgeschlagen“.
- **Archivieren** stoppt die Anwendung und setzt den Status auf `archived`; das Datenvolumen bleibt. Der Meldetext nennt den Stand der letzten Sicherung, löst aber keine aus. Ein Wiederherstellen einer archivierten oder laufenden Instanz geht nur über eine **neue** Anwendung und die anschließende Übernahme (Abschnitt „Backup-Agent“); die alte wird dabei gestoppt, nie gelöscht.
- **Erstellung verwerfen** ist nur unter vier Bedingungen möglich: Status `provisioning`; in Coolify existiert nichts (nie angelegt oder dort von Hand entfernt, ein Ausfall zählt nicht als entfernt); keine Kennzahlen; keine Sicherungen. Sie löscht nur die Zeile in der eigenen Datenbank.
- Das Coolify-Token **braucht das Löschrecht**, sonst schlägt die automatische Löschung sichtbar fehl (Aufgabe „Löschung fehlgeschlagen“); es geht nichts verloren (siehe [installation.md](installation.md), [operations/coolify-setup.md](operations/coolify-setup.md)).

Weitere Regeln, die im Code genannt und geprüft werden: **R2** der Rechnungsnummernkreis ist lückenlos (Nummer erst beim Festschreiben, in derselben Transaktion, mit Sperre; Format `JJJJ-NNN`); **R4** nichts wird automatisch gelöscht (Ausnahmen: unbestätigte Mail-Eintragungen werden nach 72 Stunden entfernt, mit Audit-Eintrag; archivierte Instanzen werden 90 Tage nach der Archivierung gelöscht, außer Rechnungen); **R5** alles mit Geldfolge wird vorgeschlagen, nicht vollzogen (der Zeitplan vollzieht nur einen Statuswechsel ohne Geldfolge: Testphase zu Zahlend); **R3** werbliche Mail geht nur durch ein Tor, das die Einwilligung prüft.

## Backup-Agent

Sicherung und Wiederherstellung führt nicht die Verwaltung aus, sondern ein eigener Container, der Backup-Agent (`apps/backup-agent`, Node/TypeScript mit wenigen Abhängigkeiten, kein NestJS). Er ist der einzige Ort mit Zugangsdaten zum Sicherungsspeicher (S3 oder SFTP) und mit Docker-Zugriff, und dieser läuft ausschließlich über den `docker-socket-proxy` mit Allowlist. Die Verwaltung stellt das Ziel ein, löst Aufträge aus und zeigt Ergebnisse.

```
control-api ──HMAC-signiert (Port 8787, Compose-Netz)──► backup-agent ──► Sicherungsziel
     ▲                                                        │
     └── GET /api/internal/backup-plan, POST /api/backups ◄───┘  (x-backup-key)
                                         backup-agent ──► docker-socket-proxy ──► Docker-Socket
```

- **Aufträge** (`POST /v1/jobs` am Agent): `backup` (Instanz), `backup-control` (Verwaltungs-Datenbank und Rechnungsarchiv), `verify` (Größe und Prüfsumme gegen die Meta-Datei), `restore` (in einen fremden Compose-Stack). Weitere Wege: `GET /v1/health`, `GET`/`PUT /v1/target`, `POST /v1/target/test`, `GET /v1/jobs/:id`, `GET /v1/backups`.
- **Zeitplan** im Agent: täglich 02:30 Uhr, optional zusätzlich 14:30 Uhr. Die Instanzliste holt er von der Verwaltung; fertige Sicherungen meldet er dorthin zurück.
- **Verwaltungsseite:** `apps/control/src/backup-settings/` (Einstellungen, Agent-Client, Signatur) und `apps/control/src/instances/` (Sicherungen und Wiederherstellungen je Instanz). Die Verwaltung speichert vom Ziel nur unkritische Angaben, nie Zugangsdaten.
- **Getestet** ist der Agent gegen eine kleine Compose-Attrappe (Datenbank mit Volume und Coolify-ähnlichen Labels) und Ersatz-Gegenstellen für S3 und SFTP, **nicht** gegen eine echte Coolify-Installation.

Einrichtung, Wiederherstellung und das Risiko des Docker-Zugriffs: [operations/backup-and-recovery.md](operations/backup-and-recovery.md). Regeln R1/R4 und Sicherheitszusagen: [operations/security-model.md](operations/security-model.md).

## Rechnungen und GoBD

Festgeschriebene Rechnungen und das Audit-Log sind durch Datenbank-Trigger gegen Änderung und Löschung geschützt; Dokumente (PDF/A-3 mit eingebetteter strukturierter Rechnung, XML, XRechnung) werden einmal erzeugt, mit SHA-256 gespeichert und nur noch ausgeliefert. Ein nächtlicher Integritätslauf (02:40 Uhr) prüft Prüfsummen und Nummernkreis. Einzelheiten und Grenzen: [operations/gobd.md](operations/gobd.md).

## Manifest

Die Manifeste sind die einzige Stelle, an der die Verwaltung etwas über ihre Apps erfährt: `admin.yaml` (`mail`, `billing`, `provisioning`, `ui`) und je App `apps/<slug>.yaml` (`product`, `mail`, `billing`, `provisioning`, `app`) im Verzeichnis `MANIFEST_DIR`. Der `ManifestService` lädt sie einmal beim Start und prüft alles von Hand; Fehler werden gesammelt und verhindern den Start. Umgebungsvariablen überschreiben Manifest-Werte, wo das dokumentiert ist; das Manifest überschreibt neutrale Vorgaben. Felder: [manifest.md](manifest.md).

## Instanz-Vertrag

Eine Software wird verwaltbar, wenn jede Instanz

- die Variablen `APP_URL`, `SETUP_TOKEN`, `METRICS_TOKEN` (und die weiteren Grundwerte) entgegennimmt,
- einen Gesundheits-Endpunkt (`healthPath`) bietet,
- optional einen Setup-Status (`setupStatusPath`), einen Einrichtungslink (`setupPath?token=`) und einen Kennzahlen-Endpunkt (`metricsPath`, Bearer-Token) bietet.

Nicht deklarierte optionale Endpunkte werden nie aufgerufen. Vollständig: [instance-contract.md](instance-contract.md).

## Datenmodell

Die Verwaltung speichert in ihrer eigenen Postgres-Datenbank (Prisma, `apps/control/prisma/schema.prisma`) unter anderem: `User`, `PasskeyCredential`, `RecoveryCode`, `EmailLoginCode`, `EmergencyEnrollment`, `Device`, `SsoSession`/`SsoAttempt` (Modus portal), `Vault` (Tresor), `Company` (Organisation), `Instance`, `InstancePreview`, `InstanceRestore`, `Backup`, `BackupTarget`, `Metric`, `ReconciliationRun`, `Note`, `Invoice`/`InvoiceLine`, `App` (gespiegelt aus den App-Manifesten), `PriceList`/`PriceTier` (je App), `IssuerProfile` (Firmendaten), `MailTemplate`/`MailDelivery`, `Consent`, `Inquiry`, `IntakeAccess`, `FeatureFlag`, `Installation` (Name der Verwaltung), `AuditLog`. Tabellen und Spalten heißen wie Modelle und Felder (kein `@map`). Fachliche Daten sind `@db.Date`, technische Zeitstempel `DateTime`.

Geheimnisse, die die Verwaltung später braucht (TOTP-Geheimnisse, Setup- und Kennzahlen-Token je Instanz), liegen mit AES-256-GCM verschlüsselt in der Datenbank; der Schlüssel ist `CONTROL_CONFIG_KEY`.

## Laufende Aufgaben im Hintergrund

| Wann | Was | Abschaltbar mit |
|---|---|---|
| täglich 03:00 | Zeitplan: ein Statuswechsel ohne Geldfolge (Testphase zu Zahlend, 14 Tage nach Instanzstart, nur mit hinterlegtem Preis) | `CONTROL_SCHEDULE_ENABLED=nein` |
| täglich 03:15 | Löschung archivierter Instanzen 90 Tage nach der Archivierung, samt Warnmails (14 und 3 Tage vorher) | `CONTROL_PURGE_ENABLED=nein` |
| täglich 04:00 | Kennzahlen aller aktiven Instanzen abrufen (nur wenn `metricsPath` deklariert) | `CONTROL_METRICS_FETCH_ENABLED=nein` |
| täglich 04:30 | Abgleich mit Coolify; Abweichungen erscheinen in der Aufgabenliste | `CONTROL_RECONCILIATION_ENABLED=nein` |
| minütlich | Versand der Rundmail-Warteschlange | `CONTROL_BROADCAST_ENABLED` |
| stündlich | Prüfung des Postausgangs; Aufräumen unbestätigter Einwilligungen | `CONTROL_OUTBOX_PROBE_ENABLED`, `CONTROL_CONSENT_CLEANUP` |
| täglich 02:40 | Integritätslauf der festgeschriebenen Rechnungen (Prüfsummen, Nummernkreis); Befunde im Audit-Log und als Aufgabe | nicht abschaltbar |
| täglich 02:30 (optional auch 14:30) | **im Backup-Agent:** Sicherung aller Instanzen und der Verwaltung | Zeitplan in Einstellungen → Sicherung |

Die Uhrzeiten gelten in der Zeitzone des Containers (`APP_TIMEZONE`, Vorgabe `Europe/Berlin`).

## Sicherheit in Kürze

- Anmeldung: Passkey oder Passwort plus zweiter Faktor; mindestens ein Faktor muss eingerichtet bleiben (serverseitig erzwungen). Sitzung 30 Tage, Cookie `httpOnly`, `SameSite=Strict`, CSRF per Double-Submit (`x-csrf-token` gegen Cookie).
- Rate-Limit global 100 Anfragen je Minute, an den Anmelderouten und am öffentlichen Anfrageweg strenger.
- Server-zu-Server-Wege (Anfrageweg, Sicherungsmeldung und Sicherungsplan) sind per Schlüssel geschützt (`CONTROL_INQUIRY_KEY`, `CONTROL_BACKUP_KEY`) und von der CSRF-Prüfung ausgenommen; Aufträge der Verwaltung an den Backup-Agent sind HMAC-signiert (`BACKUP_AGENT_SECRET`); jede Ausnahme ist im Code begründet und wird von einem Test aufgezählt.
- Logs maskieren Token in Pfaden (Aufnahmelinks, Einwilligungslinks, Notfall-Links), im Anwendungs- wie im nginx-Zugriffslog.
- Notfallzugang nur im Container über `node dist/cli/emergency.js`; er erzeugt Links (15 Minuten), nie Passwörter, und schreibt ins Audit-Log mit Akteur `cli:<OS-Benutzer>`.

## Was nicht dazugehört

- Die verwaltete Software selbst und ihr Instanz-Image. `docker-compose.coolify.yml` ist eine Vorlage, deren Image-Quellen Sie anpassen müssen.
- Ein zweiter Provisioner und weitere Sprachen für Backend- und Mailtexte (v1).
