import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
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

const ENTRY = {
  id: 'm1',
  createdAt: '2026-12-05T08:00:00.000Z',
  sentAt: null,
  recipient: 'kunde@example.org',
  subject: 'Deine Instanz startet',
  status: 'failed',
  errorClass: 'verbindung',
  errorCount: 3,
  company: { id: 'c1', name: 'Solawi Rheintal' },
  app: { id: 'a1', slug: 'soziolog', name: 'SozioLog' },
};

function arrange(options: { total?: number; detail?: () => Response; accessRole?: 'admin' | 'staff' } = {}) {
  const called = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.includes('/api/auth/csrf')) return new Response(JSON.stringify({ csrfToken: 'abc' }), { status: 200 });
    if (path.includes('/api/auth/me')) {
      return new Response(JSON.stringify({ ...STATE, accessRole: options.accessRole }), { status: 200 });
    }
    if (path.includes('/api/settings/apps')) {
      return new Response(
        JSON.stringify([
          { id: 'a1', slug: 'soziolog', name: 'SozioLog' },
          { id: 'a2', slug: 'termind', name: 'Termind' },
        ]),
        { status: 200 },
      );
    }
    if (path.includes('/api/mail-log/m1')) {
      return (
        options.detail?.() ??
        new Response(JSON.stringify({ ...ENTRY, text: 'Hallo <b>Welt</b>\nLink: https://x.example/***' }), {
          status: 200,
        })
      );
    }
    if (path.includes('/api/mail-log')) {
      return new Response(
        JSON.stringify({ entries: [ENTRY], total: options.total ?? 1, page: 1, perPage: 25 }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 200 });
  });
  vi.stubGlobal('fetch', called);
  return called;
}

function open() {
  window.history.pushState({}, '', '/broadcast/mail-log');
  return renderWithI18n(<App />);
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

describe('Mail-Protokoll', () => {
  it('liegt als Reiter im Bereich Mitteilungen und listet die Systemmails', async () => {
    arrange();
    const { container } = open();

    const row = await screen.findByText('Deine Instanz startet');
    expect(row).toBeInTheDocument();
    expect(screen.getByText('kunde@example.org')).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('Fehlgeschlagen')).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Bereiche der Mitteilungen' });
    expect(within(nav).getByRole('link', { name: 'Mail-Protokoll' })).toHaveAttribute('aria-current', 'page');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('bietet im App-Filter alle Apps mit ihrer Kennung an, auch ohne Mail', async () => {
    const called = arrange();
    open();

    await screen.findByText('Deine Instanz startet');
    const select = screen.getByLabelText('App');
    expect(within(select).getByRole('option', { name: 'Termind' })).toHaveValue('a2');
    fireEvent.change(select, { target: { value: 'a2' } });
    await waitFor(() => expect(called.mock.calls.some(([u]) => String(u).includes('appId=a2'))).toBe(true));
  });

  it('zeigt der Rolle Mitarbeit weder Reiter noch Daten, sondern eine verständliche Meldung', async () => {
    const called = arrange({ accessRole: 'staff' });
    open();

    expect(await screen.findByRole('alert')).toHaveTextContent('nur für Administratoren');
    const nav = screen.getByRole('navigation', { name: 'Bereiche der Mitteilungen' });
    expect(within(nav).queryByRole('link', { name: 'Mail-Protokoll' })).toBeNull();
    expect(called.mock.calls.some(([u]) => String(u).includes('/api/mail-log'))).toBe(false);
  });

  it('reicht Status und Seite an den Server weiter', async () => {
    const called = arrange({ total: 60 });
    open();

    await screen.findByText('Deine Instanz startet');
    fireEvent.click(screen.getByRole('button', { name: 'Wartet' }));
    await waitFor(() =>
      expect(called.mock.calls.some(([u]) => String(u).includes('status=pending'))).toBe(true),
    );

    await screen.findByText('Seite 1 von 3');
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    await waitFor(() => expect(called.mock.calls.some(([u]) => String(u).includes('page=2'))).toBe(true));
  });

  it('zeigt den Wortlaut nur als Text, nie als HTML', async () => {
    arrange();
    open();

    fireEvent.click(await screen.findByRole('button', { name: /Wortlaut ansehen: Deine Instanz startet/ }));

    const dialog = within(await screen.findByRole('dialog'));
    const text = await dialog.findByText(/Hallo <b>Welt<\/b>/);
    expect(text.tagName).toBe('PRE');
    expect(text.querySelector('b')).toBeNull();
    expect(dialog.getByText('Fehlerklasse verbindung, 3 Fehlversuche')).toBeInTheDocument();
  });

  it('meldet einen Ladefehler mit zweitem Versuch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path.includes('/api/auth/csrf')) return new Response(JSON.stringify({ csrfToken: 'abc' }), { status: 200 });
        if (path.includes('/api/auth/me')) return new Response(JSON.stringify(STATE), { status: 200 });
        if (path.includes('/api/settings/apps')) return new Response('[]', { status: 200 });
        if (path.includes('/api/mail-log')) {
          return new Response(JSON.stringify({ error: { code: 'HTTP_500', message: 'Das Protokoll ist gerade nicht erreichbar.' } }), {
            status: 500,
          });
        }
        return new Response('{}', { status: 200 });
      }),
    );
    open();

    expect(await screen.findByRole('alert')).toHaveTextContent('Das Protokoll ist gerade nicht erreichbar.');
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });
});
