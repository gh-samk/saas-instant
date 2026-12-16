# Manifeste

Eine Verwaltung betreut **viele Apps** (z. B. SozioLog, Termind) und **alle Kunden**. Dafür gibt es ein Manifestverzeichnis mit **einem Verwaltungs-Manifest** und **je App einem App-Manifest**. Alle Dateien sind YAML (oder JSON, wenn die Endung `.json` ist). Die Vorlagen liegen in `manifest.example/`. Maßgeblich für alles hier ist `apps/control/src/manifest/` (Typen in `sections/*.ts`, Prüfung in `manifest.loader.ts`).

```
<MANIFEST_DIR>/
├── admin.yaml          Verwaltungs-Manifest: Absender, Aussteller, UI (gilt für alles)
└── apps/
    └── <slug>.yaml     je App eine Datei; der Dateiname ist der product.slug
```

| Datei | Abschnitte |
|---|---|
| `admin.yaml` | `mail`, `billing` (nur `issuer`, `retentionYears`), `provisioning` (nur `ownApplications`), `ui` |
| `apps/<slug>.yaml` | `product` (Pflicht), `mail` (`senderName` und Markenwerte der App), `billing` (Preise der App), `provisioning`, `app` |

## Wo es liegt und wann es gilt

- Pfad: Umgebungsvariable `MANIFEST_DIR`, sonst `./manifests`. Im Container ist es `/app/manifests`; der Compose bindet dorthin das Verzeichnis, auf das `MANIFEST_HOST_DIR` zeigt (`install.sh` setzt es auf `installations/<slug>/manifests`, nur lesend eingehängt; ohne `MANIFEST_HOST_DIR` bricht Compose ab). Das Verzeichnis, `apps/` und die Dateien dürfen keine symbolischen Verknüpfungen sein; sie werden mit einem Fehler abgelehnt. „Standard-App“ ist die erste App nach `product.slug` (nicht nach Dateiname).
- **Geladen wird einmal beim Start.** Änderungen wirken erst nach einem Neustart der Verwaltung.
- **Ungültig = kein Start.** Alle Fehler aller Dateien werden gesammelt und mit Dateipfad und Feldpfad ausgegeben (z. B. `apps/a.yaml: billing.tiers[1].key: fehlt`). Der Dateiname eines App-Manifests muss zu `product.slug` passen; ein Slug darf nur in einer Datei stehen.
- **Fehlt das Verzeichnis,** gelten neutrale Vorgaben **ohne App**, und beim Start erscheint eine Warnung. Ohne `admin.yaml` gelten die Vorgaben der Verwaltung.
- Alle Abschnitte außer `product` sind optional, ebenso jedes Feld, das unten nicht als Pflicht bezeichnet ist. Ein **unbekannter Abschnitt auf oberster Ebene** ist ein Fehler (die Abschnitte einer App stehen nicht in `admin.yaml` und umgekehrt). **Unbekannte Felder innerhalb eines Abschnitts** werden dagegen nicht gemeldet, sondern ignoriert; ein Tippfehler im Feldnamen fällt deshalb nicht auf.
- **Die App-Manifeste werden beim Start in die Tabelle `App` gespiegelt** (Upsert nach Slug; Name, Manifesttext und Hash folgen dem Manifest). `app.demo.enabled` und `app.trial.days` gelten nur **beim ersten Anlegen**; danach gehören sie der Verwaltung. Fehlt das Manifest einer bekannten App, wird sie inaktiv (`active = false`), nie gelöscht.
- Rangfolge je Wert, wo es mehrere Quellen gibt: Umgebungsvariable vor Manifest vor neutraler Vorgabe. Das gilt für `provisioning` (Coolify), für `mail` (Absender) und für `billing`; die Ausnahmen stehen bei den Feldern. **Ausnahme `billing`:** Aussteller (`billing.issuer`) und die Preise je App (`billing.tiers`, Steuersatz, Zahlungsziel) sind nur **Startwerte**. Die Verwaltung übernimmt sie einmal in ihre Datenbank (Firmendaten beim ersten Zugriff, die Preisliste **je App** beim ersten Start dieser App); danach gelten Einstellungen → Firmendaten und Einstellungen → Preise, und eine spätere Änderung im Manifest oder in `CONTROL_INVOICE_*` wirkt nicht mehr. Preise gibt es nicht als Umgebungsvariable.
- Manifeste dürfen **keine Zugangsdaten** enthalten (kein API-Token, kein SMTP-Passwort): Der Text jedes App-Manifests liegt im Klartext in der Datenbank (`App.manifestText`) und damit in Sicherungen. Jene Werte stehen in der `.env`. `provisioning.instanceEnv` lehnt fest eingetragene Werte für Variablen ab, deren Name ein Wort `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASS` oder `KEY` enthält (an Unterstrichen getrennt, z. B. `DB_PASSWORD`, nicht `KEYCLOAK_URL`).
- Nach außen gibt die Verwaltung unter `GET /api/public-config` ohne Anmeldung nur `productName`, `logoUrl` und `bound` heraus, nie Mail-, Abrechnungs- oder Provisionierungsdaten.
- **Übergang (P2a):** Stellen ohne App-Kontext (Instanz anlegen, Kennzahlen, Mails an Kunden, Preisseite, Rechnung) nehmen vorläufig die **Standard-App**: die erste aktive App nach Slug. Mit mehreren Apps ist das nur ein Platzhalter; das Abo des Kunden löst die App später auf (P2b).

