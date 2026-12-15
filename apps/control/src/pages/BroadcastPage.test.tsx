import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import App from '../App';
import { renderWithI18n } from '../test-support/render-with-i18n';

/**
 * Mitteilungen je App.
 *
 * Geprüft wird, was die Seite ausmacht: Es gibt kein Empfängerfeld, die Vorschau nennt die Zahl, versendet wird nur der
 * zuletzt angesehene Stand, und der Versand verlangt das Wort und den zweiten Faktor.
 */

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

const APPS = [
  { id: 'a1', slug: 'termind', name: 'Termind', demoEnabled: true, trialDays: 14, iconUrl: null, subscriptionCount: 3, subscriptionsByPhase: {} },
  { id: 'a2', slug: 'solawi', name: 'Solawi', demoEnabled: true, trialDays: 14, iconUrl: null, subscriptionCount: 1, subscriptionsByPhase: {} },
];

function preview(count: number) {
  return {
    count,
    subject: 'Wartung am Sonntag',
    text: 'Am Sonntag gibt es eine Wartung.\n\nDu bekommst diese Mitteilung, weil deine Organisation Termind nutzt.',
    html: '<html><body><p>Am Sonntag gibt es eine Wartung.</p></body></html>',
    previewToken: '1.' + 'a'.repeat(64),
  };
}

function mockFetch(options: { count?: number; appsFail?: boolean; sendNeedsEvidence?: boolean; already?: boolean } = {}) {
  const called = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path.includes('/api/auth/csrf')) return new Response(JSON.stringify({ csrfToken: 'abc' }), { status: 200 });
    if (path.includes('/api/auth/me')) return new Response(JSON.stringify(STATE), { status: 200 });
    if (path.includes('/api/settings/apps')) {
      return options.appsFail === true
        ? new Response(JSON.stringify({ error: { code: 'x', message: 'kaputt' } }), { status: 500 })
        : new Response(JSON.stringify(APPS), { status: 200 });
    }
    if (path.endsWith('/api/broadcast/notices/preview') && method === 'POST') {
      return new Response(JSON.stringify(preview(options.count ?? 4)), { status: 200 });
    }
    if (path.endsWith('/api/broadcast/notices/send') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (options.sendNeedsEvidence === true && body['currentPassword'] === undefined) {
        return new Response(JSON.stringify({ error: { code: 'login_failed', message: 'Nachweis nötig' } }), { status: 401 });
      }
      // Das Absenden trägt das Vorschau-Token; den Versandschlüssel leitet der Server daraus ab.
      expect(body['previewToken']).toBe('1.' + 'a'.repeat(64));
      return new Response(JSON.stringify({ enqueued: options.count ?? 4, alreadyEnqueued: options.already === true }), { status: 201 });
    }
    return new Response('{}', { status: 200 });
  });
  vi.stubGlobal('fetch', called);
  return called;
}

function openPage() {
  window.history.pushState({}, '', '/broadcast');
  renderWithI18n(<App />);
}

