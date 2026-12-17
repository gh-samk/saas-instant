import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithI18n } from '../test-support/render-with-i18n';
import App from '../App';

/**
 * Das Dashboard zeigt die abgeleiteten Aufgaben — und fasst dabei NICHTS
 * zusammen, was verschiedene Handlungen verlangt.
 *
 * Der Fall, an dem sich das entscheidet: Eine 25 Monate alte, unbeantwortete
 * Anfrage erzeugt serverseitig zwei Aufgaben zugleich. „Anfrage ist
 * unbeantwortet" und „Kontaktdaten prüfen" (Löschvorschlag) sind beide wahr,
 * verlangen aber Gegenteiliges. Fasste die Oberfläche sie zu einer Zeile
 * zusammen, fiele eine der beiden Handlungen weg — und die Löschprüfung ist
 * eine Aufbewahrungspflicht, die nicht hinter einer Vertriebsaufgabe
 * verschwinden darf.
 */

const STATE = {
  user: {
    id: 'b1',
    name: 'Testbetreiberin',
    username: 'test',
    email: 'test@example.com',
    role: 'owner',
  },
  passwordSet: true,
  passkeyCount: 0,
  totpSetUp: true,
  emailCodeSetUp: true,
  loginCodeEmail: 'test@example.com',
  setUpFactors: ['totp'],
  openRecoveryCodes: 8,
};

const COMPANY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Solawi Rheintal',
  status: 'inquiry',
};

const TASKS = {
  tasks: [
    {
      kind: 'inquiry_unanswered',
      dueAt: '2024-07-02',
      urgency: 'high',
      title: 'Anfrage von Solawi Rheintal ist unbeantwortet',
      reason:
        'Seit dem Eingang sind mehr als 24 Stunden vergangen, ohne Statuswechsel und ohne eigene Notiz.',
      action: {
        kind: 'company_open',
        label: 'Anfrage bearbeiten',
        target: `/companies/${COMPANY.id}`,
      },
      company: COMPANY,
    },
    {
      kind: 'deletion_suggestion',
      dueAt: '2026-07-01',
      urgency: 'high',
      title: 'Kontaktdaten von Solawi Rheintal prüfen',
      reason:
        'Seit 24 Monaten kein Kontakt und kein Abschluss. Vorschlag: Kontaktdaten löschen — entschieden wird das von Hand, automatisch löscht hier nichts.',
      action: {
        kind: 'deletion_check',
        label: 'Löschung prüfen',
        target: `/companies/${COMPANY.id}`,
      },
      company: COMPANY,
    },
  ],
  shortened: [],
  orphanedApplications: [],
  state: {
    day: '2026-08-31',
    since: '2026-08-24',
    limitPerKind: 25,
    reconciliation: { lastAt: '2026-08-31', successful: true, message: null },
  },
};

/** Eine überfällige Rechnung, wie der Server sie seit der Kurzfassung liefert. */
const OVERDUE_TASK = {
  kind: 'invoice_overdue',
  dueAt: '2026-08-17',
  urgency: 'high',
  invoiceId: 'r1',
  title: 'Rechnung 2026-014 überfällig · 458,15 €',
  reason: 'seit 61 Tagen',
  action: {
    kind: 'payment_check',
    label: 'Rechnung öffnen',
    target: `/companies/${COMPANY.id}/invoices/r1`,
  },
  company: COMPANY,
};

/** Gibt die Attrappe zurück, damit Aufrufe geprüft werden können. */
function setFetchReady(
  tasks: unknown,
  options: { taskStatus?: number; accessRole?: 'staff' } = {},
) {
  const called = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes('/api/auth/csrf')) {
        return new Response(JSON.stringify({ csrfToken: 'abc' }), {
          status: 200,
        });
      }
      if (path.includes('/api/auth/me')) {
        return new Response(JSON.stringify({ ...STATE, accessRole: options.accessRole }), { status: 200 });
      }
      if (path.includes('/api/tasks')) {
        const status = options.taskStatus ?? 200;
        if (status !== 200) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'HTTP_500',
                message: 'Die Aufgaben ließen sich nicht ableiten.',
              },
            }),
            { status },
          );
        }
        return new Response(JSON.stringify(tasks), { status: 200 });
      }
      void init;
      return new Response(JSON.stringify({}), { status: 200 });
    },
  );
  vi.stubGlobal('fetch', called);
  return called;
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