## `product` (App-Manifest)

| Feld | Typ | Bedeutung |
|---|---|---|
| `name` | Text, nicht leer, **Pflicht** | Anzeigename der App (Mails, Rechnungen, Portal-Eintrag; `install.sh` liest ihn mit einer einfachen Heuristik aus der Datei). `install.sh --name "<Name>"` setzt ihn. |
| `slug` | Text, `a-z`, `0-9`, Bindestriche (nicht am Rand, nicht doppelt), **Pflicht** | Kurzname für Bezeichner und Dateiname (`apps/<slug>.yaml`). `install.sh` setzt ihn auf Ihre `--software`-Kennung. |
| `icon` | Pfad, optional | App-Icon, relativ zu `MANIFEST_DIR` (z. B. `icons/beispiel-app.svg`), ohne `..`, nur `.png`, `.svg`, `.webp`, höchstens 256 KiB. Symbolische Verknüpfungen werden nicht gefolgt; ein SVG mit Skript oder Ereignis-Attributen wird abgelehnt. Ein Fehler hier verhindert das Laden des Manifests. Die Verwaltung liefert das Icon unter `GET /api/apps/<slug>/icon` (SVG nur als Bild, mit `Content-Type` und `Content-Security-Policy`); ohne Angabe zeigt die Oberfläche die Initialen. |

Eine Verwaltung ist **nicht** an eine App gebunden: Die Tabelle `Installation` trägt nur den Namen der Verwaltung (`ui.productName`), keine Kennung einer Software.

## `app` (App-Manifest)

Startwerte für den Ablauf dieser App. Alles optional.

| Feld | Typ | Vorgabe | Bedeutung |
|---|---|---|---|
| `demo.enabled` | `true`/`false` | `false` | Ob die App eine Demo anbietet. Nur Startwert, siehe oben. |
| `trial.days` | ganze Zahl >= 1 | 14 | Dauer der Testphase in Tagen (`App.trialDays`); das Ende der Testphase eines Abos ist sein Beginn plus diese Dauer. Nur Startwert, siehe oben. |
| `metrics` | Liste aus `key`, `title`, `type` | leer | App-spezifische Kennzahlen (`key`: Kleinbuchstaben, Ziffern, Unterstrich, eindeutig; `title`: Anzeigename; `type`: `count`, `number`, `percent`, `date` oder `text`). Der Kennzahlen-Abruf übernimmt aus `werte` der Instanz nur diese Schlüssel mit passendem Typ ([instance-contract.md](instance-contract.md), 2.3); die Oberfläche kann sie über Titel und Typ generisch anzeigen. Der Schlüssel `last_entry_at` (Typ `date`) speist die Aufgabe „Seit 45 Tagen kein Eintrag". |

## `mail`

Absender und Rahmen aller Mails der Verwaltung (Anmeldecodes, Rechnungen, Instanz-Einladungen). Alle Felder unten stehen in `admin.yaml`. **Im App-Manifest** stehen unter `mail` `senderName` (Absendername der App, Vorgabe `product.name`; er ersetzt den `senderName` der Verwaltung, soweit eine App gemeint ist) und die Markenwerte aus dem Abschnitt „App-Rahmen“ unten. Die Mailtexte selbst sind in v1 deutsch und nicht über das Manifest änderbar.

