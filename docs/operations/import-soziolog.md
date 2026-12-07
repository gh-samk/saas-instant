# Import der alten SozioLog-Verwaltung

Dieses Dokument beschreibt, wie Organisationen, Anfragen, Notizen und
Einwilligungen aus einer Sicherung der alten SozioLog-Verwaltung in diese
Verwaltung übernommen werden. Das Kommando liest eine **wiederhergestellte Kopie**
der alten Datenbank und schreibt in die Datenbank der Verwaltung; es öffnet selbst
keine Dump-Datei.

**Ehrlicher Stand:** Der Ablauf ist gegen eine erfundene Quelldatenbank mit dem
Schema der alten Verwaltung getestet (`import-soziolog.integration.spec.ts`), nicht
gegen echte Altdaten und nicht im Coolify-Container. Spielen Sie ihn vor dem echten
Lauf mit dem **Trockenlauf** durch und lesen Sie den Bericht.

## 1. Was übernommen wird

| Alt | Neu | Hinweis |
|---|---|---|
| `Organisation` | `Company` **und** `Subscription` für die App `soziolog` | Status, Preisstufe, Betrag, Zahlungsweise und Instanzstart wandern in das Abo |
| `Anfrage` | `Inquiry` | Art `pilot` wird `trial`, die Folge bleibt 1:1 |
| `Notiz` | `Note` | Reihenfolge nach der alten `folge` beim ersten vollständigen Lauf; später nachgelieferte Notizen werden hinten einsortiert |
| `Einwilligung` | `Consent` | Status 1:1, alle Zeitpunkte und Nachweise |

Die alte UUID wird zur ID im Ziel. Zeitstempel (`erstelltAm`, `aktualisiertAm`,
`eingegangenAm`) und Datumsangaben bleiben erhalten. Verschlüsselte Felder
(Namen, Adressen, Notiztexte, E-Mail-Adressen der Einwilligungen) werden beim
Schreiben wie im Betrieb verschlüsselt.

### Statusabbildung

Die Organisation wird auf die Abo-Phase abgebildet: `anfrage` → `inquiry`,
`demo` → `demo`, `pilot_beschlossen` → `trial`, `pilot_laufend` → `trial`,
`zahlend` → `paying`, `ueberpruefung_offen` → `trial`, `ruhend` → `paused`,
`beendet` → `ended`. Die drei Zuordnungen nach `trial` verlieren Information; der
Bericht nennt jede betroffene Organisation mit **alter ID** und altem Status.

### Nicht übernommen

Diese Tabellen übernimmt das Kommando nicht (der Bericht nennt die Zeilenzahl der Quelle, soweit die
Tabelle existiert): `Benutzer`, `AuditLog`, `AbgleichLauf`, `MailVersand`,
`Geraet`, `Passkey`, `Wiederherstellungscode`, `EmailAnmeldecode`,
`NotfallRegistrierung`, `Funktionsschalter`, `Instanz`, `InstanzVorschau`,
`AufnahmeZugang`, `Rechnung`. Spalten der vier Quelltabellen, die das Kommando
nicht kennt, erscheinen im Bericht mit der Zahl der Zeilen mit Wert. Der Bericht
enthält nie Namen, Adressen oder Texte, nur alte IDs und Zahlen.

### Folgen für die Abos

`Subscription.trialEndsAt` und `Subscription.endedAt` werden **nicht gesetzt**: Die alte
Verwaltung kannte sie nicht, und das Kommando erfindet keine Werte und löst nichts
automatisch aus. Das hat Folgen, die der Bericht je Abo (alte Organisations-ID und
Phase) nennt. Der Bericht leitet die Liste aus dem Zustand im Ziel ab und zeigt sie deshalb
in **jedem** Lauf, auch im Trockenlauf nach dem echten Lauf, solange das Datum fehlt; die Ausgabe des
echten Laufs muss nicht aufbewahrt werden:

