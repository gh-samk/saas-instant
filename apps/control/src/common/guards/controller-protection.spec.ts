import 'reflect-metadata';
import { readdirSync } from 'fs';
import { join } from 'path';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { BroadcastSendController } from '../../broadcast/broadcast-send.controller';
import { EVIDENCE_ALWAYS } from '../decorators/evidence-always.decorator';
import { WITHOUT_CSRF } from '../decorators/without-csrf.decorator';
import { SessionGuard } from './session.guard';
import { SecondFactorGuard } from './second-factor.guard';
import { RoleGuard } from './role.guard';
import { REQUIRED_ROLE } from '../decorators/require-role.decorator';

/**
 * DIE PFLICHT WIRD AUFGEZÄHLT, NICHT ERINNERT.
 *
 * In Etappe 1 wurde die Nachweispflicht dreimal an einzelnen Routen
 * nachgezogen, und jedes Mal blieb eine übrig ([K4]). Die Lehre steht in
 * `zugang-routen.spec.ts` und gilt hier eine Ebene höher: Dieser Test SUCHT
 * SICH die Controller selbst aus dem Verzeichnisbaum und verlangt für jeden
 * eine Entscheidung. Wer einen neuen Controller anlegt und nichts tut, bekommt
 * einen roten Test — nicht eine offene Route.
 *
 * DREI Aussagen, und jede verlangt je Controller eine Entscheidung:
 * 1. Er hängt am `SitzungGuard` oder steht mit Begründung in der Ausnahmeliste.
 * 2. Er hängt am `ZweitfaktorGuard` oder steht mit Begründung in der zweiten.
 * 3. Jede CSRF-Ausnahme steht mit Begründung in der dritten.
 *
 * Punkt 2 kam mit [W6] dazu. Vorher stand die Entscheidung „die
 * Etappe-2-Controller kommen ohne zweiten Faktor aus" nur in einem
 * Kommentar — ein künftiger `RechnungController` hätte sie stillschweigend
 * geerbt, und niemandem wäre aufgefallen, dass sie für Rechnungsdaten nie
 * geprüft wurde.
 */

/**
 * Controller ohne `SitzungGuard`. Die Liste darf nur wachsen, wenn jemand die
 * Begründung geprüft hat.
 */