| Feld | Typ | Vorgabe | Bedeutung |
|---|---|---|---|
| `senderName` | Text, nicht leer | `SAAS Verwaltung` | Absendername der Verwaltung selbst (z. B. Anmeldecodes). Wirkt nur, wenn die Umgebungsvariable `SMTP_FROM` nicht gesetzt ist (siehe unten). |
| `senderAddress` | E-Mail-Adresse | `noreply@example.com` | Absenderadresse. Wirkt nur, wenn `SMTP_FROM` nicht gesetzt ist (siehe unten); liefert außerdem die Maildomäne, wenn `domain` fehlt. |
| `footer` | Text, Zeilenumbrüche erlaubt | leer | Fußzeile jeder Mail; jede Zeile wird eine Zeile im Mailrahmen. |
| `imprint` | Text | keiner | Anbieterangaben, stehen im Mailrahmen unter `footer`. |
| `domain` | Domain | Domain von `senderAddress` | Maildomäne. In Produktion (`NODE_ENV=production`) müssen alle Absenderadressen darauf liegen (DMARC-Ausrichtung), sonst startet die Verwaltung nicht. Überschreibbar mit `MAIL_DOMAIN`. |
| `replyTo` | E-Mail-Adresse | `senderAddress` bzw. Konto des Postausgangs | Antwortadresse. Überschreibbar mit `MAIL_REPLY_TO`. |
| `websiteUrl` | `https`-Adresse | keine | Webseite des Betreibers im Mailrahmen. |
| `legalLinks` | Liste aus `text` und `url` (`https`) | leer | Verweise der Mailfußzeile (z. B. Impressum, Datenschutz). Ohne Einträge gibt es keine Verweiszeile. |
| `inquiryTo` | E-Mail-Adresse | keine | Ziel, an das Anfragen aus dem öffentlichen Anfrageweg gemeldet werden. Überschreibbar mit `CONTROL_INQUIRY_RECIPIENT`. Fehlen beide, wird die Anfrage trotzdem gespeichert, aber nicht gemeldet (Fehler im Log). |

### App-Rahmen der Kundenmails (`apps/<slug>.yaml`, Abschnitt `mail`)

Jede Mail, die im Namen einer App an Interessierte und Kundinnen und Kunden geht (Bestätigung, Demo-Zugang, Absage, Einrichtungslink, Testphase, Pause, Mitteilungen je App), hat überall denselben Aufbau, erscheint aber in der Gestaltung der App. Alle Felder sind optional. Setzt eine App **keinen** dieser Werte (und hat kein PNG-Icon), bleibt es beim Rahmen der Verwaltung. Mails ohne App (Anmeldecodes, Rechnungen, Zahlungserinnerungen) tragen immer den Rahmen der Verwaltung, denn sie gehören keiner App.

| Feld | Typ | Bedeutung |
|---|---|---|
| `accentColor` | `#rrggbb` | Farbe der Wortmarke im Mailkopf und der Handlungsknöpfe (weiße Schrift darauf). Muss gegen Weiß mindestens 4,5:1 erreichen (WCAG AA); sonst ist das Manifest ungültig und die Verwaltung startet nicht, mit der Meldung samt gemessenem Wert. Ein stiller Rückfall würde einen Tippfehler unbemerkt lassen. |
| `websiteUrl` | `https`-Adresse | Erster Verweis der Fußzeile (Anzeige: der Host). |
| `legalLinks` | Liste aus `text` und `url` (`https`) | Impressum, Datenschutz, ggf. AGB. Bei zahlenden Buchungen sollen Links auf AGB und AVV gesetzt sein: Ohne Links erscheinen die Häkchen ohne Verweis, und der Nachweis der Zustimmung enthält keine Links ([architecture.md](architecture.md), [operations/upgrade-3.0.md](operations/upgrade-3.0.md)). Ersetzen die Verweise der Verwaltung, wenn gesetzt. |
| `footer`, `imprint` | Text, Zeilenumbrüche erlaubt | Eigene Fußzeilen- und Anbieterzeilen (Impressum). Ersetzen die der Verwaltung, wenn eines von beiden gesetzt ist. |

