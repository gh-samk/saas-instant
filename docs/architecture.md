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

## Abos und Organisationsstatus

Eine Organisation kann mehrere Apps nutzen. Jede Nutzung ist ein **Abo** (`Subscription`: Organisation x App, je App höchstens eines). Am Abo stehen die Phase (`SubscriptionPhase`), Preisstufe, abweichender Betrag, Zahlungsrhythmus, Beginn (`startedAt`) und Ende (`trialEndsAt`) der Testphase, `lastPhaseChangeAt` und `endedAt`. Die **Instanz** hängt am Abo (`Instance.subscriptionId`, eindeutig: je Abo höchstens eine), ebenso die Instanz-Vorschau und die Wiederherstellung; die Rechnungsposten tragen optional die App (`InvoiceLine.appId`, `null` bei freien Posten).

Phasen: `inquiry` (Anfrage), `demo`, `trial` (Testphase; Dauer `App.trialDays`, `trialEndsAt = startedAt + trialDays`), `paying` (Zahlend), `exempt` (Beitragsbefreit: keine Rechnungs- und Stufenaufgaben, nie ein Rechnungsposten) und `ended` (Beendet). Gewechselt wird von Hand (`PATCH /api/subscriptions/:id`, mit Notiz und Audit-Eintrag) oder vom Zeitplan, der nur `trial` nach `paying` setzt (Testphase vorbei und Preis vereinbart). **`exempt` setzt ausschließlich angemeldetes Personal von Hand:** `performStatusChange` verlangt dazu `trigger: 'manual'` und lehnt jeden anderen Auslöser ab (Zeitplan, öffentliche Anfrage, Aufnahmeformular, Seed); `exempt-only-manual.spec.ts` prüft am Quellbaum, dass es keinen anderen Weg gibt. Eine Demo lässt sich nur in Apps mit `App.demoEnabled` anlegen oder wechseln (sonst `422 demo_disabled`). Der Wechsel auf `ended` setzt `endedAt`; jeder Wechsel weg davon löscht es und setzt damit die Löschfrist dieses Abos zurück.

**Öffentlicher Anfrageweg je App.** `POST /api/public/apps/:slug/inquiry` mit Header `x-inquiry-key` (der Schlüssel dieser App; er steht nicht im Manifest, nur sein Hash in `App.inquiryKeyHash`). Erzeugen und Rotieren: `POST /api/apps/:slug/inquiry-key` (Administration, zweiter Faktor, Audit); der Klartext steht nur einmal in der Antwort. Nur aktive Apps; `demo` nur bei `demoEnabled`; Kontingent je App und Adresse. Beispiel:

```
curl -X POST https://verwaltung.example.com/api/public/apps/<slug>/inquiry \
  -H 'content-type: application/json' -H 'x-inquiry-key: <Schlüssel der App>' \
  -d '{"inquiryKind":"trial","email":"kontakt@example.org","name":"Lena Brandt","company":"Solawi Beispiel","terms":true,"termsWording":"…","termsVersion":"01.01.2026"}'
```

Die Antwort ist immer `{"ok":true}`; ob die Adresse schon bekannt ist, verrät sie nicht. Eine bekannte Organisation (Blind-Index der Kontaktadresse) bekommt nur ein neues Abo; gibt es das Abo dieser App schon, entsteht kein zweites.