const WITHOUT_SESSION: Record<string, string> = {
  AppController:
    'Nur /api/health — ein zustandsloses Lebenszeichen für den Container.',
  RobotsController: '/robots.txt muss für Suchmaschinen anonym lesbar sein.',
  AuthController:
    'Hier findet die Anmeldung selbst statt; eine Sitzung gibt es davor nicht.',
  PublicController:
    'Der öffentliche Anfrageweg. An die Stelle der Sitzung tritt der ' +
    'Schlüssel im Header (AnfrageSchluesselGuard), ein eigenes Rate-Limit und ' +
    'der Honeypot.',
  RegistrationPublicController:
    'Der Bestätigungslink einer Anfrage (Double-Opt-in) aus dem Postfach. Wer ' +
    'klickt, hat kein Konto und soll keines bekommen. An die Stelle der ' +
    'Sitzung tritt ein 256-Bit-Token, gehasht gespeichert, einmal einlösbar, ' +
    'befristet und an genau ein Abo gebunden, dazu ein eigenes Rate-Limit. Die ' +
    'GET-Seite schreibt nichts; erst der Klick (POST) löst ein.',
  OrganisationController:
    'Die Wege des Instanz-Vertrags 2 ohne Sitzung: die signierte Änderungsmeldung ' +
    'einer Kundeninstanz (Server-zu-Server, ohne Daten) und der Bestätigungslink ' +
    'der neuen Kontaktadresse aus dem Postfach. An die Stelle der Sitzung treten ' +
    'bei der Meldung die HMAC-Signatur je Instanz mit Zeitstempel und Nonce ' +
    '(Wiederholung wird abgewiesen), beim Link ein 256-Bit-Token, gehasht ' +
    'gespeichert, einmal einlösbar und befristet; beide mit eigenem Rate-Limit. ' +
    'Die GET-Seite schreibt nichts.',
  AppMailIconController:
    'Das App-Icon im Kopf der Kundenmails: Das Mailprogramm der Empfängerin ' +
    'lädt es ohne Sitzung. Nur PNG aus dem Manifest, ohne Personenbezug und ' +
    'ohne Geheimnis, mit eigenem Rate-Limit.',
  BackupController:
    'Meldeweg des externen Sicherungswerkzeugs — ein Skript auf dem Server, ' +
    'kein Mensch mit Sitzung. An ihre Stelle tritt der Schlüssel im Header ' +
    '(SicherungSchluesselGuard), zeitkonstant verglichen, ohne den die Route ' +
    'gar nicht existiert (404). Die Route legt nur an und berichtigt; sie ' +
    'kann nichts löschen und nichts zurückspielen.',
  InternalBackupPlanController:
    'Die Instanzliste für den Sicherungs-Agent (GET /api/internal/backup-plan) — ' +
    'ein Dienst im Compose-Netz, kein Mensch mit Sitzung. An die Stelle der ' +
    'Sitzung tritt derselbe Schlüssel im Header wie beim Meldeweg ' +
    '(BackupKeyGuard, zeitkonstant verglichen, ohne gesetzten Schlüssel gibt ' +
    'es die Route nicht: 404). Sie liest nur und liefert Namen, keine Geheimnisse.',
  InternalInvoiceArchiveController:
    'Das entschlüsselte Rechnungsarchiv für den Sicherungs-Agent ' +
    '(GET /api/internal/invoice-archive) — ein Dienst im Compose-Netz, kein ' +
    'Mensch mit Sitzung. An die Stelle der Sitzung tritt derselbe Schlüssel ' +
    'im Header wie beim Sicherungsplan (BackupKeyGuard, zeitkonstant ' +
    'verglichen, ohne gesetzten Schlüssel gibt es die Route nicht: 404). Bei ' +
    'gesperrtem Tresor antwortet die globale Sperre mit 423. Sie liest nur.',
  FlagPublicController:
    'Der Stand der Funktionsschalter für die Kundeninstanzen, anonym und rein ' +
    'lesend: einzelne Wahrheitswerte ohne Personenbezug und ohne Kennung. ' +
    'Die Instanzen haben kein Konto in der Verwaltung und sollen keines ' +
    'bekommen; so muss für einen Schalter nichts auf eine Instanz geschrieben ' +
    'werden (R1). Schreiben lässt sich hier nichts.',
  PublicLogoController:
    'Das Firmenlogo für die Anmeldeseite, anonym und rein lesend (PNG/JPEG ' +
    'mit nosniff und ETag). Das Logo steht ohnehin auf jeder Rechnung; ' +
    'hochgeladen wird es am IssuerSettingsController hinter Sitzung und ' +
    'zweitem Faktor.',
  VaultStatusController:
    'Nur der Tresor-Zustand (uninitialized, locked, unlocked), anonym und rein ' +
    'lesend. Die Anmelde- und Entsperrseite braucht ihn vor der Anmeldung; er ' +
    'verrät nichts über Daten, Konten oder Schlüssel.',
  SsoController:
    'Der Weg in die Verwaltung über das Portal (OIDC Authorization Code + ' +
    'PKCE): start, callback und Front-Channel-Logout. Davor gibt es keine ' +
    'Sitzung. An ihre Stelle treten state, nonce und PKCE-Verifier im ' +
    'signierten Cookie, die einmalige Verbrauchsmarke in der Datenbank und ' +
    'die Signaturprüfung des ID-Tokens. Nur im Modus portal, sonst 404.',
  PublicConfigController:
    'Produktname und Logo für die Anmeldeseite, anonym und rein lesend. ' +
    'Davor gibt es keine Sitzung, und die Seite braucht beides schon ' +
    'vor der Anmeldung. Ausgeliefert wird nur der UI-Teil des Manifests; ' +
    'Mail-, Abrechnungs- und Provisionierungsdaten verlassen den Server ' +
    'nie über diesen Weg.',
};

/**
 * Controller OHNE `ZweitfaktorGuard`. Jede Zeile ist eine abgenommene
 * Abwägung, keine Bequemlichkeit ([W6]).
 */