/**
 * Es gibt EINE Darstellung: Kartenzeilen in Gruppen mit Überschrift (keine
 * Tabelle mehr, die bei 768 px seitlich überlief). `table()` bleibt als Name
 * der Abfrage auf die ganze Seite erhalten.
 */
function table() {
  return screen;
}
/** Wartet, bis die Aufgabenliste geladen ist (irgendeine Gruppe steht). */
function ready() {
  return screen.findAllByRole('heading', {
    name: /^(Registrierungen|Neue Anfragen|Rechnungen|Zu überprüfen|Instanzen|Sonstiges)/,
  });
}

describe('Dashboard — Aufgabenliste', () => {
  it('zeigt beide Aufgaben derselben Organisation als eigene Zeilen', async () => {
    setFetchReady(TASKS);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(
      table().getByText('Anfrage von Solawi Rheintal ist unbeantwortet'),
    ).toBeInTheDocument();
    expect(
      table().getByText('Kontaktdaten von Solawi Rheintal prüfen'),
    ).toBeInTheDocument();

    // Jede Zeile trägt ihre eigene, benannte Handlung.
    expect(
      table().getByRole('link', { name: 'Anfrage bearbeiten' }),
    ).toBeInTheDocument();
    expect(
      table().getByRole('link', { name: 'Löschung prüfen' }),
    ).toBeInTheDocument();
  });

  it('ist eine Liste in Gruppen, keine Tabelle (kein Überlauf bei 768 px)', async () => {
    // Die Tabelle hatte eine Mindestbreite von 820 px und lief bei 768 px
    // seitlich über. Kartenzeilen brechen von selbst um.
    setFetchReady(TASKS);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(screen.queryByRole('table')).toBeNull();
    // Beide Aufgaben der Organisation stehen in ihren Gruppen mit Zählung.
    expect(
      screen.getByRole('heading', { name: /Neue Anfragen\s*\(1\)/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /Sonstiges\s*\(1\)/ }),
    ).toBeInTheDocument();
  });

  it('nennt Überfälliges beim Wort und zeigt daneben das exakte Datum', async () => {
    setFetchReady(TASKS);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    // 02.07.2024 gegen den Serverstand 31.08.2026.
    expect(table().getByText('Seit 790 Tagen überfällig')).toBeInTheDocument();
    expect(table().getByText('02.07.2024')).toBeInTheDocument();
    expect(table().getByText('01.07.2026')).toBeInTheDocument();
  });

  it('zeigt den Leerzustand aus Etappe 1, wenn nichts ansteht', async () => {
    setFetchReady({
      tasks: [],
      shortened: [],
      orphanedApplications: [],
      state: {
        day: '2026-08-31',
        since: '2026-08-24',
        limitPerKind: 25,
        reconciliation: { lastAt: '2026-08-31', successful: true, message: null },
      },
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(
      await screen.findByText('Noch nichts zu erledigen'),
    ).toBeInTheDocument();
  });

  it('meldet einen Fehlschlag sichtbar, statt eine leere Liste zu zeigen', async () => {
    // Eine Aufgabenliste, der stillschweigend etwas fehlt, ist gefährlicher
    // als eine, die sichtbar nicht lädt.
    setFetchReady(null, { taskStatus: 500 });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(
      await screen.findByText('Die Aufgaben ließen sich nicht ableiten.'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Erneut versuchen' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Noch nichts zu erledigen'),
    ).not.toBeInTheDocument();
  });

  it('überlebt eine Aufgabe OHNE Organisationsbezug', async () => {
    // Die Aufbewahrungsfrist des Audit-Logs gilt für den ganzen Bestand und
    // hat keine Organisation. Ohne Absicherung stürbe die Startseite an dem
    // Tag, an dem der erste Audit-Eintrag drei Jahre alt wird.
    setFetchReady({
      tasks: [
        {
          kind: 'audit_retention',
          dueAt: '2026-08-30',
          urgency: 'high',
          title: 'Aufbewahrungsfrist des Nachweises prüfen',
          reason: 'Es gibt Audit-Einträge, die älter als drei Jahre sind.',
          action: {
            kind: 'retention_check',
            label: 'Aufbewahrung prüfen',
            target: '/settings',
          },
          // organisation fehlt bewusst
        },
      ],
      shortened: [],
      orphanedApplications: [],
      state: {
        day: '2026-08-31',
        since: '2026-08-24',
        limitPerKind: 25,
        reconciliation: { lastAt: '2026-08-31', successful: true, message: null },
      },
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(
      table().getByText('Aufbewahrungsfrist des Nachweises prüfen'),
    ).toBeInTheDocument();
    expect(
      table().getByRole('link', { name: 'Aufbewahrung prüfen' }),
    ).toBeInTheDocument();
  });

  it('meldet abgeschnittene Listen, statt Vollständigkeit zu behaupten', async () => {
    setFetchReady({
      ...TASKS,
      shortened: [
        { kind: 'inquiry_unanswered', shown: 25, further: 340 },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(screen.getByText('Nicht alles wird angezeigt')).toBeInTheDocument();
    expect(screen.getByText(/340 weitere ausgeblendet/)).toBeInTheDocument();
    expect(screen.getByText(/Anfragen ohne Reaktion: 25 von 365 gezeigt/)).toBeInTheDocument();
  });

  it('zeigt die neuen Etappe-3-Aufgaben und schreibt ihr Datum deutsch', async () => {
    // Vier Aufgabenquellen setzen den Kalendertag direkt in ihre Begründung
    // ein. Das Datumsformat der Anwendung gilt trotzdem.
    setFetchReady({
      ...TASKS,
      tasks: [
        {
          kind: 'no_entry_for_long',
          dueAt: '2026-08-20',
          urgency: 'high',
          title: 'Seit 56 Tagen kein Eintrag',
          reason:
            'In musterverein-ostend wurde seit dem 2026-07-06 nichts mehr eingetragen.',
          action: {
            kind: 'company_open',
            label: 'Organisation öffnen',
            target: `/companies/${COMPANY.id}`,
          },
          company: COMPANY,
        },
        {
          kind: 'backup_missing',
          dueAt: '2026-08-29',
          urgency: 'high',
          title: 'Sicherung überfällig',
          reason: 'Seit 22 Tagen keine neue Sicherung.',
          action: {
            kind: 'company_open',
            label: 'Organisation öffnen',
            target: `/companies/${COMPANY.id}`,
          },
          company: COMPANY,
        },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(table().getByText('Seit 56 Tagen kein Eintrag')).toBeInTheDocument();
    expect(table().getByText('Sicherung überfällig')).toBeInTheDocument();
    expect(
      table().getByText(/seit dem 06\.07\.2026 nichts mehr eingetragen/),
    ).toBeInTheDocument();
    // Die 45-Tage-Zeile bekommt KEINE Sonderdarstellung — ihr Gewicht kommt
    // aus der Fälligkeit, wie bei jeder anderen Aufgabe auch.
    expect(table().getAllByText(/überfällig/).length).toBeGreaterThan(0);
  });

  it('meldet verwaiste Coolify-Anwendungen als eigene Liste', async () => {
    setFetchReady({
      ...TASKS,
      orphanedApplications: [
        {
          subdomain: 'alt-projekt',
          providerUrl: 'https://anbieter.example.com/anwendung/abc',
          detectedAt: '2026-08-25',
        },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    // Die Ueberschrift steht seit dem Redesign nur noch fuer die
    // Vorlesestimme da — sichtbar ist die Zeile mit dem Befund.
    expect(
      await screen.findByRole('heading', { name: 'Abgleich der Instanzen' }),
    ).toBeInTheDocument();
    expect(screen.getByText('alt-projekt')).toBeInTheDocument();
    expect(screen.getByText(/25\.08\.2026/)).toBeInTheDocument();
    // DER ABGLEICH MELDET NUR — er ordnet nichts zu und löscht nichts.
    //
    // Vorher stand hier „gar kein Knopf". Das war dieselbe Aussage, solange
    // es keinen gab; seit „Jetzt abgleichen" ist es die falsche: Ein erneuter
    // Lauf ist kein Eingriff, sondern dieselbe Messung noch einmal. Geprüft
    // wird deshalb, WELCHE Knöpfe es gibt — genau der eine, der nur liest.
    const section = screen.getByRole('region', {
      name: 'Abgleich der Instanzen',
    });
    expect(
      within(section)
        .queryAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Jetzt abgleichen']);
  });

  it('unterscheidet „kein Befund" von „nicht gemessen"', async () => {
    // Ein ausgefallener Lauf sähe sonst aus wie ein sauberes Ergebnis — die
    // beruhigendste aller falschen Auskünfte.
    setFetchReady({
      ...TASKS,
      orphanedApplications: [],
      state: {
        ...TASKS.state,
        reconciliation: {
          lastAt: '2026-08-30',
          successful: false,
          message: 'Coolify antwortet nicht.',
        },
      },
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(
      await screen.findByText(/kam nicht durch/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Coolify antwortet nicht/)).toBeInTheDocument();
    // UND EIN WEG, ES NOCH EINMAL ZU VERSUCHEN. Der Knopf hing zuerst am
    // Befund und fehlte ausgerechnet hier — „kam nicht durch" ohne jede
    // Handlung daneben.
    expect(
      screen.getByRole('button', { name: 'Jetzt abgleichen' }),
    ).toBeInTheDocument();
  });

  it('nie gelaufen: ein Band in Alltagssprache, der Knopf steckt im Band', async () => {
    setFetchReady({
      ...TASKS,
      orphanedApplications: [],
      state: {
        ...TASKS.state,
        reconciliation: { lastAt: null, successful: false, message: null },
      },
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    const text = await screen.findByText(/noch nie abgeglichen/);
    expect(text).toHaveTextContent('Zahlen zu Instanzen können fehlen');
    expect(text.textContent).not.toMatch(/Coolify|ungemessen/);
    const band = text.parentElement as HTMLElement;
    expect(
      within(band).getByRole('button', { name: 'Jetzt abgleichen' }),
    ).toBeInTheDocument();
  });

  it('stösst den Abgleich an und lädt danach neu', async () => {
    const called = setFetchReady({
      ...TASKS,
      orphanedApplications: [
        { subdomain: 'alt-projekt', providerUrl: null, detectedAt: '2026-08-25' },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Jetzt abgleichen' }));

    await waitFor(() => {
      const call = called.mock.calls.find((c) =>
        String(c[0]).includes('/api/companies/reconciliation'),
      );
      expect(call).toBeDefined();
      expect((call?.[1] as RequestInit | undefined)?.method).toBe('POST');
    });
    // NEU LADEN GEHÖRT DAZU. Ohne das stünde nach dem Lauf weiter der alte
    // Befund da — und der Knopf sähe wirkungslos aus, obwohl er gewirkt hat.
    await waitFor(() => {
      expect(
        called.mock.calls.filter((c) => String(c[0]).includes('/api/tasks'))
          .length,
      ).toBeGreaterThan(1);
    });
  });

  it('zeigt den Abgleich auch dann, wenn sonst nichts offen ist', async () => {
    // Sonst verschwände ein verwaister Eintrag ausgerechnet an dem Tag, an dem
    // sonst nichts ansteht — und „Noch nichts zu erledigen" wäre falsch.
    setFetchReady({
      tasks: [],
      shortened: [],
      orphanedApplications: [
        { subdomain: 'alt-projekt', providerUrl: null, detectedAt: '2026-08-25' },
      ],
      state: TASKS.state,
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(await screen.findByText('Noch nichts zu erledigen')).toBeInTheDocument();
    expect(screen.getByText('alt-projekt')).toBeInTheDocument();
  });

  it('führt „Löschung prüfen" zum Löschvorgang, nicht nur zur Seite', async () => {
    setFetchReady(TASKS);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    const target = table()
      .getByRole('link', { name: 'Löschung prüfen' })
      .getAttribute('href');
    expect(target).toContain(`/companies/${COMPANY.id}`);
    expect(target).toContain('?tab=privacy');
  });
});

/**
 * DAS NETZ UNTER `AUFGABEN_ICON`.
 *
 * Die Aufgabenquelle „Rechnung überfällig" war im Backend fertig, durfte aber
 * nicht registriert werden: `DashboardSeite` indizierte den Icon-Record
 * direkt, und eine dort fehlende Art hätte `undefined` als Komponente ergeben —
 * React bricht daran die GANZE Seite ab, ausgerechnet an dem Tag, an dem die
 * erste Rechnung überfällig wird. Der Rückfallwert ist deshalb keine Kosmetik,
 * sondern die Vorbedingung der Registrierung.
 */
describe('Dashboard — eine unbekannte Aufgabenart bricht die Seite nicht ab', () => {
  const UNKNOWN = {
    ...TASKS,
    tasks: [
      {
        ...TASKS.tasks[0],
        kind: 'a_kind_unknown_here_yet',
        title: 'Etwas Neues aus dem Backend',
      },
    ],
    shortened: [
      { kind: 'a_kind_unknown_here_yet', shown: 25, further: 3 },
    ],
  };

  it('zeigt die Aufgabe trotzdem, mit neutralem Rückfall-Icon', async () => {
    setFetchReady(UNKNOWN);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(
      table().getByText('Etwas Neues aus dem Backend'),
    ).toBeInTheDocument();
  });

  it('meldet die Kürzung mit dem rohen Schlüssel statt mit „undefined"', async () => {
    setFetchReady(UNKNOWN);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(
      await screen.findByText(/a_kind_unknown_here_yet: 25 von/),
    ).toBeInTheDocument();
  });

  it('trägt die neue Art „Rechnung überfällig“ samt Icon und Bezeichnung', async () => {
    setFetchReady({
      ...TASKS,
      tasks: [OVERDUE_TASK],
      shortened: [{ kind: 'invoice_overdue', shown: 25, further: 2 }],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    // Kurzer Titel; darunter EINE Zeile mit Organisation und Alter.
    const title = screen.getByRole('link', {
      name: 'Rechnung 2026-014 überfällig · 458,15 €',
    });
    // Der Titel führt auf die Route, die die Quelle festgeschrieben hat.
    expect(title).toHaveAttribute('href', `/companies/${COMPANY.id}/invoices/r1`);
    expect(screen.getByText(/seit 61 Tagen/)).toHaveTextContent(
      'Solawi Rheintal · seit 61 Tagen',
    );
    expect(
      screen.getByText(/Überfällige Rechnungen: 25 von/),
    ).toBeInTheDocument();
  });
});

describe('Heute — Gruppen statt Reiter', () => {
  it('HEISST „HEUTE" UND ERKLAERT SICH NICHT MEHR', async () => {
    // Der Untertitel „Deine Aufgaben, sortiert nach Fälligkeit." entfällt
    // ersatzlos: Eine Zeile, die nur wiederholt, was darunter steht, kostet
    // jeden Blick Zeit.
    setFetchReady(TASKS);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(
      await screen.findByRole('heading', { name: /^Heute/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Deine Aufgaben, sortiert nach Fälligkeit.'),
    ).not.toBeInTheDocument();
  });

  it('ZEIGT KEINE KENNZAHL-KACHELN UND KEINE FILTERLEISTE — E2-24 gilt weiter', async () => {
    setFetchReady(TASKS);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    // Weder Kacheln noch Chipleiste: Gruppen mit Überschrift ersetzen sie.
    expect(screen.queryAllByRole('group')).toHaveLength(0);
    expect(
      screen.queryByRole('group', { name: 'Aufgaben filtern' }),
    ).toBeNull();
  });

  it('gruppiert mit Überschrift und Zählung statt Reiter plus Spalte „Art“', async () => {
    setFetchReady({
      ...TASKS,
      tasks: [...TASKS.tasks, OVERDUE_TASK, { ...OVERDUE_TASK, invoiceId: 'r2' }],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(
      screen.getByRole('heading', { name: /Rechnungen\s*\(2\)/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /Neue Anfragen\s*\(1\)/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('columnheader')).toBeNull();
    // Die Art-Bezeichnung steht nicht mehr in jeder Zeile.
    expect(screen.queryByText('Überfällige Rechnungen')).toBeNull();
  });

  it('DIE ZEILENAKTION IST EIN ERKENNBARER KNOPF, KEIN TEXTLINK', async () => {
    // Projektregel: keine Textlinks als Bedienelemente.
    setFetchReady(TASKS);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    const link = screen.getAllByRole('link', {
      name: /Anfrage bearbeiten/,
    })[0];
    expect(link.className).toContain('border-rahmen-ui');
  });

  it('zeigt den Erklärtext zu überfälligen Rechnungen genau EINMAL', async () => {
    setFetchReady({
      ...TASKS,
      tasks: [
        OVERDUE_TASK,
        { ...OVERDUE_TASK, invoiceId: 'r2', title: 'Rechnung 2026-015 überfällig · 10,00 €' },
        { ...OVERDUE_TASK, invoiceId: 'r3', title: 'Rechnung 2026-016 überfällig · 11,00 €' },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await ready();
    expect(screen.getAllByText(/Der Zahlungseingang wird von Hand vermerkt/)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Zahlung erfassen' })).toHaveLength(3);
  });
});

describe('Heute — Direktaktionen an überfälligen Rechnungen', () => {
  const INVOICE = {
    id: 'r1',
    companyId: COMPANY.id,
    companyName: COMPANY.name,
    invoiceNumber: '2026-014',
    status: 'sent',
    paymentState: 'overdue',
    invoiceDate: '2026-08-01',
    servicePeriodFrom: '2026-08-01',
    servicePeriodUntil: '2026-08-31',
    dueDate: '2026-08-17',
    paymentDate: null,
    paidAmount: null,
    openAmount: '458,15',
    sumNet: '458,15',
    sumTax: '0,00',
    sumGross: '458,15',
    sumGrossCent: 45_815,
    recipientName: 'Solawi Rheintal',
    recipientAddress: 'Weg 1',
    recipientEmail: 'info@solawi.example',
    lines: [],
  };

  function setup() {
    const base = setFetchReady({ ...TASKS, tasks: [OVERDUE_TASK] });
    const wrapped = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes('/api/invoices/r1') && !path.includes('remind')) {
        return new Response(JSON.stringify(INVOICE), { status: 200 });
      }
      return base(input, init);
    });
    vi.stubGlobal('fetch', wrapped);
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);
    return wrapped;
  }

  it('„Zahlung erfassen“ lädt die Rechnung nach und öffnet den Dialog OHNE Seitenwechsel', async () => {
    const called = setup();
    await ready();

    fireEvent.click(screen.getByRole('button', { name: 'Zahlung erfassen' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/2026-014/)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
    expect(
      called.mock.calls.some((c) => String(c[0]).endsWith('/api/invoices/r1')),
    ).toBe(true);
  });

  it('„Zahlungserinnerung senden“ fragt erst nach und schickt nichts vor der Bestätigung', async () => {
    const called = setup();
    await ready();

    fireEvent.click(
      screen.getByRole('button', { name: 'Zahlungserinnerung senden' }),
    );

    const dialog = await screen.findByRole('dialog');
    // Empfänger und OFFENER Betrag stehen im Bestätigungsdialog.
    expect(within(dialog).getByText('info@solawi.example')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
    expect(
      called.mock.calls.some((c) => String(c[0]).includes('remind')),
    ).toBe(false);
  });

  it('meldet einen Ladefehler der Rechnung, statt still nichts zu tun', async () => {
    const base = setFetchReady({ ...TASKS, tasks: [OVERDUE_TASK] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/api/invoices/r1')
          ? new Response(
              JSON.stringify({ error: { code: 'HTTP_500', message: 'Kaputt.' } }),
              { status: 500 },
            )
          : base(input, init),
      ),
    );
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);
    await ready();

    fireEvent.click(screen.getByRole('button', { name: 'Zahlung erfassen' }));
    expect(await screen.findByText('Kaputt.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Heute — Registrierung und Pausierung', () => {
  const base = {
    dueAt: '2026-08-30',
    urgency: 'medium',
    action: { kind: 'company_open', label: 'Organisation öffnen', target: `/companies/${COMPANY.id}` },
    company: COMPANY,
  };

  it('führt „Registrierung prüfen" per Knopf auf die Detailseite, ohne Tabelle auf „Heute"', async () => {
    setFetchReady({
      ...TASKS,
      tasks: [
        {
          ...base,
          kind: 'registration_review',
          subscriptionId: 'sub-77',
          title: 'Registrierung prüfen: Solawi Rheintal (SozioLog)',
          reason: 'Bitte die Buchung freigeben oder ablehnen.',
        },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await screen.findByRole('heading', { name: /^Registrierungen/ });
    const link = screen.getByRole('link', { name: 'Prüfen' });
    expect(link).toHaveAttribute('href', '/registrations/sub-77');
    expect(link.className).toContain('border-rahmen-ui');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Freigeben' })).toBeNull();
  });

  it('führt die Vertragsaufgabe mit „Vertrag prüfen“ in den Reiter „Vertrag“, die Kürzelaufgabe in „Rechnungen“', async () => {
    setFetchReady({
      ...TASKS,
      tasks: [
        { ...base, kind: 'contract_unchecked', company: null, appSlug: 'termind', title: 'Vertrag von Termind nicht geprüft', reason: 'Der Abgleich ruht.' },
        { ...base, kind: 'invoice_prefix_missing', company: null, appSlug: 'termind', title: 'Rechnungskürzel für Termind fehlt', reason: 'Ohne Kürzel keine Rechnung.' },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(await screen.findByRole('heading', { name: /^Apps/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /^Instanzen/ })).toBeNull();
    expect(await screen.findByRole('link', { name: 'Vertrag prüfen' })).toHaveAttribute('href', '/settings/apps/termind?tab=contract');
    expect(screen.getByRole('link', { name: 'App öffnen' })).toHaveAttribute('href', '/settings/apps/termind?tab=invoices');
  });

  it('gibt der Rolle Mitarbeit bei der Vertragsaufgabe nur „App öffnen“ ohne Reiter', async () => {
    setFetchReady(
      { ...TASKS, tasks: [{ ...base, kind: 'contract_unchecked', company: null, appSlug: 'termind', title: 'Vertrag von Termind nicht geprüft', reason: 'Der Abgleich ruht.' }] },
      { accessRole: 'staff' },
    );
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    expect(await screen.findByRole('link', { name: 'App öffnen' })).toHaveAttribute('href', '/settings/apps/termind');
    expect(screen.queryByRole('link', { name: 'Vertrag prüfen' })).toBeNull();
  });

  it('zeigt „pause_failed" mit verständlichem Text und Ziel auf die Instanz', async () => {
    setFetchReady({
      ...TASKS,
      tasks: [
        {
          ...base,
          kind: 'pause_failed',
          title: 'Pausieren von Solawi Rheintal fehlgeschlagen',
          reason: 'Das Abo ist pausiert, die Instanz läuft aber noch.',
        },
      ],
    });
    window.history.pushState({}, '', '/');
    renderWithI18n(<App />);

    await screen.findByRole('heading', { name: /^Instanzen/ });
    expect(screen.getByText('Pausieren von Solawi Rheintal fehlgeschlagen')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Instanz öffnen' })).toHaveAttribute(
      'href',
      `/companies/${COMPANY.id}?tab=instance`,
    );
  });
});