- `demo`: Zugangsmail sofort, Phase `demo`, Absender und Produktname der App.
- `trial`: Bestätigungslink (Double-Opt-in, 7 Tage, einmal einlösbar, gehasht gespeichert; die Seite zeigt nur einen Knopf, erst der Klick bestätigt), danach der Erfassungsbogen. Nach dem Absenden entstehen Instanz und Einladung, Phase `trial`, `trialEndsAt = heute + App.trialDays`.
- `paid`: wie `trial`, der Bogen verlangt zusätzlich die Rechnungsadresse sowie Zustimmung zu AGB und AVV; danach `awaitingApproval = true` und die Aufgabe „Registrierung prüfen". `POST /api/subscriptions/:id/approve` (Instanz, Einladung, Phase `paying`) und `/reject` (Phase `ended`, Absage-Mail) verlangen Administration und zweiten Faktor, laufen im Audit und wirken genau einmal (bedingter Wechsel, zweiter Aufruf: `409 not_awaiting_approval`). Diese Freigabe ist fest verdrahtet und setzt nie `exempt`.
- Weg 2 (Personal legt das Abo an): `POST /api/subscriptions/:id/confirmation-request` schickt den Bestätigungslink an die Kontaktadresse; das Abo „wartet auf Bestätigung" (`confirmTokenHash` gesetzt, `confirmedAt` leer), bis der Kunde klickt. Bleibt das über die Gültigkeit hinaus aus, erscheint die Aufgabe „Bestätigung ausstehend".

Die Verwaltung läuft als ein Prozess; die Schlüssel-Hashes der Apps für den Zähler des Rate-Limits liegen deshalb im Speicher (`public/key.ts`). Wer mehrere Prozesse fährt, muss nach einer Schlüsselrotation alle neu starten. Obergrenzen gegen Missbrauch: je App und E-Mail-Domain höchstens 3 Mails in 24 Stunden (gezählt auf der registrierbaren Domain nach der Public-Suffix-Liste; große Anbieter wie gmail.com ausgenommen; hat in den letzten 30 Tagen eine Adresse der Domain für die App bestätigt, entfällt die Domain-Grenze und es gilt nur die je Adresse), je Adresse und App wie bisher (Demo 1, Bestätigung 2 in 30 Tagen); die automatische Instanzanlage der Testphase ist auf 10 je App in 24 Stunden begrenzt (`AUTOMATIC_INSTANCES_PER_APP_PER_DAY`), darüber bleiben Systemnotiz und Aufgabe „Instanz fehlt". Eine Buchung, die auf Freigabe wartet, lässt sich weder per Phasenwechsel (409 `awaiting_approval`) noch mit einer Instanz von Hand umgehen. Der Rechnungslauf bildet nur Posten, deren Rhythmus zu den vollen Kalendermonaten des Leistungszeitraums passt (1, 6 oder 12 Monate), meldet die übrigen in `omitted` und weist Überschneidungen je Abo mit 409 ab.

**Der Status der Organisation ist keine Spalte.** Er wird aus den Phasen ihrer Abos abgeleitet: zahlend vor befreit vor Testphase vor Demo vor Anfrage vor beendet; ohne Abo gilt `inquiry`. Die API liefert ihn weiter als `status` (und `lastStatusChangeAt`) an der Organisation, schreibbar ist er dort nicht.

Schnittstelle: `GET`/`POST /api/companies/:id/subscriptions`, `PATCH /api/subscriptions/:id` (Phase, Preisstufe, Rhythmus, Start und Ende der Testphase), `POST /api/subscriptions/:id/trial-extension` (`{ trialEndsAt, note }`: verlängert nur eine laufende Testphase, neues Ende nach dem bisherigen und höchstens 365 Tage in der Zukunft, Begründung Pflicht; bedingtes Update, Notiz an der Organisation und Audit-Eintrag mit alt/neu; der Zeitplan richtet sich danach nach dem neuen Ende), `GET /api/settings/apps` und `PATCH /api/settings/apps/:slug` (Admin, zweiter Faktor beim Speichern: `demoEnabled`, `trialDays` 1–365; die Dauer gilt für neue Testphasen, laufende behalten ihr `trialEndsAt`; Audit `app.settings.updated`); der abweichende Betrag nur über `POST|PATCH /api/subscriptions/:id/payment-details(/reveal)` hinter dem zweiten Faktor. Die Instanzrouten bleiben unter `/api/companies/:id/instance…`; bei mehr als einem Abo wählt `?app=<slug>` das Abo (sonst `409 subscription_ambiguous`).