const WITHOUT_SECOND_FACTOR_CONTROLLER: Record<string, string> = {
  AuditController:
    'Das Sicherheitsprotokoll, rein lesend. Es gibt kein Gegenstück zum ' +
    'Löschen oder Ändern — ein Audit-Log, an dem sich etwas ändern lässt, ist ' +
    'keines. Es hinter den zweiten Faktor zu legen erschwerte ausgerechnet ' +
    'den Blick auf verdächtige Anmeldungen, und den will man im Zweifel ' +
    'sofort.',
  InstancesController:
    'Die Übersicht aller Instanzen, rein lesend: Subdomain, Status, ' +
    'Organisation — keine Geheimnisse, keine Kennzahlen. Jede Zeile führt in ' +
    'den Reiter „Instanz" der Organisation, und alles Schreibende bleibt ' +
    'dort hinter den Schranken, die es dort hat. Ein zweiter Faktor vor einer ' +
    'Liste von Adressen schützte nichts. Dazu `POST latest-version/:slug` (CSRF-geschützt): liefert ' +
    'nur die neueste Release-Version (öffentliche Tags) und merkt sie in ' +
    '`App.latestVersion`; dieselbe Berechtigung wie das Anlegen.',
  OutboxController:
    'Löst eine Probe des Postausgangs aus: anmelden am Mailserver, keine ' +
    'Mail, keine Daten, kein Personenbezug. Zurück kommen feste Kategorien. ' +
    'Gebraucht wird sie gerade dann, wenn der Postausgang gestört ist — und ' +
    'dann kommt auch kein Anmeldecode per Mail an.',
  NavigationController:
    'Zwei Zahlen fuer die Seitenleiste, ohne Personenbezug. Sie stammen aus ' +
    'Listen, die hinter derselben Sitzung stehen — ein zweiter Faktor davor ' +
    'schuetzte nichts, was nicht schon geschuetzt ist.',
  PublicLogoController:
    'Kein Benutzer, kein Faktor: anonym, rein lesend, ein Bild ohne ' +
    'Personenbezug.',
  PublicConfigController:
    'Kein Benutzer, kein Faktor: anonym, rein lesend, nur Produktname und ' +
    'Logo aus dem UI-Teil des Manifests, nichts mit Personenbezug.',
  AppController: 'Anonym und zustandslos; es gibt keinen Faktor zu prüfen.',
  VaultStatusController:
    'Kein Benutzer, kein Faktor: anonym, rein lesend, nur der Tresor-Zustand.',
  RobotsController: 'Anonym und zustandslos; es gibt keinen Faktor zu prüfen.',
  AuthController:
    'Hier wird der zweite Faktor überhaupt erst erbracht; ihn vorauszusetzen ' +
    'wäre ein Zirkelschluss.',
  SsoController:
    'Hier wird die Anmeldung überhaupt erst erbracht; der Nachweis ist das ' +
    'ID-Token des Portals samt zweitem Faktor. Der Step-up läuft über dieselbe ' +
    'Strecke und braucht selbst keinen Nachweis davor.',
  PublicController:
    'Kein Benutzer, kein Faktor. An seine Stelle tritt der Schlüssel im ' +
    'Header, das Rate-Limit und der Honeypot.',
  RegistrationPublicController:
    'Kein Benutzer, kein Faktor — wer den Link aus dem Postfach öffnet, hat ' +
    'kein Konto. An seine Stelle tritt der Einmal-Token in der Adresse (gehasht, ' +
    'befristet, an ein Abo gebunden) und ein enges Rate-Limit; die Freigabe ' +
    'zahlender Buchungen liegt dagegen hinter dem zweiten Faktor ' +
    '(RegistrationDecisionController).',
  OrganisationController:
    'Kein Benutzer, kein Faktor. An die Stelle treten bei der Änderungsmeldung ' +
    'die HMAC-Signatur der Instanz mit Zeitstempel und Nonce und beim ' +
    'Bestätigungslink der Einmal-Token in der Adresse (gehasht, befristet); ' +
    'beide mit engem Rate-Limit.',
  RegistrationController:
    'Löst nur die Bestätigungsmail an die hinterlegte Kontaktadresse aus (Weg ' +
    '2); es gibt nichts preis und ändert keine Phase, kein Geld und keine ' +
    'Instanz. Der Aufruf braucht die Sitzung und ist rate-begrenzt; ein zweiter ' +
    'Faktor wäre hier Reibung ohne Gewinn.',
  CompanyController:
    'Stammdaten, Status und Notizen. Sie zu ändern ist innerhalb der Sitzung ' +
    'folgenlos für den ZUGANG, vollständig im Audit-Log nachvollziehbar und ' +
    'im Verlauf sichtbar. Alle zehn Minuten das Passwort zu verlangen machte ' +
    'die tägliche Arbeit unmöglich und gewöhnte die Betreiberin daran, es auf ' +
    'Zuruf einzutippen. Zahlungsdaten und Löschung sind ausdrücklich NICHT ' +
    'hier, sondern am OrganisationConfidentialController ([W4]).',
  SubscriptionController:
    'Abos einer Organisation: Phase, Preisstufe, Rhythmus und Laufzeit. Dieselbe ' +
    'Abwägung wie beim CompanyController, dessen Status- und Preisfelder hierher ' +
    'gewandert sind: folgenlos für den ZUGANG, im Audit-Log nachvollziehbar. Der ' +
    'abweichende Betrag liegt dagegen hinter dem zweiten Faktor ' +
    '(SubscriptionConfidentialController).',
  NoteController:
    'Notizen zu Organisationen; dieselbe Abwägung wie beim ' +
    'OrganisationController. Systemnotizen sind ohnehin unveränderlich.',
  TasksController:
    'Ausschließlich lesend und rein abgeleitet — es gibt nichts zu speichern ' +
    'und nichts zu ändern.',
  ScheduleController:
    'Löst einen Lauf aus, der nur Status ohne Geldfolge wechselt (R5). Jeder ' +
    'Wechsel ist einzeln im Audit-Log und im Verlauf sichtbar.',
  InstanceController:
    'Instanzen anlegen und archivieren. Beides ist KEIN Zugriff auf den ' +
    'Zugang und keine Geldfolge; beides ist vollständig im Audit-Log ' +
    'nachvollziehbar, und dem Anlegen geht eine serverseitig erzwungene ' +
    'Pflicht-Vorschau voraus. Ein zweiter Faktor an dieser Stelle brächte ' +
    'nichts hinzu, was die Vorschau nicht schon leistet, und gewöhnte die ' +
    'Betreiberin daran, ihr Passwort auf Zuruf einzutippen ([W6]). Löschen ' +
    'gibt es hier ohnehin nicht (R1).',
  BackupController:
    'Kein Benutzer, kein Faktor. An seine Stelle tritt der Schlüssel im ' +
    'Header und das Rate-Limit — dieselbe Abwägung wie beim ' +
    'OeffentlichController.',
  InvoiceController:
    'Nur noch ENTWÜRFE und Lesen: anlegen, ändern, löschen, ansehen, Dokument ' +
    'und XML abrufen. Ein Entwurf hat keine Nummer, war nie ein Beleg und ' +
    'lässt sich beliebig zurücknehmen; die Lese-Routen ändern nichts. Alles ' +
    'Unumkehrbare ist mit [K3] an den RechnungAbschlussController gewandert. ' +
    'Für Entwurfsarbeit alle zehn Minuten das Passwort zu verlangen machte ' +
    'die Rechnungsstellung unmöglich und gewöhnte die Betreiberin daran, es ' +
    'auf Zuruf einzutippen ([W6]).',
  AppMailIconController:
    'Kein Benutzer, kein Faktor. Der Aufrufer ist das Mailprogramm der ' +
    'Empfängerin; ausgeliefert wird ein öffentliches Markenbild.',
  BroadcastController:
    'Die VORSCHAU einer Mitteilung: Empfängerzahl und Aussehen. Auf dieser ' +
    'Route geht keine Mail hinaus und nichts wird geschrieben — wer einen ' +
    'Text ansieht, erreicht damit niemanden. Ihr einen zweiten Faktor ' +
    'vorzuschalten hiesse, bei jeder Änderung des Textes das Passwort zu ' +
    'verlangen ([W6]). Das VERSCHICKEN liegt ausdrücklich NICHT hier, ' +
    'sondern am BroadcastSendController.',
  InternalBackupPlanController:
    'Kein Benutzer, kein Faktor. An seine Stelle tritt der Schlüssel im ' +
    'Header und das Rate-Limit — dieselbe Abwägung wie beim BackupController; ' +
    'die Route ist rein lesend.',
  InternalInvoiceArchiveController:
    'Kein Benutzer, kein Faktor. Der Aufrufer ist der Sicherungs-Agent mit ' +
    'dem Schlüssel im Header; die Route liest nur und ist bei gesperrtem ' +
    'Tresor nicht erreichbar (423).',
  FlagPublicController:
    'Kein Benutzer, kein Faktor — der Aufrufer ist eine Instanz. Die Antwort ' +
    'sind Wahrheitswerte ohne Personenbezug; die Route schreibt nichts.',
  FeatureFlagController:
    'Betriebsschalter für alle Instanzen (z. B. Feedback). Jederzeit ' +
    'zurückstellbar, ohne Geldfolge, ohne Zugriff auf einen Zugang und mit ' +
    'vorher/nachher vollständig im Audit-Log — dieselbe Abwägung wie beim ' +
    'OrganisationController. Ein Passwort vor einem Kippschalter gewöhnte ' +
    'die Betreiberin nur daran, es auf Zuruf einzutippen ([W6]).',
};