**Aufbau jeder Mail** (App-Mails und Mails der Verwaltung gleich): oben ein abgesetzter Kopf auf weißem Grund mit Icon und Name und einer Trennlinie darunter, dann der Text, dann die Fußzeile. Zwei Zeilen `imprint` stehen untereinander. **Links im Haupttext sind Knöpfe** in der Akzentfarbe der App (Verwaltung: Hausfarbe), mindestens 44 px hoch. In den Texten steht dafür eine ganze Zeile `[[Beschriftung|{{link}}]]`; im Textteil wird daraus `Beschriftung: Adresse`. In eigenen Vorlagen je App ist als Ziel nur `{{link}}` oder `{{adresse}}` (bei Arten, die ihn kennen) erlaubt, keine feste Adresse; die Beschriftung enthält höchstens `{{app}}` und nichts mit „Abmelden“ (Kundenmails sind Transaktionsmails). Alles andere lehnt die Prüfung beim Speichern ab. Zugangsdaten-Zeilen (`  Label: Wert`) erscheinen in einem Kasten, nummerierte Zeilen mit Hängeeinzug. Eingesetzte Werte (Organisationsname usw.) können nie einen Knopf bilden. Ausgeschriebene Adressen (Instanzadresse, Demo-Adresse in den Zugangsdaten) bleiben Text.

Das **Icon** ist `product.icon`. Es erscheint im Mailkopf nur, wenn es ein **PNG** ist (SVG zeigen viele Mailprogramme nicht, WebP nicht überall) und die Verwaltung unter einer `https`-Adresse erreichbar ist (`CONTROL_MAIL_BASE_URL` bzw. `CONTROL_APP_URL`). Die Mail verweist auf `GET /api/apps/<slug>/mail-icon.png`; die Route ist öffentlich, liefert nur dieses Markenbild und kennt keine Empfängerkennung. Der Abruf steht im Zugriffslog der Verwaltung. Die Route verrät über 200/404, welche App-Slugs mit PNG-Icon existieren; das ist gewollt, denn Slugs sind nicht geheim (sie stehen in den öffentlichen Anfrage-Adressen `/api/public/apps/<slug>/inquiry` der Webseiten). Alle Werte werden beim Einsetzen in die Mail escaped.

Die Umgebung hat bei Absendern Vorrang: `SMTP_FROM`, `MAIL_SENDER_INVOICE`, `MAIL_RETURN_PATH`. **Achtung:** Das mitgelieferte `docker-compose.yml` gibt `SMTP_FROM` immer an den Container weiter, bei fehlendem Wert in der `.env` als leeren Text, und ein leerer Wert gilt als gesetzt. Dann greifen `senderName` und `senderAddress` nicht. Tragen Sie `SMTP_FROM` deshalb in der `.env` ein.

## `billing`

Grundlage der Rechnungen. In `admin.yaml` stehen Aussteller und Aufbewahrung (gelten für alle Apps), im App-Manifest die Preise der App.

### `billing.issuer`, der Rechnungsaussteller (`admin.yaml`)

| Feld | Vorgabe | Bedeutung |
|---|---|---|
| `legalForm` | `company` | Rechtsform für die Pflichtangaben: `company` (Handelsgesellschaft; GmbH, bei gesetzter persönlich haftender Gesellschafterin GmbH & Co. KG), `sole_proprietor` (Einzelunternehmen, Freiberuf) oder `association` (Verein). Unbekannte Werte sind ein Manifestfehler. Alle acht Rechtsformen der Oberfläche: [operations/invoice-legal-requirements.md](operations/invoice-legal-requirements.md) |
| `name` (nicht leer) | `Example Company` | Name des Ausstellers |
| `address` | `Example Street 1, 12345 Example City` | Anschrift als Freitext; sofern `street`/`postalCode`/`city` fehlen, wird sie nach dem Muster „Straße 1, 12345 Ort“ zerlegt |
| `taxId` | keine | Umsatzsteuer-Identnummer |
| `email` | keine | Kontakt-Adresse auf der Rechnung |
| `bankDetails` | keine | Freitext, aus dem IBAN, BIC und Institut gelesen werden, wenn `iban`/`bic`/`bankName` fehlen (Muster: `Institut, IBAN DE00 …, BIC XXXXXXXX`) |
| `street`, `postalCode`, `city`, `country` | aus `address` | strukturierte Anschrift |
| `seat` | `city` | Sitz der Gesellschaft, falls abweichend |
| `phone`, `contactName` | keine | Kontakt |
| `creditorId` | keine | SEPA-Gläubiger-Identifikationsnummer |
| `bankName`, `iban`, `bic` | aus `bankDetails` | Bankverbindung |
| `registerCourt`, `registerNumber` | keine | Registergericht und -nummer |
| `legalNotice` | wird aus Name, Sitz und Register abgeleitet | Rechtlicher Zusatz (Geschäftsbriefangaben) als Fließtext |
| `generalPartnerName`, `generalPartnerSeat`, `generalPartnerRegisterCourt`, `generalPartnerRegisterNumber`, `managingDirectors` | keine | Persönlich haftende Gesellschafterin und Geschäftsführung, siehe unten |