**Rechnungslauf:** `POST /api/companies/:id/invoices/billing-run` legt je zahlendem Abo EINEN Entwurf an (Preis aus der Preisliste der App des Abos oder der abweichende Betrag, Einheit nach Rhythmus des Abos). Eine Rechnung gehört zu genau einem Abo (`Invoice.subscriptionId`, `POST /api/invoices` mit `subscriptionId`); der Nummernkreis gehört der App (`<KÜRZEL>-<JJJJ>-<NNNN>`, Kürzel je App einstellbar und nach der ersten Rechnung gesperrt); die Nummer vergibt wie immer erst das Festschreiben. PDF, Rechnungsmail und Zahlungserinnerung kommen im Design des Ausstellers (Firmenprofil), nie in der Marke einer App; ohne Kürzel oder ohne Ausstellerprofil entsteht keine Rechnung, und unter „Heute“ steht eine Aufgabe.

Wo die Oberfläche noch keine App auswählt, gilt die Standard-App (erste aktive nach Slug), im Code mit `UI 2.0: App-Auswahl` markiert.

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

## Regel R1: nie löschen, außer 14 Tage nach der Archivierung

> Die Verwaltung kennt genau eine Datenbank (`control`). Es gibt keine zweite `DATABASE_URL`, keinen SQL-Zugang zu Kundeninstanzen und keinen Codepfad, der ein Deployment oder eine Datenbank löscht. **Einzige Ausnahme (seit 1.2.0):** die automatische Löschung einer archivierten Instanz 14 Tage nach der Archivierung (`PurgeService`).

Wie das gesichert ist:

- Die Provisioner-Schnittstelle hat außer `create`, `status`, `stop` und `start` (Wiederaufnahme nach einer Pause) genau eine Löschmethode, `deleteApplication`, und genau einen Aufrufer: `instances/purge.service.ts`. Was dort nicht steht, lässt sich nirgends aufrufen.
- `coolify/no-delete-path.spec.ts` prüft über den Quellbaum: abschließende Methodenliste des Clients, genau ein HTTP-DELETE (in `deleteApplication`, gegen `/applications/{uuid}`), Löschaufrufe nur an den benannten Stellen, kein Löschaufruf gegen die Beweismodelle (Instanz, Kennzahl, Sicherung, Audit-Log) außer im `PurgeService`, dessen Reihenfolge und Bedingungen der Test ebenfalls festhält.
- **Die Löschung** (täglich 03:15, abschaltbar mit `CONTROL_PURGE_ENABLED=nein`, nur bei entsperrtem Tresor), je Instanz, nur wenn ihr Abo seit 14 Tagen `ended` ist (`Subscription.endedAt`, ein Neustart setzt die Frist zurück) UND die Instanz seit 14 Tagen archiviert ist (`archivedAt`); eine Instanz eines nicht beendeten Abos wird nie gelöscht und erscheint als Aufgabe „Löschung fehlgeschlagen“: Warnmail an die Admins 7 und 1 Tag vorher (je Frist einmal, nur Subdomain und Datum) → Coolify-Anwendung samt Volumes löschen (404 = erledigt) → der Backup-Agent löscht `instances/<subdomain>/` im Sicherungsziel (nie `invoices/`) und meldet `purged` → erst dann löscht die Verwaltung die Zeilen `InstanceRestore`, `Backup`, `Metric`; die Zeile `Instance` bleibt als Eckdatensatz („Gelöscht“: App, Organisation, Subdomain, angelegt, archiviert, `deletedAt`), alle Geheimnisse und Anbieterverweise darin werden geleert (eine gelöschte Subdomain ist über den Teilindex `Instance_subdomain_live_key` wieder frei) → die Organisation, aber nur wenn kein Abo mehr läuft und keine weitere lebende Instanz bleibt: `contactDataDelete` (die anonymisierte Hülle bleibt für Rechnungen und die Eckdatenzeile). Die Löschfrist gilt je Abo: Ein zweites, laufendes Abo hält nur die eigene Instanz am Leben, und die Organisation wird dann nicht automatisch gelöscht. Rechnungen, Rechnungsarchiv und Audit-Log bleiben immer. Schlägt ein Schritt fehl, bleibt der Rest stehen, der nächste Lauf macht dort weiter, und nach zwei Tagen über der Frist entsteht die Aufgabe „Löschung fehlgeschlagen“.
- **Archivieren** stoppt die Anwendung und setzt den Status auf `archived`; das Datenvolumen bleibt. Der Meldetext nennt den Stand der letzten Sicherung, löst aber keine aus. Ein Wiederherstellen einer archivierten oder laufenden Instanz geht nur über eine **neue** Anwendung und die anschließende Übernahme (Abschnitt „Backup-Agent“); die alte wird dabei gestoppt, nie gelöscht.
- **Erstellung verwerfen** ist nur unter vier Bedingungen möglich: Status `provisioning`; in Coolify existiert nichts (nie angelegt oder dort von Hand entfernt, ein Ausfall zählt nicht als entfernt); keine Kennzahlen; keine Sicherungen. Sie löscht nur die Zeile in der eigenen Datenbank.
- Das Coolify-Token **braucht das Löschrecht**, sonst schlägt die automatische Löschung sichtbar fehl (Aufgabe „Löschung fehlgeschlagen“); es geht nichts verloren (siehe [installation.md](installation.md), [operations/coolify-setup.md](operations/coolify-setup.md)).