/**
 * Erlaubte CSRF-Ausnahmen, als `Controller.methode`. Es gibt genau eine, und
 * sie betrifft einen Aufrufer ohne Browser.
 */
const CSRF_EXCEPTIONS = [
  'PublicController.inquiry',
  'BackupController.report',
  // [A.13] Die Bestätigung einer Anfrage (Double-Opt-in) ist von GET auf POST gewandert, damit sie nicht mehr von einem
  // Mailscanner ausgelöst werden kann. Aufrufer ist ein Mensch aus seinem Postfach, ohne Konto und Sitzung.
  // Schutz: Einmal-Token, GET schreibt nicht.
  'RegistrationPublicController.confirmation',
  // Instanz-Vertrag 2: die signierte Meldung einer Kundeninstanz (Server-zu-Server) und der Klick der neuen
  // Kontaktadresse aus dem Postfach. Statt des CSRF-Tokens schützen die HMAC-Signatur bzw. der Einmal-Token.
  'OrganisationController.notice',
  'OrganisationController.confirmation',
];

interface FoundController {
  name: string;
  class: Function;
  guards: unknown[];
}

/** Sucht alle `*.controller.ts` unter src und lädt die Controller-Klassen. */
function allController(): FoundController[] {
  const root = join(__dirname, '..', '..');
  const found: FoundController[] = [];

  const scan = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        scan(path);
      } else if (
        entry.name.endsWith('.controller.ts') &&
        !entry.name.endsWith('.spec.ts')
      ) {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const module = require(path) as Record<string, unknown>;
        for (const [name, value] of Object.entries(module)) {
          if (typeof value !== 'function') continue;
          if (!Reflect.hasMetadata(PATH_METADATA, value)) continue;
          found.push({
            name,
            class: value,
            guards:
              (Reflect.getMetadata(GUARDS_METADATA, value) as unknown[]) ?? [],
          });
        }
      }
    }
  };

  scan(root);
  return found;
}

