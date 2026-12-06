import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import App from '../App';
import { renderWithI18n } from '../test-support/render-with-i18n';

expect.extend(matchers);

const STATE = {
  user: { id: 'b1', name: 'Testbetreiberin', username: 'test', email: 'test@example.com', role: 'owner' },
  passwordSet: true,
  passkeyCount: 0,
  totpSetUp: true,
  emailCodeSetUp: true,
  loginCodeEmail: 'test@example.com',
  setUpFactors: ['totp'],
  openRecoveryCodes: 8,
};

const ID = '11111111-1111-4111-8111-111111111111';
const COMPANY = {
  id: ID,
  name: 'Kreisverband Sozialwerk',
  contactName: 'Dr. Schmidt',
  contactEmail: 'schmidt@example.org',
  contactPhone: '0521 555 0142',
  street: 'Hermann-Löns-Straße',
  houseNumber: '27a',
  postalCode: '32756',
  city: 'Detmold',
  vatId: 'DE298374651',
  status: 'inquiry',
  subscriptions: [],
};
const DETAIL = {
  subscriptionId: 's1',
  companyId: ID,
  appId: 'a1',
  appSlug: 'soziolog',
  message: 'Bitte <b>schnell</b> freigeben.',
  terms: { version: '2026-11', wording: 'Wir stimmen den AGB zu.', acceptedAt: '2026-12-04T10:00:00.000Z' },
  paidTerms: { accepted: ['AGB', 'AVV'], acceptedAt: '2026-12-04T11:00:00.000Z' },
};
const SUB = {
  id: 's1',
  companyId: ID,
  appName: 'SozioLog',
  appSlug: 'soziolog',
  phase: 'inquiry',
  priceTier: 'Mittel',
  paymentInterval: 'yearly',
  awaitingApproval: true,
  createdAt: '2026-12-04T10:00:00.000Z',
};

const TIERS = [
  { key: 'Mittel', label: 'Mittel', archived: false },
  { key: 'Klein', label: 'Klein', archived: false },
];

function arrange(options: { tiers?: unknown[]; subs?: unknown[]; decision?: () => Response; detail?: Response; accessRole?: 'admin' | 'staff' } = {}) {
  const called = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    void init;
    if (path.includes('/api/auth/csrf')) return new Response(JSON.stringify({ csrfToken: 'abc' }), { status: 200 });
    if (path.includes('/api/auth/me')) {
      return new Response(JSON.stringify({ ...STATE, accessRole: options.accessRole }), { status: 200 });
    }
    if (path.includes('/api/registrations/s1')) {
      return options.detail ?? new Response(JSON.stringify(DETAIL), { status: 200 });
    }
    if (path.includes('/api/settings/prices')) return new Response(JSON.stringify({ tiers: options.tiers ?? TIERS }), { status: 200 });
    if (path.includes('/api/settings/apps')) return new Response('[]', { status: 200 });
    if (path.includes('/subscriptions/s1/')) return (options.decision ?? (() => new Response('{}', { status: 200 })))();
    if (path.includes('/subscriptions')) return new Response(JSON.stringify(options.subs ?? [SUB]), { status: 200 });
    if (path.endsWith(`/api/companies/${ID}`)) return new Response(JSON.stringify(COMPANY), { status: 200 });
    return new Response('{}', { status: 200 });
  });
  vi.stubGlobal('fetch', called);
  return called;
}

