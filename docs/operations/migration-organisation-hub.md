# Migration `20261215100000_organisation_hub`

Teil von [Update auf 3.0.0](upgrade-3.0.md); der Vertrag selbst: [eigene-app-anbinden.md](../eigene-app-anbinden.md).

Sie macht die Kontaktadresse einer Organisation eindeutig (eindeutiger Blind-Index `Company.contactEmailIdx`). Gehört dieselbe
Adresse mehreren Organisationen, **bricht die Migration mit einer Meldung ab und ändert nichts an den Daten**.

## Ablauf bei einem Abbruch

1. **Dubletten prüfen** (am besten schon vor dem Deploy, auf der Produktionsdatenbank, nur lesend):

   ```sql
   SELECT "contactEmailIdx", count(*), array_agg("id") FROM "Company"
   WHERE "contactEmailIdx" IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
   ```

   Organisationen ohne Kontaktadresse (`contactEmail IS NULL`) setzt die Migration vorher selbst auf `NULL`; sie zählen nicht.
2. **Bereinigen**: die betroffenen Organisationen zusammenführen oder bei einer die Adresse ändern.
3. **Die abgebrochene Migration freigeben.** Prisma merkt sich den Abbruch als „fehlgeschlagen“ und führt nichts mehr aus, bis das
   erledigt ist:

   ```bash
   prisma migrate resolve --rolled-back 20261215100000_organisation_hub
   ```

4. **Erneut ausführen**: `prisma migrate deploy`.

Leere (nicht fehlende) Adressen, die als `""` gespeichert sind, kann die Datenbank wegen der Verschlüsselung nicht erkennen; sie
tauchen in der Abfrage oben als Dublette auf und gehören bereinigt (Adresse auf „leer“ statt `""`).