/** Alle Routen eines Controllers samt CSRF-Ausnahme. */
function routes(controllerClass: Function): { key: string; exception?: string }[] {
  const prototype = controllerClass.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(prototype)
    .filter(
      (name) =>
        name !== 'constructor' &&
        typeof prototype[name] === 'function' &&
        Reflect.hasMetadata(PATH_METADATA, prototype[name] as object),
    )
    .map((name) => ({
      key: `${controllerClass.name}.${name}`,
      exception: Reflect.getMetadata(WITHOUT_CSRF, prototype[name] as object) as
        | string
        | undefined,
    }));
}

describe('Jeder Controller ist entschieden', () => {
  it('findet überhaupt Controller (sonst prüft der Test nichts)', () => {
    expect(allController().length).toBeGreaterThanOrEqual(10);
  });

  it('hängt jeden Controller an den SitzungGuard oder nennt einen Grund', () => {
    const unprotected = allController()
      .filter((c) => !c.guards.includes(SessionGuard))
      .filter((c) => WITHOUT_SESSION[c.name] === undefined)
      .map((c) => c.name);

    expect(unprotected).toEqual([]);
  });

  it('hat für jede eingetragene Ausnahme auch wirklich einen Controller', () => {
    const existing = new Set(allController().map((c) => c.name));
    for (const name of Object.keys(WITHOUT_SESSION)) {
      expect(existing.has(name)).toBe(true);
    }
  });

  it('verlangt für jede Ausnahme eine tragfähige Begründung', () => {
    for (const reason of Object.values(WITHOUT_SESSION)) {
      expect(reason.length).toBeGreaterThan(30);
    }
  });

  it('lässt keine unbegründete CSRF-Ausnahme zu', () => {
    const exceptions = allController()
      .flatMap((c) => routes(c.class))
      .filter((r) => r.exception !== undefined);

    expect(exceptions.map((r) => r.key).sort()).toEqual(
      [...CSRF_EXCEPTIONS].sort(),
    );
    for (const exception of exceptions) {
      // Kein Platzhalter: der Satz muss sagen, WAS stattdessen schützt.
      expect(String(exception.exception).length).toBeGreaterThan(50);
    }
  });

  it('verlangt je Controller auch eine Entscheidung zum zweiten Faktor ([W6])', () => {
    const undecided = allController()
      .filter((c) => !c.guards.includes(SecondFactorGuard))
      .filter((c) => WITHOUT_SECOND_FACTOR_CONTROLLER[c.name] === undefined)
      .map((c) => c.name);

    expect(undecided).toEqual([]);
  });

  it('verlangt für jede Zweitfaktor-Ausnahme eine tragfähige Begründung', () => {
    for (const reason of Object.values(WITHOUT_SECOND_FACTOR_CONTROLLER)) {
      expect(reason.length).toBeGreaterThan(40);
    }
  });

  it('hat für jede Zweitfaktor-Ausnahme auch wirklich einen Controller', () => {
    const existing = new Set(allController().map((c) => c.name));
    for (const name of Object.keys(WITHOUT_SECOND_FACTOR_CONTROLLER)) {
      expect(existing.has(name)).toBe(true);
    }
  });

  /**
   * DIE ROLLE `staff` (Modus portal) DARF EINSTELLUNGEN, NUTZER, TRESOR UND
   * WIEDERHERSTELLUNG NICHT SCHREIBEN. Die Liste wird aufgezählt, nicht
   * erinnert: eine neue Schreibroute dort fällt hier nicht auf, eine
   * vergessene Markierung an einer bestehenden aber schon.
   */
  it('verlangt die Rolle admin genau an den vorgesehenen Routen', () => {
    const marked: string[] = [];
    for (const c of allController()) {
      const prototype = c.class.prototype as Record<string, unknown>;
      const classLevel = Reflect.getMetadata(REQUIRED_ROLE, c.class) as
        | string
        | undefined;
      for (const route of routes(c.class)) {
        const name = route.key.split('.')[1] as string;
        const method = Reflect.getMetadata(
          REQUIRED_ROLE,
          prototype[name] as object,
        ) as string | undefined;
        if ((method ?? classLevel) === 'admin') marked.push(route.key);
      }
    }
    expect(marked.sort()).toEqual(
      [
        'AppKeyController.rotate',
        'RegistrationDecisionController.approve',
        'RegistrationDecisionController.reject',
        'IssuerSettingsController.update',
        'IssuerSettingsController.uploadLogo',
        'IssuerSettingsController.deleteLogo',
        'PricesController.update',
        'AppSettingsController.update',
        'AppSettingsController.checkContract',
        'AppSettingsController.listMails',
        'AppSettingsController.saveMail',
        'AppSettingsController.resetMail',
        'BackupSettingsController.update',
        'BackupSettingsController.test',
        'FeatureFlagController.set',
        'UserController.register',
        'UserController.newLink',
        'UserController.address',
        'UserController.access',
        'VaultController.unlock',
        'VaultController.setup',
        'VaultController.entries',
        'VaultController.legacyPlaintext',
        'VaultController.addPassphrase',
        'VaultController.changePassphrase',
        'VaultController.regenerateRecovery',
        'VaultController.removePassphrase',
        'InstanceBackupsController.startRecovery',
        'InstanceBackupsController.adopt',
        'InstanceConfidentialController.update',
        'AppSettingsController.checkVersions',
        'MailLogController.list',
        'MailLogController.detail',
        'RegistrationDetailController.detail',
      ].sort(),
    );
  });

  it('stellt den RoleGuard zwischen SessionGuard und SecondFactorGuard', () => {
    for (const c of allController()) {
      const hasMarking =
        Reflect.getMetadata(REQUIRED_ROLE, c.class) !== undefined ||
        routes(c.class).some(
          (r) =>
            Reflect.getMetadata(
              REQUIRED_ROLE,
              (c.class.prototype as Record<string, object>)[
                r.key.split('.')[1] as string
              ] as object,
            ) !== undefined,
        );
      if (!hasMarking) continue;
      const session = c.guards.indexOf(SessionGuard);
      const role = c.guards.indexOf(RoleGuard);
      const second = c.guards.indexOf(SecondFactorGuard);
      expect(session).toBeGreaterThanOrEqual(0);
      expect(role).toBeGreaterThan(session);
      // Wer ohnehin abgewiesen wird, tippt vorher keinen Nachweis ein.
      if (second >= 0) expect(second).toBeGreaterThan(role);
    }
  });

  it('hält Zahlungsdaten und Löschung hinter dem zweiten Faktor ([W4])', () => {
    const byName = Object.fromEntries(
      allController().map((c) => [c.name, c.guards]),
    );
    expect(byName['CompanyConfidentialController']).toEqual([
      SessionGuard,
      SecondFactorGuard,
    ]);
    expect(WITHOUT_SECOND_FACTOR_CONTROLLER['CompanyConfidentialController'])
      .toBeUndefined();
  });

  it('hält den abweichenden Betrag eines Abos hinter dem zweiten Faktor ([W4])', () => {
    const byName = Object.fromEntries(
      allController().map((c) => [c.name, c.guards]),
    );
    expect(byName['SubscriptionConfidentialController']).toEqual([
      SessionGuard,
      SecondFactorGuard,
    ]);
    expect(WITHOUT_SECOND_FACTOR_CONTROLLER['SubscriptionConfidentialController'])
      .toBeUndefined();
  });

  /**
   * ETAPPE 4. Dasselbe Kriterium wie bei [W4], auf Rechnungen angewandt: Der
   * Zahlungsstand ist der einzige Vorgang des Rechnungsmoduls, der KEIN
   * Dokument hinterlässt. Wer mit einem erbeuteten Cookie offene Rechnungen
   * als bezahlt markiert, löscht lautlos Forderungen aus der Übersicht — die
   * Dashboard-Aufgabe „überfällig" verschwindet gleich mit, weil sie
   * abgeleitet ist.
   */
  it('hält den Zahlungsstand hinter dem zweiten Faktor', () => {
    const byName = Object.fromEntries(
      allController().map((c) => [c.name, c.guards]),
    );
    expect(byName['InvoicePaymentController']).toEqual([
      SessionGuard,
      SecondFactorGuard,
    ]);
    expect(WITHOUT_SECOND_FACTOR_CONTROLLER['InvoicePaymentController'])
      .toBeUndefined();
  });

  /**
   * [K3] — DAS KRITERIUM WURDE BERICHTIGT.
   *
   * Es lautet NICHT „hinterlässt ein Dokument", sondern **„lässt sich
   * zurücknehmen"**. Gemessen wurde, dass ein eine Stunde alter Sitzungs-Cookie
   * genügte, um Rechnungsnummern zu verbrennen und Forderungen endgültig
   * aufzuheben, während der korrigierbare Zahlungsvermerk geschützt war. Der
   * zweite Faktor sass auf der falschen Handlung.
   *
   * Dieser Test nagelt die Zuordnung namentlich fest, damit sie beim nächsten
   * Umbau nicht wieder wandert.
   */
  it('hält die UNUMKEHRBAREN Rechnungsvorgänge hinter dem zweiten Faktor', () => {
    const byName = Object.fromEntries(
      allController().map((c) => [c.name, c.guards]),
    );
    expect(byName['InvoiceCompletionController']).toEqual([
      SessionGuard,
      SecondFactorGuard,
    ]);
    expect(WITHOUT_SECOND_FACTOR_CONTROLLER['InvoiceCompletionController'])
      .toBeUndefined();
  });

  /**
   * Und die Gegenprobe: Am ungeschützten `RechnungController` darf KEINE
   * dieser vier Routen mehr hängen. Ohne diese Aussage liesse sich eine von
   * ihnen zurückschieben, und der Test oben bliebe grün.
   */
  it('lässt am RechnungController keine unumkehrbare Route zurück', () => {
    const controller = allController().find(
      (c) => c.name === 'InvoiceController',
    );
    expect(controller).toBeDefined();
    const paths = routes(controller!.class).map((r) => r.key);
    for (const irreversible of [
      'finalize',
      'cancel',
      'send',
      'reminder',
    ]) {
      expect(paths).not.toContain(`InvoiceController.${irreversible}`);
    }
  });

  /**
   * STUFE 5. Aufnahmeformular, Newsletter und Einwilligungen sind entfernt. Es darf keinen Controller mehr geben, der
   * eine öffentliche Route dafür anböte — die Listen der Ausnahmen oben enthalten sie ebenfalls nicht mehr.
   */
  it('kennt keinen Controller für Aufnahme, Newsletter oder Einwilligung mehr', () => {
    const names = allController().map((c) => c.name);
    expect(names.filter((n) => /Consent|Intake|Newsletter|Einwilligung|Aufnahme/i.test(n))).toEqual([]);
    for (const table of [WITHOUT_SESSION, WITHOUT_SECOND_FACTOR_CONTROLLER]) {
      expect(Object.keys(table).filter((n) => /Consent|Intake|Newsletter/i.test(n))).toEqual([]);
    }
  });

  /**
   * Dasselbe Kriterium noch einmal, und es fällt hier am deutlichsten aus: Eine verschickte Mitteilung lässt sich nicht
   * zurückholen. Es gibt keinen Storno und keine Korrekturbuchung — anders als bei einer Rechnung. Wer mit einem
   * erbeuteten Cookie eine Mitteilung einstellt, schreibt im Namen des Hauses an alle Kontaktadressen einer App.
   */
  it('hält den Versand von Mitteilungen hinter dem zweiten Faktor', () => {
    const byName = Object.fromEntries(
      allController().map((c) => [c.name, c.guards]),
    );
    expect(byName['BroadcastSendController']).toEqual([
      SessionGuard,
      SecondFactorGuard,
    ]);
    expect(WITHOUT_SECOND_FACTOR_CONTROLLER['BroadcastSendController'])
      .toBeUndefined();
  });

  it('schützt die Etappe-2-Controller ausdrücklich mit dem SitzungGuard', () => {
    const byName = Object.fromEntries(
      allController().map((c) => [c.name, c.guards]),
    );
    for (const name of [
      'CompanyController',
      'CompanyConfidentialController',
      'SubscriptionController',
      'SubscriptionConfidentialController',
      'NoteController',
      'TasksController',
      'ScheduleController',
      // Etappe 3: die Instanzverwaltung hängt an derselben Sitzung.
      'InstanceController',
      // Etappe 4: Rechnungen ebenso.
      'InvoiceController',
      'InvoiceCompletionController',
      'InvoicePaymentController',
      // Mitteilungen je App: Vorschau und Versand.
      'BroadcastController',
      'BroadcastSendController',
    ]) {
      expect(byName[name]).toContain(SessionGuard);
    }
  });

  /**
   * Mit dem Newsletter ist die Sperrliste entfallen, und mit ihr jede Route zum Entsperren. Dieser Test prüft die
   * Routenoberfläche (Namen); die Regeln selbst gehören an die Dienste. Er verhindert, dass nebenbei ein Weg entsteht,
   * der etwas Gesperrtes wieder freigibt oder eine Einwilligung von Hand setzt.
   */
  it('kennt nirgends eine Route, die eine Sperre aufheben oder eine Einwilligung setzen könnte', () => {
    const suspicious = allController()
      .flatMap((c) => routes(c.class))
      .filter((r) => /(entsperr|freigeb|reaktivier|zuruecksetz|opt_?in_?setz)/i.test(r.key));
    expect(suspicious.map((r) => r.key)).toEqual([]);
  });

  it('hält den Versand einer Mitteilung hinter dem zweiten Faktor bei JEDEM Aufruf (kein Frischefenster)', () => {
    expect(Reflect.getMetadata(EVIDENCE_ALWAYS, BroadcastSendController.prototype.send)).toEqual(expect.any(String));
  });
});