Reihenfolge je Angabe: Umgebungsvariable `CONTROL_INVOICE_*` (z. B. `CONTROL_INVOICE_ISSUER`, `_STREET`, `_IBAN`), dann Manifest, dann neutrale Platzhalter. **Fehlt eine Angabe überall, steht auf der Rechnung ein Platzhalter** (Example Company, Beispiel-IBAN, Beispiel-Anschrift). Füllen Sie alle Felder, die auf Ihren Rechnungen stehen sollen.

**Persönlich haftende Gesellschafterin (optional):** `generalPartnerName`, `generalPartnerSeat`, `generalPartnerRegisterCourt`, `generalPartnerRegisterNumber` und `managingDirectors` (Namen durch Komma getrennt). Ist `generalPartnerName` gesetzt, druckt das Rechnungs-PDF den Block „Persönlich haftende Gesellschafterin“ (nur die gesetzten Zeilen), nimmt sie in den rechtlichen Zusatz auf und verlangt beim Festschreiben Sitz, Registergericht, Registernummer und Geschäftsführung. Ist er nicht gesetzt, erscheint kein Block und nichts davon wird verlangt. Umgebungsvariablen `CONTROL_INVOICE_GENERAL_PARTNER*` und `CONTROL_INVOICE_MANAGING_DIRECTOR` haben Vorrang. Die Länderangabe im Fuß stammt aus `country` (`DE` wird als „Deutschland“ ausgeschrieben); ist sie leer, steht dort kein Land. Prüfen Sie ein erzeugtes PDF, bevor Sie Rechnungen versenden.

### `billing.tiers`, Preisstufen (App-Manifest)

Liste; leer oder fehlend = neutrale Vorgaben des Codes (drei Stufen, 19 %, Zahlungsziel 14 Tage). Mit Einträgen ersetzt sie diese vollständig. Das gilt nur für die erste Übernahme in die Datenbank (siehe oben). Der `key` muss nur **innerhalb der App** eindeutig sein; zwei Apps dürfen denselben Schlüssel führen.

| Feld | Typ | Bedeutung |
|---|---|---|
| `key` (Pflicht) | Text, eindeutig | technischer Schlüssel der Stufe |
| `label` | Text | Bezeichnung auf Rechnung und in der Oberfläche; Vorgabe: `key` |
| `priceCents` | Zahl >= 0, Vorgabe 0 | Preis je Monat in Cent, netto; Grundlage für die abgeleiteten Werte |
| `maxPersons` | Zahl >= 1 oder weggelassen | obere Schwelle aktiver Personen (einschließlich). Die **letzte** Stufe lässt sie weg (nach oben offen); genau eine Stufe muss offen sein, die Schwellen müssen streng steigen |
| `monthlyCents` | Zahl >= 0 | netto je Monat; Vorgabe `priceCents` |
| `halfYearlyCents` | Zahl >= 0 | netto je Halbjahr; Vorgabe 5,5 Monatsraten |
| `yearlyCents` | Zahl >= 0 | netto je Jahr; Vorgabe 11 Monatsraten |
| `setupCents` | Zahl >= 0 | einmalige Einrichtung; Vorgabe 0 |

Die Stufen werden gegen die von der Instanz gemeldete Kennzahl „aktive Personen“ (siehe [Instanz-Vertrag](instance-contract.md)) gehalten. Wird die Preistafel beim Start als fehlerhaft erkannt, startet die Verwaltung nicht, statt falsche Beträge zu berechnen.

### Weitere Felder