Weitere Regeln, die im Code genannt und geprüft werden: **R2** der Rechnungsnummernkreis ist je App und Jahr lückenlos (Nummer erst beim Festschreiben, in derselben Transaktion, Zählerzeile mit Sperre; Format `KÜRZEL-JJJJ-NNNN`); **R4** nichts wird automatisch gelöscht (Ausnahme: archivierte Instanzen werden 14 Tage nach der Archivierung gelöscht, außer Rechnungen und dem Eckdatensatz der Instanz); **R5** alles mit Geldfolge wird vorgeschlagen, nicht vollzogen (der Zeitplan vollzieht nur einen Statuswechsel ohne Geldfolge: Testphase zu Zahlend); **R3** es gibt keine werbliche Mail: Newsletter und Einwilligungen sind entfernt. Mitteilungen je App sind Servicemails (Transaktionskanal) ohne Abmeldelink; ihren Empfängerkreis bestimmt allein der Server (`broadcast/notice.service.ts`).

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

Die Verwaltung speichert in ihrer eigenen Postgres-Datenbank (Prisma, `apps/control/prisma/schema.prisma`) unter anderem: `User`, `PasskeyCredential`, `RecoveryCode`, `EmailLoginCode`, `EmergencyEnrollment`, `Device`, `SsoSession`/`SsoAttempt` (Modus portal), `Vault` (Tresor), `Company` (Organisation), `Subscription` (Abo: Organisation x App), `Instance`, `InstancePreview`, `InstanceRestore`, `Backup`, `BackupTarget`, `Metric`, `ReconciliationRun`, `Note`, `Invoice`/`InvoiceLine`, `App` (gespiegelt aus den App-Manifesten), `PriceList`/`PriceTier` (je App), `IssuerProfile` (Firmendaten), `MailDelivery` (Postausgang und Protokoll), `Inquiry`, `FeatureFlag`, `Installation` (Name der Verwaltung), `AuditLog`. Tabellen und Spalten heißen wie Modelle und Felder (kein `@map`). Fachliche Daten sind `@db.Date`, technische Zeitstempel `DateTime`.

Geheimnisse, die die Verwaltung später braucht (TOTP-Geheimnisse, Setup- und Kennzahlen-Token je Instanz), liegen mit AES-256-GCM verschlüsselt in der Datenbank; der Schlüssel ist `CONTROL_CONFIG_KEY`.

## Laufende Aufgaben im Hintergrund

