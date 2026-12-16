# Eigene App anbinden (Instanz-Vertrag 2)

Wie eine App ihre Organisationsdaten (Name, Anschrift, Ansprechperson, Zahlungsart, SEPA-Mandat) mit SaaS-Instant austauscht,
statt sie selbst zu erfragen. Baut auf dem [Instanz-Vertrag](instance-contract.md) auf (Update von 2.x: [operations/upgrade-3.0.md](operations/upgrade-3.0.md), Migration: [operations/migration-organisation-hub.md](operations/migration-organisation-hub.md)); die Manifest-Felder stehen in
[manifest.md](manifest.md).

*English summary: an app opts in with `provisioning.contract: 2`. It serves `GET`/`PUT /api/organisation` (Bearer token) with
the JSON document of [`contract/organisation.v1.json`](contract/organisation.v1.json), and after every local change it sends
a data-free, HMAC-signed `POST` to `ORGANISATION_NOTIFY_URL`. SaaS-Instant then fetches the document, merges per field
(later change wins) and pushes the result to the organisation's other apps. The IBAN travels only app → SaaS-Instant; outbound
only its masked form. An admin runs "Vertrag prüfen" against a probe instance before any reconciliation starts.*

## 1. Was die Verwaltung tut und was nicht

- SaaS-Instant ist die Drehscheibe. Was die Kundin in **einer** App eingibt, gilt für alle Apps der Organisation.
- Abgeglichen wird je Feld gegen den Stand, den die Verwaltung dieser Instanz zuletzt geschickt hat. Ändern zwei Stellen
  dasselbe Feld, gewinnt die **spätere** Änderung (`meta.changedAt`); der überschriebene Wert steht im Verlauf der Organisation
  („Abgleich …"), nicht im Audit-Log.
- **Startstand:** Beim ersten Abgleich einer Instanz (Verwaltung kennt noch keinen Stand von ihr) schreibt die Verwaltung ihre Werte in
  die Instanz und füllt leere Felder. Weicht ein Wert ab und hat keine Seite einen Zeitpunkt, gewinnt die Verwaltung; spätere
  Änderungen gewinnen nach Zeitpunkt. Der Änderungszeitpunkt der Organisation läuft nie rückwärts.
- Die Verwaltung holt **zuerst** (`GET`), führt zusammen und schreibt (`PUT`) nur, wenn sich der Stand der Instanz vom
  Ergebnis unterscheidet. Eine Änderung, die gerade in der Instanz geschieht, wird deshalb nicht blind überschrieben, und die
  Quelle bekommt ihre eigene Änderung nicht zurück.
- Nur Apps, die `contract: 2` erklären **und** die Prüfung bestanden haben, werden angefasst. Alle anderen bleiben unberührt.
- Verteilt wird an laufende und pausierte Instanzen. Scheitert eine Zustellung, wiederholt die Verwaltung nach 1 Minute,
  10 Minuten, 1 Stunde, danach stündlich. Nachts gleicht sie zusätzlich jede Instanz ab (Netz für verlorene Meldungen).
  Nach mehr als 24 Stunden ohne Abgleich erscheint ein Hinweis unter „Heute".
- Eine neue Instanz bekommt den Datensatz, **bevor** die Einrichtungsmail hinausgeht.

## 2. Manifest

```yaml
provisioning:
  contract: 2                    # Vorgabe 1 (nur Vertrag 1)
  organisationPath: /api/organisation   # Vorgabe; Pfad mit "/" am Anfang
```

Mit `contract: 2` setzt die Verwaltung je Instanz drei zusätzliche Umgebungsvariablen (nur beim Anlegen, verschlüsselt abgelegt;
in `instanceEnv` verboten):

| Variable | Inhalt |
|---|---|
| `ORGANISATION_TOKEN` | Bearer-Token, mit dem die Verwaltung `GET`/`PUT` aufruft. Getrennt vom nur lesenden `METRICS_TOKEN`. |
| `ORGANISATION_SIGNING_KEY` | Geheimer Schlüssel für die Signatur der Änderungsmeldung (Abschnitt 4). |
| `ORGANISATION_NOTIFY_URL` | Adresse, an die die Instanz ihre Änderungsmeldung schickt (enthält die Instanz-Kennung). |

Bereits laufende Instanzen ohne diese Variablen bleiben ohne Abgleich, bis sie neu angelegt werden.

## 3. Endpunkte der App

Beide Aufrufe tragen `Authorization: Bearer <ORGANISATION_TOKEN>` und werden in konstanter Zeit verglichen. Ein falsches Token
beantwortet die App mit `401`. Antworten: JSON, höchstens 64 KiB.

### `GET <organisationPath>`
Liefert den Datensatz der Instanz nach [`contract/organisation.v1.json`](contract/organisation.v1.json) (`200`). Hat die
Instanz noch keine Organisation, antwortet sie `404`; das ist ein leerer Stand, kein Fehler.

- **Antwortkopf `ETag: "r<Revision>"`** (z. B. `ETag: "r17"`) bei jedem `200`; die Revision zählt bei jeder lokalen Änderung hoch
  (auch durch die Kundin in der App). Bei `404` gibt es keinen ETag.
- Pflichtfeld ist allein `contact.email`. Alles andere ist optional; leer ist `null`, nie `""`.
- `payment.iban` darf in der **Antwort auf GET** stehen (App → SaaS-Instant). Nur so kommt die volle IBAN zur Verwaltung.
- `meta.changedAt` (ISO 8601, UTC) und `meta.changedBy` (`name`, `role`) sagen, wann und wer zuletzt geändert hat. Ohne
  `changedAt` gilt der Stand der Verwaltung als der spätere.
- Zum Mandat gehören Referenz, Wortlaut, Zeitpunkt, Herkunfts-IP und Datum; sie gelten nur zusammen mit der IBAN. Eine neue
  IBAN heißt ein neues Mandat.

### `PUT <organisationPath>`
Nimmt den zusammengeführten Datensatz entgegen und ersetzt den Stand der Instanz (`200`/`204`; die Antwort darf den Datensatz
enthalten).

- **Bedingtes Schreiben (Pflicht).** Die Verwaltung schickt `If-Match` mit dem ETag ihres letzten `GET` (z. B. `If-Match: "r17"`).
  Hat sich die Revision seitdem geändert, antwortet die App `412` und schreibt **nichts**; die Verwaltung liest dann sofort
  neu, führt zusammen und schreibt einmal erneut. Fehlt `If-Match`, antwortet die App `428`. Bei einer Instanz ohne
  Datensatz (`GET` gab `404`) schickt die Verwaltung `If-Match: *`; die App nimmt das **nur** an, wenn noch kein Datensatz
  existiert, sonst `412`. Die Verwaltung schreibt mit `*` auch dann, wenn eine Instanz nach einem Abgleich plötzlich `404` liefert (leere oder zurückgesetzte Instanz); die App füllt dabei nur leere Felder und überschreibt nichts.
  Leert ein Dokument zudem mehr als drei Felder gegenüber dem letzten Stand auf einmal, übernimmt die Verwaltung das nicht still, sondern behält ihren Stand und vermerkt einen Konflikt. Ohne diese Prüfung überschriebe das `PUT` eine Änderung der Kundin zwischen `GET` und `PUT`.
  Liefert das `GET` bei `200` keinen ETag, schreibt die Verwaltung nicht (Fehler `missing_etag`, Wiederholung, Hinweis unter „Heute“).
  Die Revision muss atomar mit dem Schreiben geprüft werden (z. B. `UPDATE … WHERE revision = ?`).
- **Nie eine volle IBAN.** Der Körper trägt nur `payment.ibanMasked` (`••••1234`). Die App zeigt nur diese Form an und lehnt ein `PUT` mit `payment.iban` mit `400` ab. Sind Maske und Mandatsreferenz gleich geblieben, behält die App ihre lokale IBAN; bei neuer Maske oder Referenz ersetzt sie das Mandat, und die lokale IBAN entfällt.
- Zusätzlich liefert die Verwaltung `creditor` (Gläubigername, Gläubiger-ID, Mandatswortlaut mit den Platzhaltern
  `{mandateReference}`, `{accountHolder}`, `{organisation}`) und `meta.otherApps` (Slugs der weiteren Apps der Organisation),
  damit die App ihr Mandat im richtigen Wortlaut einholen und einen Hinweis anzeigen kann.
- Eine geänderte Kontaktadresse (`contact.email`) gilt erst nach Bestätigung (Abschnitt 5); bis dahin schickt die Verwaltung die
  bisherige.
- Die App schreibt den Stand lokal und löst dabei **keine** Änderungsmeldung aus (sonst entstünde eine Schleife).

## 4. Änderungsmeldung (App → SaaS-Instant) und Signatur

Nach jeder lokalen Änderung (nicht nach einem `PUT` der Verwaltung):

```
POST <ORGANISATION_NOTIFY_URL>
X-Organisation-Signature: t=<Unix-Sekunden>,n=<Nonce>,v1=<hex>
```

Kein Körper, keine Daten. Die Verwaltung holt danach selbst per `GET`. Antwort: `202`; jeder Fehler (unbekannte Instanz,
falsche Signatur, abgelaufener Zeitstempel, wiederholte Nonce) ergibt dieselbe `401`.

Die Signatur ist `HMAC-SHA256(ORGANISATION_SIGNING_KEY, "<t>.<n>.<Instanz-Kennung>")`, hexadezimal (klein). Die Instanz-Kennung
ist der letzte Pfadteil von `ORGANISATION_NOTIFY_URL`. Regeln:

- `t`: aktuelle Unix-Zeit in **Sekunden**; höchstens 5 Minuten Abweichung zur Uhr der Verwaltung (NTP!).
- `n`: eine Nonce aus 8 bis 64 Zeichen `A-Za-z0-9_-`, je Meldung neu (z. B. eine UUID). Dieselbe Nonce wird nur einmal
  angenommen (Schutz gegen Wiederholung).
- Weil die Kennung in die Signatur eingeht, gilt eine abgefangene Meldung bei keiner anderen Instanz.

Antwortet die Verwaltung nicht mit `202` (z. B. nicht erreichbar), merkt sich die App die Meldung und versucht es später
erneut; verloren geht nichts, denn die nächtliche Abgleichsrunde holt jede Instanz ohnehin.

## 5. Die Kontaktadresse ist der Schlüssel

- Eine E-Mail-Adresse gehört zu genau **einer** Organisation (Groß-/Kleinschreibung egal).
- Registriert sich jemand mit einer bekannten Adresse, hängt die Verwaltung das Abo erst nach dem Klick auf einen
  Bestätigungslink an die bestehende Organisation. Ohne Klick passiert nichts.
- Liefert eine App eine **neue** Kontaktadresse, gilt sie erst, wenn die neue Adresse per Klick bestätigt ist. Die bisherige
  Adresse bekommt einen Hinweis; Links und Rechnungen gehen bis zur Bestätigung dorthin. Die App darf die neue Adresse lokal
  behalten.
- Eine Änderung durch die Verwaltung gilt als bestätigt; die alte Adresse bekommt den Hinweis trotzdem.
- Gehört die Adresse schon einer anderen Organisation, wird sie abgelehnt, ohne dass ein Postfach behelligt wird.

## 6. „Vertrag prüfen"

Unter Einstellungen → Apps → App → **Vertrag** (nur bei `contract: 2`). Der Admin trägt Adresse (https; `http` nur für
`localhost`), `ORGANISATION_TOKEN` und `ORGANISATION_SIGNING_KEY` einer **Probe-Instanz** ein; nichts davon wird gespeichert,
nur das Ergebnis je App. Für die Aktion verlangt die Verwaltung den zweiten Faktor. Geprüft wird:

| Punkt | Bedingung |
|---|---|
| Lesen | `GET` antwortet `200` oder `404`; ein falsches Token wird abgelehnt. |
| Schreiben | Erst nach bestandenem bedingtem Schreiben: ein `PUT` mit dem gelesenen Stand (`meta`, `creditor`, `otherApps`, Mandat mit derselben Maske und Referenz, ohne volle IBAN; eine konforme App behält ihre IBAN) und `If-Match` wird mit `2xx` angenommen. Bei `404` auf das `GET`: Probedatensatz mit `If-Match: *`. |
| Schema | Das gelesene Dokument entspricht [`organisation.v1.json`](contract/organisation.v1.json). |
| Bedingtes Schreiben | Das `GET` liefert `ETag: "r<Revision>"`; ein `PUT` ohne `If-Match` ergibt `428`, eines mit veraltetem `If-Match` (`"r<Revision+1000>"`) `412`. Beide Proben schicken den gelesenen Stand unverändert zurück und schreiben bei einer konformen App nichts. Fällt eine durch, bricht die Prüfung ab, ohne zu schreiben. |
| Signatur | Die Antwort auf das `PUT` trägt `X-Organisation-Signature`, berechnet wie in Abschnitt 4 mit der Kennung `contract-check` statt der Instanz-Kennung und mit der Nonce aus der Anfragekopfzeile `X-Contract-Check`. |

Die Signaturprobe läuft über die Antwort, weil die Verwaltung eine Meldung der Probe-Instanz nicht von sich aus auslösen kann.
Erst nach bestandener Prüfung beginnt der Abgleich für die App; scheitert sie, steht je Punkt, was fehlt.

## 7. Beispiele

```bash
# Lesen (-i zeigt den Antwortkopf: ETag: "r17")
curl -sSi -H "Authorization: Bearer $ORGANISATION_TOKEN" https://muster.example.com/api/organisation

# Schreiben, nur auf den gelesenen Stand (412 bei Änderung dazwischen, 428 ohne If-Match; bei 404 vorher: If-Match: *)
curl -sS -X PUT -H "Authorization: Bearer $ORGANISATION_TOKEN" -H 'If-Match: "r17"' -H 'Content-Type: application/json' \
  -d @organisation.json https://muster.example.com/api/organisation

# Änderungsmeldung (Bash; KEY = ORGANISATION_SIGNING_KEY, ID = Instanz-Kennung aus ORGANISATION_NOTIFY_URL)
T=$(date +%s); N=$(uuidgen)
SIG=$(printf '%s.%s.%s' "$T" "$N" "$ID" | openssl dgst -sha256 -hmac "$KEY" -hex | sed 's/^.* //')
curl -sS -X POST -H "X-Organisation-Signature: t=$T,n=$N,v1=$SIG" "$ORGANISATION_NOTIFY_URL"
```

Kurzes Express-Beispiel (Speicher und Eingabeprüfung sind Platzhalter):

```js
import crypto from 'node:crypto';
import express from 'express';

const { ORGANISATION_TOKEN, ORGANISATION_SIGNING_KEY, ORGANISATION_NOTIFY_URL } = process.env;
const app = express();
app.use(express.json({ limit: '1mb' }));
let stored = null; // der Datensatz der Instanz (hier im Speicher; echte Apps nutzen ihre Datenbank)
let revision = 0; // zählt bei JEDER lokalen Änderung hoch (auch durch die Kundin); in der Datenbank atomar prüfen

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const signed = (subject, nonce) => {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', ORGANISATION_SIGNING_KEY).update(`${t}.${nonce}.${subject}`).digest('hex');
  return `t=${t},n=${nonce},v1=${v1}`;
};

app.use('/api/organisation', (req, res, next) =>
  same(req.get('authorization') ?? '', `Bearer ${ORGANISATION_TOKEN}`) ? next() : res.sendStatus(401));

app.get('/api/organisation', (_req, res) => {
  if (!stored) return res.sendStatus(404); // ohne Datensatz kein ETag
  res.set('ETag', `"r${revision}"`).json(stored);
});

// Nur diese Felder übernimmt ein PUT (Schema: organisation.v1.json); alles andere bleibt, wie die App es hat.
const ALLOWED = ['organisation', 'address', 'billing', 'contact', 'deputy', 'creditor', 'meta'];

app.put('/api/organisation', (req, res) => {
  const match = req.get('if-match');
  if (!match) return res.sendStatus(428); // Pflicht
  if (match === '*' ? stored !== null : match !== `"r${revision}"`) return res.sendStatus(412); // nichts schreiben
  const incoming = req.body ?? {};
  if (incoming.payment && 'iban' in incoming.payment) return res.sendStatus(400); // nie eine volle IBAN von der Verwaltung
  const next = { ...(stored ?? { schemaVersion: 1 }) };
  for (const key of ALLOWED) if (key in incoming) next[key] = incoming[key];
  // Zahlung: Gleiche Maske und gleiche Mandatsreferenz, dann bleibt die lokale volle IBAN. Sonst ist es ein neues Mandat:
  // das Mandat wird ersetzt und die lokale IBAN entfällt.
  const was = stored?.payment;
  const now = incoming.payment ?? {};
  const unchanged = was?.iban && was.ibanMasked === now.ibanMasked && was.mandate?.reference === now.mandate?.reference;
  next.payment = unchanged ? { ...now, iban: was.iban } : { ...now };
  revision += 1;
  stored = next; // prüfen Sie `incoming` gegen organisation.v1.json
  const check = req.get('x-contract-check'); // nur bei "Vertrag prüfen"
  if (check) res.set('X-Organisation-Signature', signed('contract-check', check));
  res.json(stored);
});

// Eine lokale Änderung der Kundin (hier: Telefonnummer): Revision hoch und melden. Ein PUT der Verwaltung meldet NICHT.
app.post('/settings/phone', async (req, res) => {
  stored = { ...stored, contact: { ...stored.contact, phone: String(req.body.phone ?? '') || null },
    meta: { ...stored.meta, changedAt: new Date().toISOString(), changedBy: { name: 'Kundin', role: 'owner' } } };
  revision += 1;
  await notifyHub();
  res.sendStatus(204);
});

// Nach jeder lokalen Änderung, NICHT nach einem PUT der Verwaltung:
export async function notifyHub() {
  const id = ORGANISATION_NOTIFY_URL.split('/').pop();
  await fetch(ORGANISATION_NOTIFY_URL, {
    method: 'POST',
    headers: { 'X-Organisation-Signature': signed(id, crypto.randomUUID()) },
  });
}
```

## 8. Sicherheit auf einen Blick

- Zwei getrennte Geheimnisse: Token (Zugriff der Verwaltung auf die App) und Signaturschlüssel (Echtheit der Meldung der App).
- Die Meldung trägt keine Daten; wer sie fälscht oder wiederholt, bekommt `401` und löst nichts aus.
- Die volle IBAN geht nur von der App zur Verwaltung, nie zurück und nie in ein Protokoll; im Audit-Log stehen nur Feldnamen.
- Alle Aufrufe laufen über https mit kurzer Zeitgrenze, ohne Weiterleitung (das Token geht nur an die Instanz selbst).

## 9. Bekannte Grenzen

- Die Vertragsprüfung ruft nur öffentlich auflösbare https-Adressen auf (keine privaten, Loopback-, Link-Local-, CGNAT-, ULA- oder Metadaten-Adressen, geprüft auf die aufgelöste Adresse und beim Verbinden); `http://localhost` geht nur außerhalb des Betriebs. Die Ziele des laufenden Abgleichs sind die Domänen der eigenen Instanzen und werden nicht zusätzlich so geprüft.
- Bei gesperrtem Tresor wird eine Meldung nur auf Format und bekannte Instanz geprüft und vorgemerkt; die Signatur prüft erst der Lauf nach dem Entsperren. Eine gefälschte Meldung kann so höchstens einen Abgleich anstoßen.
- Die Kontaktadresse gehört genau einer Organisation (eindeutiger Index). Eine gleichzeitige Anlage derselben Adresse scheitert beim zweiten Schreiben mit einem Fehler statt mit der freundlichen Meldung.
- Eine App, die sich nicht an den Vertrag hält und den PUT-Körper ungeprüft übernimmt, kann bei der Vertragsprüfung ihre volle IBAN verlieren. Deshalb die Prüfung gegen eine Probe-Instanz laufen lassen, nicht gegen eine produktive.
- Bestehende Instanzen bekommen die Verbindung erst beim nächsten Update und nur, wenn die Vertragsprüfung der App bestanden ist; neue Instanzen bekommen sie nur bei bestandener Prüfung. Die Prüfung bleibt Handarbeit; bis dahin steht die App als „Vertrag nicht geprüft“ in der Liste und unter „Heute“.
- Eine Änderung der Kontaktadresse aus einer Instanz gilt in der Verwaltung erst nach Bestätigung durch die neue Adresse (Link höchstens einmal pro Stunde erneut); bis dahin und nach Ablauf gilt die bisherige Adresse in allen Instanzen.
- Scheitert die erste Übergabe an eine neue Instanz, geht die Einrichtungsmail trotzdem hinaus. Die Übergabe wird im Hintergrund wiederholt. Ist sie bis zur Einrichtung nicht angekommen, fragt die App die Daten selbst ab.
- Eine Registrierung mit bereits bekannter Adresse verlangt bei allen Apps eine Bestätigung per Link, auch bei Apps ohne Vertrag 2.
- Die Wiederholungen laufen über eine eigene Warteschlange (`OrganisationSync`), nicht über den Postausgang für Mails.
- Eine Meldung bei gesperrtem Tresor wird ohne Signatur vorgemerkt. Sie kann nur einen Abgleich anstoßen, und dieser holt mit dem eigenen Token.
