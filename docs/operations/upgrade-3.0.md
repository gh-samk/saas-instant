# Update auf 3.0.0

3.0.0 ist ein Hauptsprung: Öffentliche Funktionen entfallen, und die Migrationen lassen sich nicht rückgängig machen.

## Was sich ändert

- Mails gehen nur aus der App der Registrierung ([architecture.md](../architecture.md)).
- Organisationsvertrag v2: SaaS-Instant ist die Drehscheibe für Organisationsdaten ([eigene-app-anbinden.md](../eigene-app-anbinden.md), [migration-organisation-hub.md](migration-organisation-hub.md)).
- Entfernt: Aufnahmeformular, Newsletter und Einwilligungen. Rundmails sind jetzt Servicemitteilungen je App ([architecture.md](../architecture.md#mitteilungen-je-app)).
- Zahlende Buchungen nehmen AGB und AVV an ([architecture.md](../architecture.md), [manifest.md](../manifest.md)).
- Rechnungen gibt es je Abo, mit Nummernkreis je App und Kürzel sowie Ausstellerdesign ([billing.md](billing.md)).

## Vor dem Update

1. **Datenbank sichern** ([backup-and-recovery.md](backup-and-recovery.md)). Die Migrationen `20261215100000_organisation_hub`, `20261215110000_aufraeumen_stufe5` und `20261215120000_rechnungen_je_abo` sind unumkehrbar; `aufraeumen_stufe5` löscht Einwilligungen, Aufnahmezugänge und Mailvorlagen samt Zeilen.
2. **Doppelte Kontaktadressen** beseitigen. Die Migration `organisation_hub` bricht sonst ab (Prüfung und Ablauf: [migration-organisation-hub.md](migration-organisation-hub.md)).
3. **Vorhandene Rechnungen:** Die Migration `rechnungen_je_abo` bricht ab, solange es Rechnungen gibt. Sie müssen vorher von Hand je einem Abo zugeordnet werden.
4. **Adresse der Verwaltung:** In Produktion startet die Verwaltung nur noch, wenn `CONTROL_APP_URL` eine `https://`-Adresse ist und `CONTROL_RP_ID` deren Hostname (oder eine übergeordnete Domain). Unter Coolify beide ausdrücklich setzen, die Referenz-Compose gibt keine Werte mehr vor. `http://` ist nur mit `COOKIE_SECURE=0` erlaubt (wie es `install.sh` im lokalen Netz setzt).

## Nach dem Update

1. Je App „Vertrag prüfen“ ausführen (Einstellungen → Apps → App → Vertrag; [eigene-app-anbinden.md](../eigene-app-anbinden.md#6-vertrag-prüfen)).
2. Je App das Rechnungskürzel setzen (App → Reiter „Rechnungen“) und `billing.issuer` in `admin.yaml` bzw. Einstellungen → Firmendaten prüfen ([billing.md](billing.md), [manifest.md](../manifest.md)).
3. Bei zahlenden Buchungen sollen im App-Manifest unter `mail.legalLinks` Links auf AGB und AVV stehen (Linktext mit „AGB“, „Geschäftsbedingungen“, „AVV“ oder „Auftragsverarbeitung“). Fehlen sie, wird die Zustimmung trotzdem angenommen: Die Häkchen erscheinen ohne Verweis, und der Nachweis enthält keine Links.
4. Auf Webseiten die Newsletter-Felder (`newsletter`, `newsletterWording`) der Anfrageformulare entfernen. Die Verwaltung nimmt sie noch an und ignoriert sie.