| Wann | Was | Abschaltbar mit |
|---|---|---|
| täglich 03:00 | Zeitplan: ein Statuswechsel ohne Geldfolge (Testphase zu Zahlend, 14 Tage nach Instanzstart, nur mit hinterlegtem Preis) | `CONTROL_SCHEDULE_ENABLED=nein` |
| täglich 03:15 | Löschung archivierter Instanzen 14 Tage nach der Archivierung, samt Warnmails (7 und 1 Tag vorher) | `CONTROL_PURGE_ENABLED=nein` |
| täglich 04:00 | Kennzahlen aller aktiven Instanzen abrufen (nur wenn `metricsPath` deklariert) | `CONTROL_METRICS_FETCH_ENABLED=nein` |
| täglich 04:30 | Abgleich mit Coolify; Abweichungen erscheinen in der Aufgabenliste | `CONTROL_RECONCILIATION_ENABLED=nein` |
| täglich 03:45 | Versionsprüfung: neueste Release-Tags (`vX.Y.Z`) je App per `git ls-remote` gegen das öffentliche https-Repo | nicht abschaltbar |
| täglich 05:00 | Update-Automatik: Instanzen von Apps mit „Automatisch aktualisieren“ nacheinander, je Instanz erst Sicherung, dann Ausrollen und Gesundheitsprüfung; bei Fehlschlag Rückweg auf den alten Stand, Aufgabe „Update fehlgeschlagen“, Stopp für diese App | `CONTROL_AUTO_UPDATE_ENABLED=ja` (Vorgabe aus) |
| minütlich | Versand der Mitteilungen je App aus der Warteschlange (Mailzeilen mit Schlüssel `notice:…`) | `CONTROL_BROADCAST_ENABLED` |
| stündlich | Prüfung des Postausgangs | `CONTROL_OUTBOX_PROBE_ENABLED` |
| täglich 02:40 | Integritätslauf der festgeschriebenen Rechnungen (Prüfsummen, Nummernkreis); Befunde im Audit-Log und als Aufgabe | nicht abschaltbar |
| täglich 02:30 (optional auch 14:30) | **im Backup-Agent:** Sicherung aller Instanzen und der Verwaltung | Zeitplan in Einstellungen → Sicherung |

Die Uhrzeiten gelten in der Zeitzone des Containers (`APP_TIMEZONE`, Vorgabe `Europe/Berlin`).

## Mitteilungen je App

Verwaltung → Mitteilungen ersetzt die frühere Rundmail. Die Betreiberin wählt eine App und schreibt Betreff und Text; `POST /api/broadcast/notices/preview` liefert Empfängerzahl und die Mail im Design der App (kein zweiter Faktor, es geht nichts hinaus), `POST /api/broadcast/notices/send` stellt sie ein (zweiter Faktor bei jedem Aufruf, 3 je Minute). Die Vorschau liefert ein `previewToken` (HMAC über App, Betreff, Text und Person, 30 Minuten gültig, Schlüssel per HKDF aus dem Schlüsselbund); `send` verlangt es und antwortet mit 409 `vorschau_abweichend`, wenn Inhalt oder Person nicht passen oder es abgelaufen ist. Den Versandschlüssel leitet der Server selbst ab (SHA-256 über das `previewToken`): dieselbe Vorschau ergibt genau einen Versand, auch nach Schließen und erneutem Öffnen des Dialogs; die Antwort meldet bei Wiederholung `alreadyEnqueued: true` mit der Zahl der Empfänger. Wer bewusst erneut sendet, holt eine neue Vorschau. Empfänger sind die bestätigten Kontaktadressen der Organisationen mit laufendem oder pausiertem Abo (`trial`, `paying`, `exempt`, `paused`) dieser App; Registrierungen mit unbestätigter Adresse, Anfragen, Demo-Zugänge und beendete Abos bekommen nichts. Es gibt kein Empfängerfeld. Je Organisation entsteht eine Zeile in `MailDelivery` (Kanal Transaktion, mit dem Wortlaut als Nachweis) und ein Audit-Eintrag `broadcast.enqueued`; der Versandlauf (minütlich, einzeln mit Abstand, bis zu drei Versuche) verschickt im Absender und Rahmen der App, ohne Abmeldelink und ohne `List-Unsubscribe`, mit der Fußzeile „Du bekommst diese Mitteilung, weil deine Organisation <App> nutzt.“ Jede Mail erscheint im Mail-Protokoll; unmittelbar vor dem Versand jeder Mail wird die Zugehörigkeit erneut geprüft (Abo-Phase, App, bestätigte Kontaktadresse); wer herausfällt, wird übersprungen (Zeile `rejected`, Audit-Eintrag `broadcast.skipped`).