- **Phase `paying` oder `trial` ohne `trialEndsAt`** („Testende/Abrechnungsbeginn
  fehlt"): Es entsteht keine Rechnungsaufgabe, es gibt keinen Übergang
  Test → zahlend und keine Erinnerung, auch keine Preisaufgabe, bis das Datum in der
  Verwaltung gesetzt ist. Die Oberfläche hat dafür **kein Eingabefeld**: der Dialog
  „Testphase verlängern" (`TrialExtendDialog`) erscheint nur bei Abos mit bestehendem
  Testende, und der Dienst lehnt eine Verlängerung ohne Testende ab. Der Weg ist die
  Schnittstelle `PATCH /subscriptions/:id` mit `startedAt` (das Testende folgt dann
  `startedAt` plus Testtage der App) oder mit `trialEndsAt`. Welches Datum fachlich
  stimmt, entscheiden Sie.
- **Phase `ended` ohne `endedAt`** („Ende nicht gesetzt"): Der Aufbewahrungs- und
  Löschlauf (purge) greift nicht. Solche Organisationen werden nie anonymisiert, und
  eine Instanz gilt als noch aktiv. Es gibt kein Feld, das `endedAt` direkt setzt; es
  entsteht nur beim Wechsel auf `ended` (Datum: heute). Ob Sie dafür das Abo von Hand
  aus `ended` heraus und wieder hinein wechseln (jeder Wechsel schreibt Notiz und
  Audit-Eintrag, die Frist läuft ab dem neuen Datum), oder die Organisation
  stattdessen von Hand löschen, ist eine fachliche Entscheidung, nicht Teil des Imports.
- **Monatlich ohne Lastschrift:** Die Verwaltung erlaubt monatliche Zahlung nur per
  Lastschrift. Eine Quellzeile mit `monatlich` und `ueberweisung` wird unverändert
  übernommen und im Bericht als Konflikt mit alter ID genannt; beim nächsten Speichern
  dieser Organisation lehnt die Verwaltung die Kombination ab, bis Sie sie anpassen.
- **Anfragen:** Organisationen in der Phase `inquiry` ohne Statuswechsel-Datum erzeugen
  nach dem Import Aufgaben „Anfrage von X ist unbeantwortet" und Löschvorschläge. Es sind nur
  Aufgaben, keine automatische Aktion; die Aufgabenliste kann aber voll werden.

## 2. Voraussetzungen

- Die App `soziolog` ist in dieser Verwaltung angelegt (Manifest geladen). Fehlt sie,
  bricht das Kommando auch im Trockenlauf mit einer Meldung ab.
- Der Tresor ist eingerichtet. Der echte Lauf braucht die **Tresor-Passphrase**;
  der Trockenlauf nicht.
- Eine Sicherung der alten Datenbank als Postgres-Dump (Format custom oder plain).
- Eine frische Sicherung dieser Verwaltung (siehe [backup-and-recovery.md](backup-and-recovery.md)).
  Der Import läuft in einer Transaktion und rollt bei einem Fehler alles zurück,
  ein fachlich unerwünschtes Ergebnis lässt sich aber nur über die Sicherung zurückholen.

## 3. Dump in eine Hilfsdatenbank einspielen

Die Hilfsdatenbank liegt auf dem Datenbank-Container der Verwaltung
(Rolle `control`), neben der eigentlichen Datenbank `control`. Setzen Sie den Namen
einmal als Variable (Standard `control-db`; in Coolify mit Suffix, den Namen zeigt
`docker ps --filter name=control-db`). Auf dem Server:

```bash
DB=control-db
```

```bash
docker exec $DB psql -U control -d postgres -c 'CREATE DATABASE soziolog_import'
```

Erzeugen Sie den Dump am besten mit `pg_dump --no-owner --no-privileges` (gilt für
beide Formate). Wählen Sie dann **eine** der beiden Varianten, je nach Format der Datei
(`pg_dump -Fc` = Custom, Klartext-SQL = Plain). Beide kopieren die Datei selbst in den
Container (bei Plain die bereinigte Kopie `soziolog-clean.sql`, nicht das Original);
führen Sie nur die Befehle Ihrer Variante aus.

**Custom-Format** (`soziolog.dump`):

```bash
docker cp soziolog.dump $DB:/tmp/soziolog.dump
docker exec $DB pg_restore -U control -d soziolog_import --no-owner --no-privileges --exit-on-error /tmp/soziolog.dump
```

`--no-owner --no-privileges` verwirft Besitzer, `GRANT` und Default-Rechte; fehlende Rollen
stören das Einspielen daher nicht. `--exit-on-error` bricht beim ersten echten Fehler ab
(Exit-Code ungleich 0), statt weiterzumachen.

**Plain-Format** (`soziolog.sql`): Bereiten Sie die Datei **vor** dem Einspielen vor.

`pg_restore --no-owner --no-privileges` verwirft Besitzer und Rechte. Eine Plain-Datei
kennt diese Optionen nicht: Wurde sie ohne `--no-owner --no-privileges` erzeugt, melden
`ALTER … OWNER TO …`, `GRANT`, `REVOKE` und `ALTER DEFAULT PRIVILEGES` eine fehlende Rolle, und das Einspielen bricht
dort ab (`ON_ERROR_STOP`). Schreiben Sie die Datei ohne diese Zeilen in eine neue Datei
(das Original bleibt erhalten; ohne `-i`, damit es auf macOS und Linux gleich läuft):

```bash
sed -E -e '/^ALTER .* OWNER TO /d' -e '/^(GRANT|REVOKE) /d' -e '/^ALTER DEFAULT PRIVILEGES /d' soziolog.sql > soziolog-clean.sql
```

Das `sed` löscht nur Zeilen, die damit **beginnen**; Zeilen mit diesen Wörtern mitten
im Text (etwa in Daten) bleiben unberührt.

Enthält die Datei `CREATE DATABASE` oder `\connect` (Dump mit `pg_dump -C` oder
`pg_dumpall`), würde `psql` eine zweite Datenbank anlegen und dort einspielen.
Prüfen Sie das vorher: `grep -n '^\\connect\|^CREATE DATABASE' soziolog-clean.sql` darf
nichts ausgeben. Entfernen Sie sonst diese Zeilen aus `soziolog-clean.sql`.

Dann einspielen:

```bash
docker cp soziolog-clean.sql $DB:/tmp/soziolog-clean.sql
docker exec $DB psql -U control -d soziolog_import -v ON_ERROR_STOP=1 -f /tmp/soziolog-clean.sql
```

**Für beide Formate:** Prüfen Sie kurz, dass die Tabellen da sind:

```bash
docker exec $DB psql -U control -d soziolog_import -c 'SELECT count(*) FROM "Organisation"'
```

## 4. Trockenlauf

`SOURCE_DATABASE_URL` zeigt auf die Hilfsdatenbank. Die URL wird im Container aus
der eigenen `DATABASE_URL` gebildet, damit kein Passwort auf der Kommandozeile
steht (`<container>` = Container der Verwaltung, `control-api`, bei Coolify mit Suffix):

```bash
docker exec <container> sh -c '
  export SOURCE_DATABASE_URL="$(echo "$DATABASE_URL" | sed -e "s#/control?#/soziolog_import?#" -e "s#/control\$#/soziolog_import#")"
  node dist/cli/import-soziolog.js'
```

Ohne `--apply` wird **nichts geschrieben**. Die Ausgabe zeigt je Tabelle (`Company`,
`Subscription`, `Inquiry`, `Note`, `Consent`) die Zahl in der Quelle, wie viele neu
angelegt würden und wie viele schon vorhanden sind, dazu den Bericht aus
Abschnitt 1. Prüfen Sie vor allem:

- Stimmen die Quellzahlen mit der alten Verwaltung überein?
- Sind die verlustbehaftet abgebildeten Status in Ordnung (Liste mit alten IDs)?
- Stehen unerwartete Spalten oder Tabellen mit Zeilen im Bericht?
- Welche Abos haben kein Testende/Abrechnungsbeginn bzw. kein Ende (Abschnitt 1), und
  welche Organisationen stehen als Konflikt „monatlich ohne Lastschrift" im Bericht?

**Grenzen des Trockenlaufs:** E-Mail-Konflikte bei Einwilligungen (dieselbe Adresse
steht im Ziel schon unter anderer ID) erkennt er **nicht**, weil der Blind-Index den
entsperrten Tresor braucht. Er meldet dann „neu" und der echte Lauf bricht ab und
rollt zurück. Die Zeile steht auch im Bericht.

Fehler **in der Quelle** bricht dagegen schon der Trockenlauf ab (mit alter ID, ohne
Adresse): zwei Einwilligungen, deren E-Mail-Adressen nach Normalisierung (Leerraum,
Groß-/Kleinschreibung) gleich sind, und Anfragen, Notizen oder Einwilligungen mit einer
`organisationId`, die in der Quelle keine Organisation hat. Das Überspringen wäre bei
Einwilligungen (Nachweisen) falsch; bereinigen Sie die Quelle und starten Sie neu.
Doppelte Token sind in der alten Verwaltung nicht möglich (`@unique`).

**Audit:** Ein echter Lauf, der Zeilen anlegt, schreibt genau einen Audit-Eintrag
(`data.imported`, Akteur `cli:<Benutzer>`) mit den Zählern je Tabelle, in derselben
Transaktion, ohne Personendaten. Ein Lauf ohne neue Zeilen schreibt keinen.

**Typische Fehler:** Die Quell-URL entsteht aus `DATABASE_URL`; der `sed`-Ausdruck
ersetzt `/control` vor `?` und am Zeilenende. Heißt die Datenbank anders, bleibt die
URL gleich und das Kommando bricht mit „SOURCE_DATABASE_URL ist gleich DATABASE_URL"
ab. Eine fehlende Hilfsdatenbank meldet nur `PrismaClientInitializationError`
(„Import fehlgeschlagen"): prüfen Sie dann, dass `soziolog_import` existiert (Abschnitt 3).

## 5. Echter Lauf

Mit `--apply` und der Tresor-Passphrase **über stdin** (`-i` ist nötig, aber nie allein: entweder
Pipe wie unten oder `-it`, sonst erscheint die Passphrase beim Tippen im Klartext). Die Passphrase
steht weder in der Befehlszeile noch in der Umgebung und wird nie ausgegeben.
Das Einlesen der Passphrase unterscheidet sich je Shell; der Rest ist gleich.

macOS und zsh (Standard):

```zsh
read -rs 'PASSPHRASE?Tresor-Passphrase: '; echo
```

Nur Bash (Linux-Server):

```bash
read -rs -p 'Tresor-Passphrase: ' PASSPHRASE; echo
```

Dann, in beiden Shells:

```sh
printf '%s\n' "$PASSPHRASE" | docker exec -i <container> sh -c '
  export SOURCE_DATABASE_URL="$(echo "$DATABASE_URL" | sed -e "s#/control?#/soziolog_import?#" -e "s#/control\$#/soziolog_import#")"
  node dist/cli/import-soziolog.js --apply'
unset PASSPHRASE
```

In einem Terminal mit `docker exec -it` fragt das Kommando die Passphrase
stattdessen verdeckt ab. Es entsperrt den Tresor im eigenen Prozess (Audit-Log:
Akteur `cli:<OS-Benutzer>`) und schreibt dann alles in **einer Transaktion**. Ein
Fehler in einer Zeile, etwa dieselbe E-Mail-Adresse einer Einwilligung, die es im
Ziel schon unter anderer ID gibt, rollt alles zurück; die Meldung nennt Tabelle,
alte ID und Fehlercode, nie die Daten.

Der Lauf ist **wiederholbar**: Was die alte ID schon im Ziel hat, wird übersprungen,
ein zweiter Lauf meldet „neu 0". Bestehende Firmen mit anderer ID erkennt das
Kommando nicht (die Namen sind verschlüsselt); importieren Sie deshalb nicht in eine
Verwaltung, in der dieselben Kunden schon von Hand angelegt wurden.

## 6. Aufräumen

Hilfsdatenbank und Dump löschen, auch auf dem Server selbst:

```bash
DB=control-db   # derselbe Name wie in Abschnitt 3
docker exec $DB psql -U control -d postgres -c 'DROP DATABASE soziolog_import'
docker exec $DB rm -f /tmp/soziolog.dump /tmp/soziolog-clean.sql
rm -f soziolog.dump soziolog.sql soziolog-clean.sql
docker exec $DB psql -U control -d postgres -c '\l'
```

Die letzte Zeile listet die Datenbanken: es darf keine zusätzliche (etwa mit dem
Namen der alten Datenbank) übrig sein; löschen Sie sie sonst mit `DROP DATABASE <name aus \l>`.

Die Dump-Dateien enthalten die Klartextdaten der alten Verwaltung; behalten Sie
nur, was Sie aus rechtlichen Gründen aufbewahren müssen, und dann verschlüsselt.
