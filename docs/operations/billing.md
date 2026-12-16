# Rechnungen und Zahlung

Wie saas-instant Rechnungen erzeugt, was beim Festschreiben geschieht und was das
System bei der Zahlung **nicht** tut. Preise und Ausstellerdaten kommen aus dem
Manifest (Preise je App im App-Manifest, Aussteller in `admin.yaml`, siehe `manifest.example/`) oder aus
Umgebungsvariablen.

> Die Texte auf den Belegen sind in v1 deutsch und auf deutsches Recht
> ausgerichtet (Umsatzsteuer, SEPA). Welche Pflichtangaben für den eigenen
> Rechtsraum und die eigene Rechtsform gelten, klärt der Betreiber mit seiner
> Steuerberatung.

Update von 2.x (Migration, Kürzel, Aussteller): [upgrade-3.0.md](upgrade-3.0.md). Die Zustimmung zu AGB und AVV bei zahlender Buchung steht in [../architecture.md](../architecture.md#abos-und-organisationsstatus).

## 1. Lebenslauf einer Rechnung

| Zustand | Bedeutung | Änderbar? |
|---|---|---|
| Entwurf | wird vorbereitet, hat noch keine Nummer | ja, auch löschbar |
| festgeschrieben | Nummer vergeben, Schnappschuss gespeichert | **nein** |
| versendet | per Mail an die Rechnungsadresse gegangen | nein (nur Zahlungsstand) |
| teilweise bezahlt, bezahlt | Zahlungsstand von Hand vermerkt | nur der Zahlungsstand |
| storniert | eine Stornorechnung hebt sie auf | nein |

**Eine Rechnung, ein Abo.** Jede Rechnung gehört zu genau einem Abo und damit zu genau einer App
(`Invoice.subscriptionId`, Pflicht). Wer einen Entwurf von Hand anlegt, wählt das Abo, nicht die Organisation
(`POST /api/invoices` mit `subscriptionId` im Body); alle Posten gehören dann zur App dieses Abos. Liste und Detail der
Rechnung zeigen App und Abo. Rechnungen gibt es nur für Abos in den Phasen zahlend, pausiert und beendet (bei „beendet“
ist die Schlussrechnung nach dem Ende zulässig); für Testphase, befreit, Anfrage und Demo lehnt die Verwaltung beim Anlegen
und beim Festschreiben mit 422 `subscription_not_billable` ab. Datum und Kreisjahr einer Stornorechnung richten sich nach
deutscher Zeit.

**Rechnungslauf.** Hat eine Organisation mehrere zahlende Abos (mehrere Apps),
erzeugt `POST /api/companies/:id/invoices/billing-run` je zahlendem Abo EINEN Entwurf (Antwort
`{ drafts, omitted }`): Preis aus der Preisliste der jeweiligen App (oder der abweichende
Betrag des Abos), Einheit nach dem Rhythmus des Abos. Befreite Abos erzeugen nie einen Entwurf; fehlt einem
zahlenden Abo Preisstufe oder Rhythmus, entsteht kein Entwurf, und die Fehlermeldung nennt die Abos. Hat ein zahlendes Abo eine App ohne Kürzel, bricht der Lauf ganz ab (422 `invoice_prefix_missing`) und legt auch für die
übrigen Abos keinen Entwurf an. Die doppelte
Abrechnung wird je Abo geprüft. Die Nummer vergibt wie immer erst das Festschreiben, aus dem Nummernkreis der App.

**Kürzel der App.** Jede App braucht ein Rechnungskürzel (2 bis 6 Zeichen, A–Z und 0–9, über alle Apps eindeutig),
einzustellen auf der App-Seite im Reiter „Rechnungen“. Es ist nach der ersten vergebenen Nummer gesperrt (409
`invoice_prefix_locked`); doppelt vergeben geht nicht (409 `invoice_prefix_taken`). Ohne Kürzel entsteht keine Rechnung
(422 `invoice_prefix_missing`), und unter „Heute“ steht die Aufgabe „Rechnungskürzel fehlt“ für Apps mit zahlenden, pausierten oder beendeten Abos.

**Aussteller-Design.** Rechnungs-PDF, Rechnungsmail und Zahlungserinnerung kommen im Design des Ausstellers
(Einstellungen → Firmendaten: Name, Anschrift, Logo, Akzentfarbe, Bank, Steuerangaben), nie in der Marke einer App.
Die App steht nur im Betreff, im Text und im Kopf des PDF. Fehlt das Profil oder enthält es nur Platzhalter, wird nichts
festgeschrieben und nichts versendet; unter „Heute“ steht die Aufgabe „Firmendaten für Rechnungen fehlen“. Das Logo
erscheint nur im PDF, nicht in der Mail. Der Name der App wird beim Festschreiben im Beleg-Schnappschuss (`issuerLayout`) festgehalten; PDF und Mail lesen ihn von dort, eine spätere Umbenennung der App ändert den Beleg nicht.

**Überfällig ist kein gespeicherter Zustand.** Er ergibt sich aus Fälligkeit,
Status und bezahltem Betrag und wird abgeleitet angezeigt. Dazu gibt es eine
Aufgabe „Rechnung überfällig“. Ein nächtlicher Lauf, der Rechnungen anfasst, wäre
ein automatischer Schreibvorgang mit Geldfolge (Regel R5).

### Festschreiben (Regel R2)

Nach dem Festschreiben gibt es **keinen Änderungs- und keinen Löschbefehl** für die
Rechnung, weder in der Oberfläche noch in der API noch in einem Dienst. Ein Test
geht über den Quellbaum und zählt die Dateien, die überhaupt auf Rechnungen
schreiben, und die Schreibaufrufe je Datei. Ein neuer Schreibpfad lässt den Test
rot werden.

- Die **fortlaufende Nummer** (Format `<KÜRZEL>-<JJJJ>-<NNNN>`, z. B. `TER-2026-0001`) gilt je App und Jahr und wird
  erst beim Festschreiben vergeben, in derselben Datenbanktransaktion: Eine Zählertabelle (`InvoiceCounter`, eine Zeile je
  App und Jahr) wird mit gesperrter Zeile hochgezählt. Daraus folgt: keine Doppelnummer **und keine Lücke**.
  Eine Postgres-Sequenz wäre falsch, weil sie bei einem Rollback Lücken
  hinterlässt. Das neue Jahr beginnt von selbst wieder bei 1. Die Zählerzeile ist zugleich der Beweis, dass das Kürzel
  benutzt wurde (Sperre des Kürzels).
- Empfänger, Adresse, Aussteller, Sitz und (bei Lastschrift) Mandatsreferenz
  stehen als **Schnappschuss** an der Rechnung. Spätere Änderungen an der
  Organisation ändern den Beleg nicht.
- **Plausibilitätsfenster für das Rechnungsdatum:** Das Datum bestimmt den
  Nummernkreis. Ohne Grenze eröffnete ein Tippfehler im Jahr dauerhaft den Kreis
  eines fremden Geschäftsjahres, und festgeschrieben wäre er unlöschbar. Geprüft
  wird beim Entwurf und unmittelbar vor der Nummernvergabe, einstellbar mit
  `CONTROL_INVOICE_DATE_RETROACTIVE_DAYS` (Vorgabe 90) und
  `CONTROL_INVOICE_DATE_AHEAD_DAYS` (Vorgabe 30).
- **Pflichtangaben des Ausstellers**, darunter der Sitz, sind Pflicht. Ohne sie
  lässt sich keine Rechnung festschreiben.

### Stornieren

Storniert wird durch eine **eigene Stornorechnung** mit eigener Nummer. Die
Originalrechnung bleibt bestehen. Die Stornorechnung übernimmt den Schnappschuss
vom Original, damit sie die Rechnung sichtbar aufhebt, auch wenn sich die Adresse
der Organisation inzwischen geändert hat. Eine zweite Stornierung derselben
Rechnung verhindern eine Zeilensperre und ein eindeutiger Datenbankschlüssel.

### Dokument und Versand

- Das XML (EN 16931, CII) entsteht im Backend aus dem Schnappschuss.
- Das **PDF/A-3b mit eingebettetem `factur-x.xml`** erzeugt ein separater
  **Rechnungsdienst** (Dienst `invoice-renderer` im Compose-Stapel, Quelle
  `tools/invoice-renderer`). Die Verwaltung erreicht ihn über `RECHNUNGSDIENST_URL`. Ohne Dienst gibt die Dokumentroute einen
  sichtbaren Fehler (502). Anlegen, Festschreiben, Stornieren und Zahlungen
  vermerken laufen unverändert weiter, das Dokument lässt sich später nachziehen,
  weil es nur aus dem Schnappschuss entsteht. Ein bewusst leer gesetztes
  `RECHNUNGSDIENST_URL=` schaltet die PDF-Erzeugung ab.
- Besteht ein erzeugtes PDF die Prüfung des Dienstes nicht (422), wird **nichts
  gespeichert**. Ein ungültiger Beleg wäre schlimmer als keiner, er sähe aus wie
  einer.
- Das Dokument entsteht in einem zweiten Schritt, nicht im Festschreiben: Die
  Festschreibung hält die Sperre auf dem Nummernkreis, ein HTTP-Aufruf in dieser
  Transaktion hieße, dass niemand sonst festschreiben kann, solange gerendert wird.
- Der **Versand** geht über den Mailversand der Verwaltung als Transaktionsmail:
  erst Dokument holen oder erzeugen, dann verschicken, **erst danach** „versendet“
  vermerken. Scheitert der SMTP-Versand, gilt die Rechnung nicht als zugestellt.
  Die Zahlungserinnerung hängt das Dokument an, geht aber auch ohne Anhang
  hinaus, wenn es sich gerade nicht erzeugen lässt.
- **Empfänger** von Rechnung und Erinnerung ist `recipientEmail` aus dem Beleg-Schnappschuss. Sie wird beim Festschreiben
  bestimmt: Rechnungs-E-Mail der Organisation, sonst die bestätigte Kontaktadresse; eine neue, noch unbestätigte Adresse
  zählt nie. Gibt es keine Adresse, wird nicht festgeschrieben (422 `invoice_incomplete`). Eine spätere Änderung der Adresse
  ändert den Beleg nicht. Die Erinnerung nennt Rechnungsnummer und App.

## 2. Preise

Die Preisliste lebt in der Datenbank, gehört je einer App und wird unter **Einstellungen → Preise**
gepflegt (die Preisstufe eines Abos und jeder Rechnungsposten gelten gegen die Liste ihrer App) (Stufen, Steuersatz, Zahlungsziel, Stufen lassen sich archivieren). Beim
ersten Start ohne Preisliste übernimmt die Verwaltung sie einmalig in der Reihenfolge
je App aus dem App-Manifest (`billing.tiers`), sonst neutrale Vorgaben;
danach hat das Manifest keinen Einfluss mehr. Dasselbe gilt für die
Ausstellerdaten (**Einstellungen → Firmendaten**, mit Logo und Akzentfarbe für das
PDF). Stufen richten sich nach der Zahl
aktiver Personen. Je Stufe gibt es Monats-, Halbjahres- und Jahrespreis sowie
einen Einrichtungspreis, alle in ganzen Cent netto.

- **Der Halbjahrespreis ist ein eigener Preis, keine halbe Jahresrate.** Ihn
  auszurechnen statt abzulesen ergäbe einen anderen Betrag als den zugesagten.
- Ist die Preistafel gesetzt und fehlerhaft, **startet die Anwendung nicht**. Eine
  still auf Vorgaben zurückfallende Preistafel schriebe einen anderen Betrag auf
  die Rechnung als vereinbart, und das fiele erst auf, wenn die Kundschaft
  anruft. Genau eine Stufe muss nach oben offen sein, und sie muss die letzte sein.
- Der **Preisvorschlag** im Rechnungsentwurf wird nie ungefragt übernommen (R5).
  Werden Preise an anderer Stelle veröffentlicht (Webseite, Angebot), gehören
  beide Quellen gegeneinander geprüft. Zahlen, die an zwei Orten stehen, laufen
  sonst unbemerkt auseinander.

## 3. Zahlungsart und Zahlungsrhythmus

Der Rhythmus steht am Abo, die Zahlungsart an der Organisation. Rhythmus (monatlich, halbjährlich, jährlich) und Zahlungsart (Lastschrift oder
Überweisung) sind getrennte Felder. Die Regel „**monatlich nur per Lastschrift**“
gilt serverseitig und wird gegen den Zustand *nach* der Änderung geprüft, nicht
gegen den Request allein. Im Formular wird bei „monatlich“ die Lastschrift
mitgesetzt und die Überweisung gar nicht angeboten.

## 4. SEPA-Lastschrift: Das Mandat wird erfasst, der Einzug geschieht im Onlinebanking

Das ist die zentrale Aussage dieses Abschnitts, denn sie begrenzt, was das System
verspricht:

> **saas-instant erfasst das SEPA-Mandat. Den Einzug löst der Betreiber selbst im
> Onlinebanking seiner Bank aus.** Es gibt kein SEPA-XML (`pain.008`), keinen
> Zahlungsdienstleister, keinen Kontozugriff und keinen automatischen
> Zahlungsabgleich. Zahlungen werden von Hand vermerkt.

### Was das System beiträgt

1. **Mandat erfassen.** Die Kontodaten (IBAN, BIC, Kontoinhaber, falls abweichend)
   stehen an der Organisation und sind nur hinter dem zweiten Faktor zu sehen,
   jeder Abruf wird im Audit-Log festgehalten. Die Verwaltung trägt das Mandat nach
   dem Auftrag der Organisation ein; ein Formular für die Organisation selbst gibt
   es nicht. Der Mandatswortlaut entsteht auf dem Server
   (`organisation/mandate-text.ts`). Verlangt wird die IBAN nur bei Lastschrift.
2. **Mandatsreferenz.** Die Verwaltung trägt sie an der Organisation von Hand ein
   (eine automatische Vergabe gibt es nicht mehr). Sie wird als Schnappschuss an der Rechnung
   gespeichert, aber nur, **wenn auch eingezogen wird**. Eine Referenz an einer
   Organisation, die inzwischen überweist, darf keinen Einzug ankündigen, der nicht
   stattfindet.
3. **Vorabankündigung auf der Rechnung.** Wird eingezogen, steht auf der Rechnung
   keine Zahlungsaufforderung, sondern: Der Betrag werde am Fälligkeitstag per
   SEPA-Lastschrift eingezogen, **bitte nicht überweisen**, mit Mandatsreferenz
   und Gläubiger-Identifikationsnummer. „Zahlbar ohne Abzug bis zum …“ neben einem
   laufenden Einzug führt zur Doppelzahlung, und die zurückzuholen macht mehr
   Arbeit als der ganze Vorgang.
4. **Gläubiger-Identifikationsnummer** (`billing.creditorId` im Manifest). Fehlt
   sie, **wirft die Dokumenterzeugung einen Fehler**, der die Einstellung nennt.
   Eine Ankündigung ohne sie ist für die Kundschaft wertlos, eine erfundene
   Kennung wäre falsch. Die Nummer ist kein Geheimnis, wer sie kennt, kann nichts
   abbuchen. Sie vorher bei der Bank beantragen beziehungsweise prüfen.

### Was der Betreiber selbst tut

- Den Einzug im Onlinebanking einreichen (mit Mandatsreferenz, Mandatsdatum,
  Fälligkeit, Sequenztyp und Vorlauffrist nach den Regeln der eigenen Bank).
- Den Zahlungseingang vom Kontoauszug **von Hand vermerken**.
- Die Belege selbst an die Buchhaltung übergeben und die Übertragung vermerken.
  Es gibt keine Schnittstelle zu Buchhaltungsprogrammen.

### Zahlung vermerken

Der Zahlungsstand wird als **kumulierter Betrag** erfasst, nicht als einzelne
Überweisung. Zwei Teilzahlungen ergeben zwei Aufrufe mit steigendem Betrag. Ein
Modell mit Einzelbuchungen bräuchte einen Weg, eine falsch erfasste Buchung
zurückzunehmen, also einen Löschpfad an einem Beleg. Ein kumulierter Stand lässt
sich berichtigen, indem man ihn richtig hinschreibt, und jede Berichtigung steht im
Audit-Log. Der Vorgang fasst nur Zahldatum, bezahlten Betrag und Status an, keine
Beträge, Posten, Nummer oder Schnappschuss.

Zahlungsstand und „an die Buchhaltung übertragen“ stehen **hinter dem zweiten
Faktor**. Wer mit einem erbeuteten Sitzungs-Cookie Forderungen als „bezahlt“
markiert, erzeugt sonst weder Dokument noch Notiz noch Nummer und löscht
Forderungen lautlos aus der Übersicht. Anlegen, Festschreiben und Stornieren
bleiben ohne zweiten Faktor, weil sie sichtbare Spuren hinterlassen (Nummer,
Notiz im Verlauf, Audit-Eintrag).

## 5. Bankdaten und Datenschutz

- IBAN und Mandat stehen **nur in der Datenbank der Verwaltung**, nie im Audit-Log
  und nie in einer E-Mail. Sie verlassen das System nicht (kein
  Zahlungsdienstleister). Die Datenbank gehört verschlüsselt gesichert (siehe
  [backup-and-recovery.md](backup-and-recovery.md)).
- Die IBAN der Organisation liegt in der Datenbank als Chiffretext (Feldverschlüsselung
  mit Tresor, [security-model.md](security-model.md)). Die IBAN der Ausstellerin steht
  auf jeder Rechnung und ist keine Geheimhaltungsfrage. Wer die Datenbank liest, liest
  die Kundendaten nur mit Passphrase oder Wiederherstellungsschlüssel;
  Datenträger- und Backup-Verschlüsselung bleiben trotzdem Pflicht, weil festgeschriebene
  Rechnungen aus der Zeit vor dem Tresor im Klartext liegen können.
- Ein öffentliches Anfrageformular nimmt **keine** Bankdaten entgegen. Sie trägt
  die Verwaltung in den Formularen der Organisation ein, wenn ein Vertrag besteht.

## 6. Absender und Zustellbarkeit der Rechnungsmail

Eine nicht angekommene Rechnung fällt auf, eine nicht angekommene Mitteilung nicht.
Deshalb gilt für die Absenderadressen:

- `SMTP_FROM`, `MAIL_SENDER_INVOICE` und
  `MAIL_RETURN_PATH` müssen auf der Domäne `MAIL_DOMAIN` liegen (Manifest:
  `mail.domain`; Vorgabe ist die Domäne von `mail.senderAddress`). **Bei
  `NODE_ENV=production` startet die Anwendung sonst nicht.** Hintergrund: Steht
  DMARC auf `p=quarantine` mit strenger Ausrichtung (`aspf=s`), muss die Domäne des
  Envelope-From exakt die des sichtbaren `From:` sein, sonst landet die Mail im
  Spam.
- **Jede dieser Adressen muss auf dem Postausgang existieren.** Postfix mit
  Absenderbindung lässt ein angemeldetes Konto nur unter eigenen Adressen
  einliefern (`553 5.7.1 … Sender address rejected`). Ohne gesetzte Variablen
  fällt alles auf `SMTP_FROM` zurück, die eine Adresse, die der Postausgang
  annimmt. Wer getrennte Absender will, legt die Postfächer **zuerst** an und
  trägt sie dann ein.
- Ein Rückweg-Postfach (`MAIL_RETURN_PATH`) muss existieren **und gelesen
  werden**, sonst bleiben harte Abweisungen unsichtbar.
- **DKIM** ist der Handgriff, der dem Betreiber bleibt: Schlüsselpaar erzeugen,
  öffentlichen Teil als TXT unter `<selektor>._domainkey.<maildomäne>`
  veröffentlichen, privaten Teil im Postausgang hinterlegen. Erst dann übersteht
  die Ausrichtung auch eine Weiterleitung, bei der SPF immer bricht. Solange DKIM
  fehlt, sind Mitteilungen an viele Adressen nicht zu empfehlen.
- Rechnungen, Anmeldecodes und Mitteilungen je App gehen als **Transaktionsmails**
  (Regel R3). Es gibt keinen Newsletter und keine Abmeldung, die eine Rechnung verhindern könnte.
- Ein gestörter Postausgang meldet sich **nicht** auf der Anmeldeseite, sondern
  als Aufgabe „Der Postausgang … ist gestört“ unter „Heute“, im Log
  („Postausgang (<rolle>) gestört“) und angemeldet unter `GET /api/access/outbox`;
  `GET /api/health` meldet nur den Zustand des Tresors. `SMTP_TLS_ERZWINGEN=0` ist nur für lokale Entwicklung
  erlaubt, in Produktion startet die Anwendung damit nicht.

## 7. Nicht gebaut

| Was | Warum |
|---|---|
| SEPA-XML (`pain.008`) | Entscheidung: Einzug von Hand im Onlinebanking |
| Zahlungsdienstleister | keine Abhängigkeit, keine IBAN außer Haus |
| Automatischer Zahlungsabgleich | kein Kontozugriff, Zahlungen werden von Hand erfasst |
| Schnittstelle zu Buchhaltungsprogrammen | Belege werden von Hand übergeben, die Übertragung wird vermerkt |
| Sequenztyp (FRST/RCUR) und Vorlauffristen | gehören zum Einreichen der Lastschrift, nicht zum Erfassen des Mandats |
| Löschen oder Ändern festgeschriebener Rechnungen | Regel R2 |

## Phasen, Befreiung und Testphase je App

- **Befreit (`exempt`) gibt es nur von Hand.** Nur angemeldetes Personal setzt die Phase über `PATCH /api/subscriptions/:id`; Zeitplan, öffentliche Anfrage und Seed setzen sie nie. Befreite Abos erzeugen keinen Rechnungsposten.
- **Dauer und Demo je App:** Unter Einstellungen → Apps (`/api/settings/apps`) stehen je App der Demo-Schalter und die Testdauer (1–365 Tage). Eine neue Dauer gilt nur für neue Testphasen; laufende behalten ihr Ende. Ist die Demo einer App abgeschaltet, lehnt die Verwaltung eine Demo für sie mit einer Fehlermeldung ab.
- **Testphase verlängern:** `POST /api/subscriptions/:id/trial-extension` mit neuem Enddatum und Begründung. Möglich nur in der Phase Testphase; das neue Ende liegt nach dem bisherigen und höchstens 365 Tage in der Zukunft. Die Begründung steht als Notiz im Verlauf der Organisation und im Audit-Log. Der Zeitplan wechselt danach erst zum neuen Ende auf „zahlend“.
- **Kundenmails je App:** Der Einrichtungslink geht mit dem Absendernamen (`mail.senderName`) und dem Produktnamen der App des Abos hinaus; die Absenderadresse bleibt die der Verwaltung (DMARC-Ausrichtung).