async function fill(subject = 'Wartung am Sonntag', text = 'Am Sonntag gibt es eine Wartung.') {
  await screen.findByRole('option', { name: 'Termind' });
  fireEvent.change(screen.getByLabelText('App'), { target: { value: 'termind' } });
  fireEvent.change(screen.getByLabelText('Betreff'), { target: { value: subject } });
  fireEvent.change(screen.getByLabelText('Text'), { target: { value: text } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

describe('Mitteilungen je App', () => {
  it('zeigt App, Betreff und Text — aber kein Empfänger- und kein Adressfeld', async () => {
    mockFetch();
    openPage();

    await fill();
    expect(screen.getByRole('heading', { name: 'Mitteilungen' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/Empfänger|Adresse|E-Mail/i)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('hat zwei Reiter: Mitteilungen und Mail-Protokoll', async () => {
    mockFetch();
    openPage();

    const nav = await screen.findByRole('navigation', { name: 'Bereiche der Mitteilungen' });
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Mitteilungen', 'Mail-Protokoll']);
    expect(within(nav).getByRole('link', { name: 'Mitteilungen' })).toHaveAttribute('aria-current', 'page');
  });

  it('sperrt die Vorschau, bis App, Betreff und Text da sind', async () => {
    mockFetch();
    openPage();

    await screen.findByRole('option', { name: 'Termind' });
    expect(screen.getByRole('button', { name: 'Vorschau' })).toBeDisabled();
    await fill();
    expect(screen.getByRole('button', { name: 'Vorschau' })).toBeEnabled();
  });

  it('nennt in der Vorschau die Empfängerzahl und zeigt die Mail im Rahmen', async () => {
    const called = mockFetch({ count: 4 });
    openPage();

    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vorschau' }));

    expect(await screen.findByText('Die Mitteilung ginge an 4 Organisationen.')).toBeInTheDocument();
    const frame = document.querySelector('iframe');
    expect(frame).not.toBeNull();
    // Nie ausführbar: der Rahmen ist abgeschottet (leeres sandbox-Attribut).
    expect(frame?.getAttribute('sandbox')).toBe('');
    const sent = called.mock.calls.find(([u]) => String(u).endsWith('/notices/preview'));
    expect(JSON.parse(String((sent?.[1] as RequestInit).body))).toEqual({
      appSlug: 'termind',
      subject: 'Wartung am Sonntag',
      text: 'Am Sonntag gibt es eine Wartung.',
    });
  });

  it('sagt bei null Empfängern, dass es nichts zu versenden gibt, und sperrt den Versand', async () => {
    mockFetch({ count: 0 });
    openPage();

    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vorschau' }));

    expect(await screen.findByText(/Es gibt nichts zu versenden/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mitteilung versenden …' })).toBeDisabled();
  });

  it('gilt die Vorschau nach einer Änderung als überholt und verlangt eine neue', async () => {
    mockFetch();
    openPage();

    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await screen.findByRole('button', { name: 'Mitteilung versenden …' });

    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Ein anderer Text.' } });
    expect(screen.queryByRole('button', { name: 'Mitteilung versenden …' })).toBeNull();
    expect(screen.getByText(/gehört zu einem früheren Stand/)).toBeInTheDocument();
  });

  it('verlangt zum Versand das Wort „versenden" und stellt dann ein', async () => {
    const called = mockFetch({ count: 4 });
    openPage();

    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mitteilung versenden …' }));

    const dialog = await screen.findByRole('dialog', { name: 'Mitteilung versenden' });
    const submit = within(dialog).getByRole('button', { name: 'Mitteilung endgültig versenden' });
    expect(submit).toBeDisabled();
    expect(within(dialog).getByText('Termind')).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Zur Bestätigung/), { target: { value: 'falsch' } });
    expect(submit).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Zur Bestätigung/), { target: { value: 'versenden' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    expect(await screen.findByText(/4 Mails stehen in der Warteschlange/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Zum Mail-Protokoll' })).toHaveAttribute('href', '/broadcast/mail-log');
    const send = called.mock.calls.find(([u]) => String(u).endsWith('/notices/send'));
    // Das Bestätigungswort geht nicht mit: Der Server lehnt unbekannte Felder ab.
    expect(JSON.parse(String((send?.[1] as RequestInit).body))).toEqual({
      appSlug: 'termind',
      subject: 'Wartung am Sonntag',
      text: 'Am Sonntag gibt es eine Wartung.',
      previewToken: '1.' + 'a'.repeat(64),
    });
  });

  it('sagt bei einer bereits eingestellten Mitteilung, dass nicht erneut versendet wird', async () => {
    mockFetch({ already: true });
    openPage();

    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mitteilung versenden …' }));
    const dialog = await screen.findByRole('dialog', { name: 'Mitteilung versenden' });
    fireEvent.change(within(dialog).getByLabelText(/Zur Bestätigung/), { target: { value: 'versenden' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mitteilung endgültig versenden' }));

    expect(await screen.findByText(/Diese Mitteilung ist bereits eingestellt, sie wird nicht erneut versendet\./)).toBeInTheDocument();
  });

  it('fragt den zweiten Faktor ab, wenn der Server ihn verlangt, und stellt nichts ohne ihn ein', async () => {
    mockFetch({ sendNeedsEvidence: true });
    openPage();

    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mitteilung versenden …' }));
    const dialog = await screen.findByRole('dialog', { name: 'Mitteilung versenden' });
    fireEvent.change(within(dialog).getByLabelText(/Zur Bestätigung/), { target: { value: 'versenden' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mitteilung endgültig versenden' }));

    await waitFor(() => expect(screen.getAllByRole('dialog').length).toBeGreaterThan(1));
    expect(screen.queryByText(/stehen in der Warteschlange/)).toBeNull();
  });

  it('meldet einen Ladefehler der Apps sichtbar und bietet einen zweiten Versuch an', async () => {
    mockFetch({ appsFail: true });
    openPage();

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });
});

describe('Die entfernten Adressen', () => {
  it.each(['/consents', '/newsletter-block', '/broadcast/consents', '/broadcast/blocklist'])('%s zeigt keine Einwilligungs- oder Sperrseite mehr', async (path) => {
    mockFetch();
    window.history.pushState({}, '', path);
    renderWithI18n(<App />);

    await screen.findByRole('navigation', { name: 'Hauptnavigation' });
    expect(screen.queryByRole('heading', { name: /Einwilligungen|Sperrliste/ })).toBeNull();
  });
});