/**
 * R1 AN DER ROUTENOBERFLÄCHE.
 *
 * Die Schnittstelle `CoolifyClient` schliesst Löschen bereits aus
 * (`mock/kein-loeschpfad.spec.ts`). Hier kommt die zweite Ebene dazu: Es
 * darf auch KEINE ROUTE geben, die so etwas anböte — weder ein `@Delete` noch
 * eine Route, deren Pfad nach Löschen oder Wiederherstellen klingt.
 */
/**
 * R2 AN DER ROUTENOBERFLÄCHE.
 *
 * „Nach dem Festschreiben existiert kein Löschbefehl und kein Änderungsbefehl
 * für eine Rechnung — nicht im UI, nicht in der API, nicht in einem Service."
 *
 * Die Ebene des Dienstes prüft `rechnung-unveraenderlich.spec.ts`. Hier geht es
 * um die Routenliste: Es darf keinen Endpunkt geben, der auch nur den Anschein
 * erweckt, eine Rechnung ändern oder löschen zu können — außer den beiden, die
 * ausdrücklich `entwurf` im Pfad tragen.
 */
describe('R2 — an einer Rechnung führt kein Weg vorbei am Entwurf', () => {
  function invoiceRoutes(): { key: string; method: number; path: string }[] {
    return allController()
      .filter((c) => c.name.startsWith('Invoice'))
      .flatMap((c) => {
        const prototype = c.class.prototype as Record<string, unknown>;
        return Object.getOwnPropertyNames(prototype)
          .filter((name) => name !== 'constructor')
          .filter((name) => typeof prototype[name] === 'function')
          .filter((name) =>
            Reflect.hasMetadata(PATH_METADATA, prototype[name] as object),
          )
          .map((name) => ({
            key: `${c.name}.${name}`,
            method: Reflect.getMetadata(
              METHOD_METADATA,
              prototype[name] as object,
            ) as number,
            path: String(
              Reflect.getMetadata(PATH_METADATA, prototype[name] as object),
            ),
          }));
      });
  }

  it('findet überhaupt Rechnungsrouten (sonst prüft der Test nichts)', () => {
    expect(invoiceRoutes().length).toBeGreaterThanOrEqual(10);
  });

  it('hat genau EINE DELETE-Route, und die endet auf /entwurf', () => {
    // RequestMethod.DELETE === 3
    const deleted = invoiceRoutes().filter((r) => r.method === 3);
    expect(deleted.map((r) => r.path)).toEqual(['invoices/:id/draft']);
  });

  it('hat genau EINE PATCH-Route, und die endet auf /entwurf', () => {
    // RequestMethod.PATCH === 4
    const updated = invoiceRoutes().filter((r) => r.method === 4);
    expect(updated.map((r) => r.path)).toEqual(['invoices/:id/draft']);
  });

  it('kennt keine Route, deren Pfad nach Ändern einer Rechnung klingt', () => {
    const suspicious = invoiceRoutes().filter((r) =>
      /(bearbeit|korrigier|nummer|umbuch|zuruecksetz)/i.test(r.path),
    );
    expect(suspicious.map((r) => r.key)).toEqual([]);
  });
});