Kundenangaben (Anschrift, Ansprechperson, Zahlung, Mandat) trägt nur die Verwaltung in den Formularen der Organisation ein. Ein Aufnahmeformular für Kunden gibt es nicht mehr; die Daten erreichen die Instanzen mit der ersten Übergabe und dem nächtlichen Abgleich (Instanz-Vertrag 2). Beim Startstand schreibt die Verwaltung ihre Werte in die Instanz und füllt leere Felder; weicht ein Wert ab und hat keine Seite einen Zeitpunkt, gewinnt die Verwaltung, danach entscheidet der spätere Zeitpunkt. `organisationChangedAt` läuft nie rückwärts (bei übernommenen App-Änderungen gilt das Maximum aus bisherigem Stempel und Zeitpunkt der App).

**Migration `20261215110000_aufraeumen_stufe5`** (unumkehrbar): entfernt die Tabellen `Consent`, `IntakeAccess` und `MailTemplate` (mit allen Zeilen, auch bestehenden Einwilligungen), die Spalten `Company.intakeCompletedAt`, `Company.intakeLinkSentAt`, `Company.newsletterConsentStatus`, `MailDelivery.consentId` und `MailDelivery.templateId`, den Typ `ConsentStatus` und die Mailart `intake` (ihre gespeicherten Texte entfallen); noch nicht versendete werbliche Mailzeilen werden als „abgebrochen“ vermerkt, versendete bleiben als Protokoll. Formulare der Webseite, die noch `newsletter` oder `newsletterWording` an den Anfrageweg senden, werden weiter angenommen; die Felder werden still ignoriert (bis die Webseiten angepasst sind). Die Zustimmung zu AGB und AVV bei zahlender Buchung liegt jetzt auf der Bestätigungsseite der Registrierung (zwei Häkchen, serverseitig erzwungen, Nachweis im Audit-Eintrag `registration.confirmed` mit Wortlaut, Fassungskennung `termsEdition` = SHA-256 über Wortlaut und die AGB-/AVV-Verweise sowie den angezeigten Verweisen; die Verweise stammen aus `mail.legalLinks` des App-Manifests, Einträge mit „AGB“, „Geschäftsbedingungen“, „AVV“ oder „Auftragsverarbeitung“ im Text).

## Sicherheit in Kürze

- Anmeldung: Passkey oder Passwort plus zweiter Faktor; mindestens ein Faktor muss eingerichtet bleiben (serverseitig erzwungen). Sitzung 30 Tage, Cookie `httpOnly`, `SameSite=Strict`, CSRF per Double-Submit (`x-csrf-token` gegen Cookie).
- Rate-Limit global 100 Anfragen je Minute, an den Anmelderouten und am öffentlichen Anfrageweg strenger.
- Server-zu-Server-Wege (Anfrageweg, Sicherungsmeldung und Sicherungsplan) sind per Schlüssel geschützt (`CONTROL_INQUIRY_KEY`, `CONTROL_BACKUP_KEY`) und von der CSRF-Prüfung ausgenommen; Aufträge der Verwaltung an den Backup-Agent sind HMAC-signiert (`BACKUP_AGENT_SECRET`); jede Ausnahme ist im Code begründet und wird von einem Test aufgezählt.
- Logs maskieren Token in Pfaden (Bestätigungslinks, Notfall-Links), im Anwendungs- wie im nginx-Zugriffslog.
- Notfallzugang nur im Container über `node dist/cli/emergency.js`; er erzeugt Links (15 Minuten), nie Passwörter, und schreibt ins Audit-Log mit Akteur `cli:<OS-Benutzer>`.

## Was nicht dazugehört

- Die verwaltete Software selbst und ihr Instanz-Image. `docker-compose.coolify.yml` ist eine Vorlage, deren Image-Quellen Sie anpassen müssen.
- Ein zweiter Provisioner und weitere Sprachen für Backend- und Mailtexte (v1).
