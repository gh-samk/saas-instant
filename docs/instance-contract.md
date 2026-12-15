# Instanz-Vertrag

Was eine Software erfüllen muss, damit saas-instant ihre Instanzen anlegen,
überwachen und (optional) auswerten kann. Die Pfade stehen im Abschnitt
`provisioning` des App-Manifests (`manifest.example/apps/beispiel-app.yaml`), je App eigene.

*English summary: a software gets three environment variables per instance
(`APP_URL`, `SETUP_TOKEN`, `METRICS_TOKEN`) and must serve one endpoint
(`GET <healthPath>`). A setup-status and a metrics endpoint are optional; if the
manifest does not declare them, the control app never calls them (no error, no
alert). Details below.*

## 1. Umgebungsvariablen (Pflicht, setzt die Verwaltung)

| Variable        | Inhalt                                                                  |
|-----------------|-------------------------------------------------------------------------|
| `APP_URL`       | Öffentliche Adresse der Instanz, z. B. `https://muster.example.com` (Domain) |
| `SETUP_TOKEN`   | Einmal-Geheimnis für das Erst-Setup (siehe 2.2)                          |
| `METRICS_TOKEN` | Nur-Lese-Geheimnis für den Kennzahlen-Endpunkt (siehe 2.3)               |

Nur auf Wunsch des App-Manifests (`provisioning.passRegistrationData: true`) kommen zwei
weitere Variablen aus der Registrierung hinzu, damit die Einrichtung das Formular
vorbelegen kann. Sie stehen nie in einer URL und liegen wie die übrige Umgebung
verschlüsselt an der Instanz:

| Variable      | Inhalt                                                          |
|---------------|-----------------------------------------------------------------|
| `SETUP_EMAIL` | E-Mail-Adresse der Ansprechperson (fehlt, wenn keine bekannt ist) |
| `SETUP_NAME`  | Name der Ansprechperson (fehlt, wenn er nicht bekannt ist)      |

Zusätzlich setzt die Verwaltung Postausgang (`SMTP_*`), `NODE_ENV`,
`COOKIE_SECURE` und frische Zufallsgeheimnisse (`POSTGRES_PASSWORD`,
`JWT_SECRET`, `SESSION_SECRET`, `CONFIG_KEY`). Eigene Variablen kommen aus
`provisioning.instanceEnv` mit den Platzhaltern `{subdomain}`, `{domain}`,
`{setupToken}`, `{metricsToken}`; `SETUP_TOKEN`, `METRICS_TOKEN`, `SETUP_EMAIL` und `SETUP_NAME` selbst lassen
sich dort nicht überschreiben.

Erklärt die App `provisioning.contract: 2`, kommen drei weitere Variablen hinzu (`ORGANISATION_TOKEN`,
`ORGANISATION_SIGNING_KEY`, `ORGANISATION_NOTIFY_URL`; auch sie sind in `instanceEnv` verboten). Der Austausch der
Organisationsdaten steht in [eigene-app-anbinden.md](eigene-app-anbinden.md).

## 2. Endpunkte

### 2.1 Health (Pflicht) — `provisioning.healthPath`, Vorgabe `/api/health`

`GET`, ohne Anmeldung. `2xx` = bereit. Die Verwaltung wartet nach dem Ausrollen
darauf, bevor sie die Instanz auf „aktiv" setzt.

```json
{ "status": "ok" }
```

### 2.2 Setup-Status (optional) — `provisioning.setupStatusPath`

`GET`, ohne Anmeldung. Nicht deklariert = wird nie gefragt. Die Verwaltung
liest nur, ob das Erst-Setup noch offen ist; sie hält den Einladungslink so
aktuell.

```json
{ "benoetigtSetup": true }
```

`true` = offen, `false` = eingerichtet; alles andere gilt als „unbekannt".

Der Einladungslink an Kundschaft lautet `https://<host><setupPath>?token=<SETUP_TOKEN>`
(`provisioning.setupPath`). Die Instanz prüft das Token und lässt das Setup
genau einmal zu.