describe('R1 — keine Route zum Löschen oder Wiederherstellen', () => {
  it('hat nirgends eine DELETE-Route auf Instanzen oder Sicherungen', () => {
    const suspicious = allController()
      .filter((c) => ['InstanceController', 'BackupController'].includes(c.name))
      .flatMap((c) => {
        const prototype = c.class.prototype as Record<string, unknown>;
        return Object.getOwnPropertyNames(prototype)
          .filter((name) => name !== 'constructor')
          .filter((name) => typeof prototype[name] === 'function')
          .filter((name) => Reflect.hasMetadata(PATH_METADATA, prototype[name] as object))
          .map((name) => ({
            key: `${c.name}.${name}`,
            method: Reflect.getMetadata(
              METHOD_METADATA,
              prototype[name] as object,
            ) as number,
            path: String(
              Reflect.getMetadata(PATH_METADATA, prototype[name] as object),
            ),
          }));
      });

    expect(suspicious.length).toBeGreaterThan(0);
    // RequestMethod.DELETE === 3
    expect(suspicious.filter((r) => r.method === 3)).toEqual([]);
    expect(
      suspicious.filter((r) =>
        /(loesch|delete|entfern|wiederherstell|restore)/i.test(r.path),
      ),
    ).toEqual([]);
  });
});