function open() {
  window.history.pushState({}, '', '/registrations/s1');
  return renderWithI18n(<App />);
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

describe('Registrierung prüfen', () => {
  it('zeigt die Angaben aus der Registrierung und ist zugänglich', async () => {
    arrange();
    const { container } = open();

    await screen.findByText('Registrierung für SozioLog');
    expect(screen.getByText('Kreisverband Sozialwerk')).toBeInTheDocument();
    expect(screen.getByText('schmidt@example.org')).toBeInTheDocument();
    expect(screen.getByText('Hermann-Löns-Straße 27a, 32756 Detmold')).toBeInTheDocument();
    expect(screen.getByText('DE298374651')).toBeInTheDocument();
    expect(screen.getByText('jährlich')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('zeigt Nachricht nur als Text und den Zustimmungsnachweis mit aufklappbarem Wortlaut', async () => {
    arrange();
    open();

    const message = await screen.findByText('Bitte <b>schnell</b> freigeben.');
    expect(message.querySelector('b')).toBeNull();
    expect(screen.getByText(/AGB-Stand 2026-11, zugestimmt am 04.12.2026/)).toBeInTheDocument();
    expect(screen.getByText(/AGB, AVV/)).toBeInTheDocument();
    expect(screen.getByText('Wir stimmen den AGB zu.').closest('details')).not.toHaveAttribute('open');
  });

  it('zeigt der Rolle Mitarbeit einen Hinweis statt der Entscheidungsknöpfe', async () => {
    const called = arrange({ accessRole: 'staff' });
    open();

    expect(await screen.findByRole('alert')).toHaveTextContent('nur Administratoren');
    expect(screen.queryByRole('button', { name: 'Freigeben' })).toBeNull();
    expect(called.mock.calls.some(([u]) => String(u).includes('/api/registrations/'))).toBe(false);
  });

  it('meldet, wenn die Registrierung nicht geladen werden kann', async () => {
    arrange({
      detail: new Response(JSON.stringify({ error: { code: 'HTTP_404', message: 'Abo nicht gefunden.' } }), { status: 404 }),
    });
    open();

    expect(await screen.findByText('Abo nicht gefunden.')).toBeInTheDocument();
  });

  it('gibt frei, meldet es und führt per Knopf zurück zu „Heute"', async () => {
    const called = arrange();
    open();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Freigeben' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));

    expect(await screen.findByText(/Registrierung für SozioLog freigegeben/)).toBeInTheDocument();
    const post = called.mock.calls.find(([url]) => String(url).includes('/subscriptions/s1/approve'));
    expect(post?.[1]?.method).toBe('POST');
    expect(screen.getByRole('button', { name: 'Zurück zu Heute' })).toBeInTheDocument();
  });

  it('sendet die vorgewählte Stufe mit der Freigabe', async () => {
    const called = arrange();
    open();
    await waitFor(() => expect(screen.getByLabelText(/Preisstufe/)).toHaveValue('Mittel'));
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));
    await screen.findByText(/Registrierung für SozioLog freigegeben/);
    const post = called.mock.calls.find(([url]) => String(url).includes('/subscriptions/s1/approve'));
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ priceTierKey: 'Mittel' });
  });

  it('verlangt ohne Stufe am Abo eine Auswahl vor dem Freigeben', async () => {
    const called = arrange({ subs: [{ ...SUB, priceTier: null }] });
    open();
    const select = await screen.findByLabelText(/Preisstufe/);
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));
    expect(await screen.findByText('Bitte eine Preisstufe wählen.')).toBeInTheDocument();
    expect(called.mock.calls.some(([url]) => String(url).includes('/approve'))).toBe(false);
    fireEvent.change(select, { target: { value: 'Klein' } });
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));
    await screen.findByText(/Registrierung für SozioLog freigegeben/);
  });

  it('wählt eine archivierte Stufe nicht vor und sagt es', async () => {
    arrange({ subs: [{ ...SUB, priceTier: 'Alt' }] });
    open();
    expect(await screen.findByText(/bisherige Stufe ist archiviert/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Preisstufe/)).toHaveValue('');
  });

  it('sperrt das Freigeben ohne Stufen der App und weist auf deren Preise', async () => {
    arrange({ tiers: [], subs: [{ ...SUB, priceTier: null }] });
    const { container } = open();
    expect(await screen.findByText(/noch keine Preisstufen angelegt/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Freigeben' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Zu den Preisen der App' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('zeigt den Fehler price_tier_required auf Deutsch', async () => {
    arrange({
      decision: () =>
        new Response(JSON.stringify({ error: { code: 'price_tier_required', message: 'price tier required' } }), {
          status: 422,
        }),
    });
    open();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Freigeben' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));
    expect(await screen.findByText(/Preisstufe nötig/)).toBeInTheDocument();
  });

  it('lehnt erst nach der Bestätigung ab', async () => {
    const called = arrange();
    open();

    fireEvent.click(await screen.findByRole('button', { name: 'Ablehnen' }));
    expect(called.mock.calls.some(([url]) => String(url).includes('/reject'))).toBe(false);
    const reason = await screen.findByLabelText('Begründung (optional)');
    expect(screen.getByText(/0 von 500 Zeichen/)).toBeInTheDocument();
    expect(screen.getByText(/Die Kundschaft sieht die Begründung nicht/)).toBeInTheDocument();
    fireEvent.change(reason, { target: { value: 'x'.repeat(600) } });
    expect(screen.getByText(/500 von 500 Zeichen/)).toBeInTheDocument();
    fireEvent.change(reason, { target: { value: 'Kein Bedarf' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Ablehnen und Absage senden' }));

    await waitFor(() =>
      expect(called.mock.calls.some(([url]) => String(url).includes('/subscriptions/s1/reject'))).toBe(true),
    );
    expect(await screen.findByText(/Registrierung für SozioLog abgelehnt/)).toBeInTheDocument();
    const post = called.mock.calls.find(([url]) => String(url).includes('/subscriptions/s1/reject'));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ reason: 'Kein Bedarf' });
  });

  it('zeigt den Fehler des Servers, wenn die Entscheidung scheitert', async () => {
    arrange({
      decision: () =>
        new Response(JSON.stringify({ error: { code: 'HTTP_500', message: 'Anbieter nicht erreichbar.' } }), {
          status: 500,
        }),
    });
    open();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Freigeben' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));
    expect(await screen.findByText('Anbieter nicht erreichbar.')).toBeInTheDocument();
  });

  it('sagt es, wenn nichts zur Freigabe wartet', async () => {
    arrange({ subs: [{ ...SUB, awaitingApproval: false }] });
    open();

    expect(await screen.findByText('Keine Registrierung wartet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Freigeben' })).toBeNull();
  });
});