### 2.3 Kennzahlen (optional) — `provisioning.metricsPath`

`GET`, Kopfzeile `Authorization: Bearer <METRICS_TOKEN>`; Anfrageparameter
`nameAbdruck` (Abdruck des erwarteten Organisationsnamens). Ohne gültiges Token:
`401`/`403`. Nicht deklariert = die Verwaltung überspringt die Instanz ohne
Fehler und ohne Alarm.

```json
{
  "datenbank": "erreichbar",
  "aktivePersonen": 34,
  "letzteAnmeldungAm": "2026-08-28",
  "appVersion": "0.5.2",
  "organisationsnameStimmt": true,
  "werte": { "circles": 6, "last_entry_at": "2026-08-19" }
}
```

`datenbank`: `erreichbar` | `gestoert`. Zahlen: ganze Zahlen ≥ 0 oder `null`.
Tage: `YYYY-MM-DD` oder `null`. `organisationsnameStimmt` darf fehlen oder `null`
sein („nicht gemessen"). Nur Kennzahlen, keine Personendaten.

`werte` (optional): App-spezifische Kennzahlen, Schlüssel wie in `app.metrics` des
App-Manifests ([manifest.md](manifest.md)). Die Verwaltung übernimmt nur deklarierte
Schlüssel, deren Wert zum deklarierten Typ passt: `count` ganze Zahl 0 bis 2 147 483 647,
`number` endliche Zahl (Betrag höchstens 2^53 − 1), `percent` Zahl 0 bis 100, `date`
`YYYY-MM-DD`, `text` höchstens 200 Zeichen. `null` zählt als „nicht gemessen". Unbekannte
Schlüssel und Werte falschen Typs oder falscher Größe werden verworfen und nur mit
Schlüsselname (nie dem Wert) geloggt; die übrige Antwort bleibt gültig. Fehlt `werte` oder
deklariert die App nichts, ist `values` leer. `kreise` und `letzterEintragAm` auf oberster
Ebene gibt es nicht mehr; ältere Instanzen liefern sie künftig unter `werte`.

### 2.4 Organisationsdaten (optional, Vertrag 2) — `provisioning.organisationPath`, Vorgabe `/api/organisation`
`GET` und `PUT` mit `Authorization: Bearer <ORGANISATION_TOKEN>`, dazu die signierte Änderungsmeldung der Instanz an
`ORGANISATION_NOTIFY_URL`. Schema, Signaturverfahren, Beispiele und die Prüfung „Vertrag prüfen": siehe
[eigene-app-anbinden.md](eigene-app-anbinden.md). Ohne `contract: 2` wird der Pfad nie aufgerufen.

## 3. Sicherheit

- **Setup-Token ist einmalig.** Nach erfolgreichem Setup muss die Instanz es
  ablehnen (`410`); es steht nur verschlüsselt in der Verwaltung und wird nie
  geloggt.
- **Lesetoken liest nur.** `METRICS_TOKEN` darf nichts verändern und nichts
  anderes freischalten als den Kennzahlen-Endpunkt. Vergleich in konstanter Zeit.
- Health und Setup-Status liefern nichts, was Besucher der Adresse nicht ohnehin
  sehen.
- Alle Aufrufe laufen über HTTPS mit kurzer Zeitgrenze; Antworten, die nicht der
  Form entsprechen, werden verworfen, nicht halb übernommen.
- Die Verwaltung legt Instanzen an, stoppt sie und startet sie wieder: Bei einer überfälligen Rechnung (14 Tage nach Fälligkeit) pausiert sie das Abo und stoppt die Instanz (Daten bleiben); nach der Zahlung startet sie sie wieder. Gelöscht wird nur automatisch und
  nur, wenn die Organisation seit 14 Tagen beendet und die Instanz seit 14 Tagen
  archiviert ist (Regel R1, [architecture.md](architecture.md)): dann entfernt sie die Anwendung
  samt Volumes aus Coolify. Das Datenvolumen einer Instanz bleibt beim Stoppen und
  Archivieren bis dahin erhalten. Eine Software muss dafür nichts tun.