`taxRatePercent`, `paymentTermDays` und `averageDays` stehen im **App-Manifest**, `retentionYears` in `admin.yaml`. Rechnungsnummern haben das feste Format `JJJJ-NNN` (Jahr, fortlaufend, lückenlos je Jahr, vergeben beim Festschreiben); das Rechnungsdokument ist fest auf EUR. Ein Präfix oder eine Währung lassen sich im Manifest nicht einstellen; alte Einträge `billing.invoiceNumberPrefix` und `billing.currency` werden ignoriert.

| Feld | Typ | Vorgabe | Bedeutung |
|---|---|---|---|
| `taxRatePercent` | Zahl >= 0 | 19 | Umsatzsteuersatz in Prozent |
| `paymentTermDays` | Zahl >= 0 | 14 | Zahlungsziel in Tagen |
| `averageDays` | Zahl >= 1 | 90 | Tage für den Durchschnitt aktiver Personen |
| `retentionYears` | ganze Zahl 1 bis 30 | 8 | Aufbewahrungsfrist festgeschriebener Rechnungen in Jahren: `retentionUntil` = 31.12. des Festschreibejahres plus diese Zahl. Wirkt nur auf künftig festgeschriebene Rechnungen. Die Dauer klärt der Betreiber mit der Steuerberatung ([gobd.md](operations/gobd.md)). |

## `provisioning`

Wie Instanzen einer App angelegt, benannt und angesprochen werden (App-Manifest; nur `ownApplications` steht in `admin.yaml`). Der Teil des Instanz-Vertrags (Pfade) ist in [instance-contract.md](instance-contract.md) beschrieben.

