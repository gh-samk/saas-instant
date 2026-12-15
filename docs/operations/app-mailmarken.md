# Mailmarken der drei Apps (Entwurf)

Entwurf der Ergänzungen für die App-Manifeste `apps/hysocial.yaml`, `apps/termind.yaml` und `apps/soziolog.yaml` im `MANIFEST_DIR` der Verwaltung. Es geht nur um den Mail- und Markenteil; die übrigen Abschnitte (`product.name`, `billing`, `provisioning`, ...) bleiben, wie sie sind. Bedeutung der Felder: `docs/manifest.md`, Abschnitt „App-Rahmen der Kundenmails“. Noch nicht eingespielt.

Alle drei Apps haben denselben Anbieter („Grüne Horizonte“, kein Handelsregister, keine USt-IdNr.) und denselben Aufbau; sie unterscheiden sich in Farbe, Name, Webseite und Rechtslinks.

## Vor dem Einspielen prüfen

- **Icon als PNG.** Im Mailkopf erscheint nur ein PNG. Die Webseiten-Quellen haben bisher nur `icon.svg`. Ein PNG (z. B. 128 x 128 oder 256 x 256, quadratisch) neben das Manifest legen, etwa `icons/<slug>.png`, und `product.icon` darauf setzen. Ohne PNG zeigt die Mail nur den Namen, ohne Fehler.
- **termind: Farbe ist ein Platzhalter.** `seiten/termind/marke.yml` ist als „PLATZHALTER-BEISPIEL“ gekennzeichnet; `#1d6f63` ist der dortige Wert `primaer`. Erst eintragen, wenn die echte Markenfarbe feststeht.
- **soziolog:** Die Webseite ist `https://soziolog.com` (die Instanzen und die Demo liegen unter `soziolog.app`). Das Grün ist `--farbe-primaer` aus `apps/webseite/src/styles.css`.
- **Rechtslinks:** Die Pfade `/impressum/`, `/datenschutz/`, `/agb/` folgen der vorgegebenen Form; vor dem Einspielen im Browser aufrufen.
- Kontrast gegen Weiß (Pflicht, WCAG AA 4,5:1), gemessen: `#2d5366` 8,27:1, `#1d6f63` 5,99:1, `#3a7d6b` 4,85:1. Alle drei bestehen.

## hysocial

```yaml
product:
  icon: icons/hysocial.png

mail:
  accentColor: "#2d5366"
  websiteUrl: https://hysocial.de
  legalLinks:
    - text: Impressum
      url: https://hysocial.de/impressum/
    - text: Datenschutz
      url: https://hysocial.de/datenschutz/
    - text: AGB
      url: https://hysocial.de/agb/
  imprint: |
    Grüne Horizonte Samuel Kümmel · De-Gasperi-Str. 5 · 36039 Fulda
```

## termind

termind hat keine AGB.

```yaml
product:
  icon: icons/termind.png

mail:
  accentColor: "#1d6f63"          # Platzhalter aus marke.yml, siehe oben
  websiteUrl: https://termind.de
  legalLinks:
    - text: Impressum
      url: https://termind.de/impressum/
    - text: Datenschutz
      url: https://termind.de/datenschutz/
  imprint: |
    Grüne Horizonte Samuel Kümmel · De-Gasperi-Str. 5 · 36039 Fulda
```

## soziolog

```yaml
product:
  icon: icons/soziolog.png

mail:
  accentColor: "#3a7d6b"
  websiteUrl: https://soziolog.com
  legalLinks:
    - text: Impressum
      url: https://soziolog.com/impressum/
    - text: Datenschutz
      url: https://soziolog.com/datenschutz/
    - text: AGB
      url: https://soziolog.com/agb/
  imprint: |
    Grüne Horizonte Samuel Kümmel · De-Gasperi-Str. 5 · 36039 Fulda
```

Die Fußzeile der Verwaltung (`admin.yaml`, `mail.footer`, `mail.imprint`) bleibt für Mails ohne App unverändert (Anmeldecodes, Rechnungen). Enthält sie noch einen anderen Anbieter, dort ebenfalls auf „Grüne Horizonte Samuel Kümmel · De-Gasperi-Str. 5 · 36039 Fulda“ ändern; sie liegt außerhalb dieses Repositorys. Mitteilungen je App (Verwaltung → Mitteilungen) tragen den Rahmen, das Icon und den Absendernamen der gewählten App und enden mit „Du bekommst diese Mitteilung, weil deine Organisation <App> nutzt.“; einen Abmeldelink gibt es nicht.