| Feld | Typ | Vorgabe | Bedeutung |
|---|---|---|---|
| `instanceDomainBase` | Domain | `example.com` | Basisdomain der Instanzen. Überschreibbar mit `CONTROL_INSTANCE_BASE_DOMAIN` (gilt dann für alle Apps). |
| `subdomainPattern` | Text, muss `{slug}` enthalten; nur `{slug}` und `{base}` erlaubt | `{slug}.{base}` | Hostname der Instanz; `{slug}` = gewählte Subdomain, `{base}` = `instanceDomainBase`. |
| `updates.tagPattern` | Text (Regex) | `^v\d+\.\d+\.\d+$` | Welche Git-Tags der App als Release gelten (Instanz-Updater). Vorabversionen und fremde Tags zählen nie; die Quelle ist `repository` bzw. `composeSource` und muss eine öffentliche https-Adresse ohne Zugangsdaten sein. |
| `composeSource` | Text | leer | Compose-Quelle: eine Git-URL (wirkt wie `repository`) oder ein Dateipfad (wirkt wie `composePath`). `repository` und `composePath` haben Vorrang, wenn beides angegeben ist. |
| `repository` | Text | leer | Git-URL des Repositories mit der Instanz-Compose (Coolify-Quelle). Gilt je App; ohne Repository (und ohne Git-URL in `composeSource`) lässt sich keine Instanz der App anlegen. |
| `composePath` | Text, nicht leer | `/docker-compose.coolify.yml` | Pfad der Compose-Datei im Repository. |
| `instanceEnv` | Zuordnung Name zu Text | leer | Umgebungsvariablen, die jede Instanz bekommt. Platzhalter: `{subdomain}`, `{domain}` (voller Hostname), `{setupToken}`, `{metricsToken}`. Namen müssen gültige Variablennamen sein; `SETUP_TOKEN` und `METRICS_TOKEN` setzt die Verwaltung selbst und sind hier verboten; unbekannte Platzhalter sind ein Fehler. Werte aus `instanceEnv` überschreiben die Grundwerte der Verwaltung (`APP_URL`, `COOKIE_SECURE`, `NODE_ENV`, Zufallsgeheimnisse, SMTP). |
| `passRegistrationData` | `true` oder `false` | `false` | Instanz-Vertrag, optional: Gibt die Verwaltung die Angaben aus der Registrierung der Instanz mit, als Umgebungsvariablen `SETUP_EMAIL` (E-Mail-Adresse der Ansprechperson) und `SETUP_NAME` (ihr Name, falls bekannt)? Nie in der URL; wie die übrige Umgebung verschlüsselt abgelegt. `SETUP_EMAIL` und `SETUP_NAME` sind in `instanceEnv` verboten. |
| `healthPath` | Pfad mit `/` am Anfang | `/api/health` | Instanz-Vertrag: Gesundheitsprüfung (Pflicht-Endpunkt). Nicht in der Beispieldatei, aber im Code vorhanden. |
| `setupPath` | Pfad mit `/` | `/api/setup/start` | Instanz-Vertrag: Pfad des Einladungslinks `<Pfad>?token=<SETUP_TOKEN>`. Überschreibbar mit `CONTROL_INSTANCE_SETUP_PATH`. |
| `contract` | `1` oder `2` | `1` | Instanz-Vertrag, optional: `2` schaltet den Abgleich der Organisationsdaten ein (nur zusammen mit bestandener „Vertrag prüfen"-Probe). Beschrieben in [eigene-app-anbinden.md](eigene-app-anbinden.md). Mit `2` setzt die Verwaltung zusätzlich `ORGANISATION_TOKEN`, `ORGANISATION_SIGNING_KEY` und `ORGANISATION_NOTIFY_URL` (in `instanceEnv` verboten). Apps mit `1` bleiben unberührt. |
| `organisationPath` | Pfad mit `/` am Anfang | `/api/organisation` | Nur bei `contract: 2`: Endpunkt (`GET`/`PUT`) für den Datensatz der Organisation. |
| `setupStatusPath` | Pfad mit `/` | keiner | Instanz-Vertrag, optional: Einrichtungsstand. Ohne Angabe wird er nie abgefragt. Überschreibbar mit `CONTROL_INSTANCE_SETUP_STATUS_PATH`. |
| `metricsPath` | Pfad mit `/` | keiner | Instanz-Vertrag, optional: Kennzahlen (durch `METRICS_TOKEN` geschützt). Ohne Angabe überspringt der Abruf die Instanzen ohne Fehler und ohne Alarm. Überschreibbar mit `CONTROL_INSTANCE_METRICS_PATH`. |
| `instancePrefix` | Text, `a-z`, `0-9`, Bindestrich | `instance` | Coolify-Anwendungen heißen `<instancePrefix>-<subdomain>`. Überschreibbar mit `CONTROL_INSTANCE_PREFIX`. |
| `ownApplications` | Liste von Texten | leer | **Nur in `admin.yaml`.** Eigene Coolify-Anwendungen (z. B. die Verwaltung selbst), die der Abgleich nicht als verwaist meldet. Namen mit demselben Präfix-Schema. `CONTROL_COOLIFY_OWN_APPLICATIONS` hat Vorrang, auch wenn es leer ist (leer = nichts ausschließen). |

Fehlen `metricsPath` oder `setupStatusPath`, gilt der jeweilige Endpunkt als nicht vorhanden und wird nie abgefragt. Die Pfade `/api/intern/kennzahlen` und `/api/setup/status` aus der Beispieldatei sind Vorschläge für Ihre Software, keine Pflicht.

**Nicht im Manifest:** Coolify-Token, UUIDs von Projekt, Server und Deploy-Key sowie die SMTP-Daten der Instanzen stehen in der Umgebung (siehe [installation.md](installation.md), Abschnitt 7).

### `provisioning.backup`, Sicherung der Instanzen (optional)

Sagt dem Backup-Agent, wo er die Daten einer Instanz findet. **Genau eine Datenquelle ist Pflicht: Postgres (`dbName` und `dbUser`) oder SQLite (`sqliteService` und `sqlitePath`).** Beides zugleich ist ein Fehler. Bei SQLite sichert der Agent eine konsistente Kopie im laufenden Betrieb (`VACUUM INTO` per `node:sqlite` im Dienst, Node ≥ 22.13 im Image nötig) und prüft sie mit `PRAGMA integrity_check`; die Datei darf nicht auf einem Netzwerk-Mount liegen. Liegt die `.db` unter dem Uploads-Verzeichnis, steht dort auch eine (nicht konsistente) Kopie im Archiv; die Wiederherstellung ersetzt sie anschließend durch die geprüfte. **Ohne diesen Abschnitt gibt es für die Instanzen dieser App keinen Sicherungsplan**: keine Sicherung, keine Prüfung, keine Wiederherstellung ([operations/backup-and-recovery.md](operations/backup-and-recovery.md)).

| Feld | Typ | Vorgabe | Bedeutung |
|---|---|---|---|
| `dbServiceName` | Compose-Dienstname | `db` | Dienst der Instanz-Compose, der die Datenbank (Postgres) trägt |
| `dbName` | Name | Pflicht bei Postgres | Datenbankname für `pg_dump` |
| `dbUser` | Name | Pflicht bei Postgres | Datenbankbenutzer |
| `sqliteService`, `sqlitePath` | Dienstname, absoluter, normalisierter Dateipfad (ohne `..`, `//`, `/./`, abschließendes `/`) | Pflicht bei SQLite | Für Apps mit SQLite statt Postgres: Dienst, der die Datenbankdatei einhängt, und Pfad der `.db`-Datei in diesem Dienst. Nur zusammen angeben |
| `uploadsService`, `uploadsPath` | Dienstname, absoluter Pfad ohne `..`, nie die Wurzel (`/`, `/.`, `//` …); bei SQLite (`sqlitePath` gesetzt) zusätzlich normalisiert (ohne `//`, `/./`, abschließendes `/`) und nur Zeichensatz `A-Za-z0-9_./-`; bei Postgres bleibt es bei der bisherigen Regel | keine | Dienst und Verzeichnis mit Uploads bzw. Daten (bei SQLite z. B. Medien); nur zusammen angeben (beide oder keines) |
| `composeProjectPattern` | Text mit `{subdomain}` und/oder `{applicationId}` | `{subdomain}` | Compose-Projektname der Instanz im Docker-Host; `{applicationId}` ist die Coolify-UUID. Darf nicht mit `saas-instant-` beginnen (Sperrliste der Wiederherstellung) |

## `ui` (`admin.yaml`)

| Feld | Typ | Vorgabe | Bedeutung |
|---|---|---|---|
| `productName` | Text, nicht leer | `SAAS Verwaltung` | Name der **Verwaltung** in der Oberfläche (Anmeldeseite, Kopfzeile) und in der Tabelle `Installation`. Kommt über `GET /api/public-config`; `bound` ist `true`, sobald er gesetzt ist (die Platzhalter „SAAS Verwaltung“ und „Mein Produkt“ zählen nicht). Der Untertitel „Verwaltung" entfällt, wenn der Name schon auf „Verwaltung" endet. `install.sh --name` setzt ihn. |
| `logoUrl` | Text, beginnt mit `http://`, `https://` oder `/` | keines | Logo in der Oberfläche. |

Die volle Instanz-Adresse (`https://<subdomain>.<basis>`) zeigt die Oberfläche nur, wenn beim **Build** `VITE_INSTANCE_BASE_DOMAIN` gesetzt ist. Der Docker-Build setzt sie aus `CONTROL_INSTANCE_BASE_DOMAIN` der `.env`; `install.sh` übernimmt dafür `provisioning.instanceDomainBase` aus dem App-Manifest (den Platzhalter `example.com` nicht). Eine spätere Änderung wirkt erst nach `docker compose up -d --build`. Ohne Wert steht in der Oberfläche nur die Subdomain, ohne Verweis.

## Beispiel (Kurzform)

`admin.yaml`:

```yaml
mail:
  senderName: Beispiel Verwaltung
  senderAddress: noreply@example.com
  replyTo: hello@example.com

billing:
  issuer:
    name: Example Company
    street: Example Street 1
    postalCode: "12345"
    city: Example City
    taxId: DE123456789
    iban: DE00000000000000000000
  retentionYears: 8

ui:
  productName: Meine Verwaltung
```

`apps/beispiel-app.yaml`:

```yaml
product:
  name: Beispiel-App
  slug: beispiel-app

app:
  demo:
    enabled: false
  trial:
    days: 14

billing:
  tiers:
    - key: basic
      label: Basic
      priceCents: 1900
      maxPersons: 10
    - key: pro
      label: Pro
      priceCents: 4900

provisioning:
  instanceDomainBase: example.com
  subdomainPattern: "{slug}.{base}"
  repository: git@git.example.com:example/instance-compose.git
  composePath: /docker-compose.coolify.yml
  instancePrefix: instanz
  metricsPath: /api/intern/kennzahlen
  setupPath: /api/setup/start
  setupStatusPath: /api/setup/status
  instanceEnv:
    INSTANCE_MODE: production
```

Die vollständigen Vorlagen mit allen Feldern: `manifest.example/admin.yaml` und `manifest.example/apps/beispiel-app.yaml` (mit dem Abschnitt `provisioning.backup`).
