import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import type { AppSettings } from '../lib/api';
import { AppContractTab } from './AppContractTab';

expect.extend(matchers);

const checkAppContract = vi.fn();
const fetchAppSettings = vi.fn();
vi.mock('../lib/api', () => ({
  checkAppContract: (...a: unknown[]) => checkAppContract(...a),
  fetchAppSettings: (...a: unknown[]) => fetchAppSettings(...a),
}));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ reload: vi.fn().mockResolvedValue(undefined), state: { totpSetUp: false } }),
}));

const APP = {
  id: 'a1',
  slug: 'termind',
  name: 'Termind',
  contract: { version: 2, passed: null, checkedAt: null, checks: [] },
} as unknown as AppSettings;

function show(app = APP, onSaved = vi.fn()) {
  return render(
    <ToastProvider>
      <AppContractTab app={app} totpPossible={false} onSaved={onSaved} />
    </ToastProvider>,
  );
}

function fill() {
  fireEvent.change(screen.getByLabelText('Adresse der Probe-Instanz'), { target: { value: 'https://probe.example.com' } });
  fireEvent.change(screen.getByLabelText('Token (ORGANISATION_TOKEN)'), { target: { value: 'token-1234' } });
  fireEvent.change(screen.getByLabelText('Signaturschlüssel (ORGANISATION_SIGNING_KEY)'), { target: { value: 'schluessel-1234' } });
}

describe('AppContractTab', () => {
  beforeEach(() => {
    checkAppContract.mockReset();
    fetchAppSettings.mockReset();
  });

  it('gibt kein Datum aus, wenn der Zeitpunkt der Prüfung fehlt (kein „Invalid Date")', () => {
    for (const passed of [true, false]) {
      const { unmount } = show({ ...APP, contract: { version: 2, passed, checkedAt: null, checks: [] } } as AppSettings);
      expect(screen.getByRole('status')).toHaveTextContent('Zeitpunkt unbekannt');
      expect(screen.getByRole('status')).not.toHaveTextContent(/Invalid|NaN/);
      unmount();
    }
  });

  it('sagt, dass der Abgleich ruht, solange nie geprüft wurde, und hält den Knopf bis zur Eingabe zu', async () => {
    const { container } = show();
    expect(screen.getByRole('status')).toHaveTextContent('Noch nicht geprüft: der Abgleich ruht.');
    expect(screen.getByRole('button', { name: 'Vertrag prüfen' })).toBeDisabled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('listet je Prüfpunkt, was fehlt, nach einem gescheiterten Lauf', async () => {
    const result = {
      passed: false,
      checkedAt: '2026-12-15T10:00:00.000Z',
      checks: [
        { check: 'read', ok: true, detail: 'GET antwortet.' },
        { check: 'schema', ok: true, detail: 'Das Dokument entspricht dem Schema.' },
        { check: 'write', ok: true, detail: 'PUT wird angenommen.' },
        { check: 'signature', ok: false, detail: 'Die Antwort auf PUT trägt keine Kopfzeile x-organisation-signature.' },
      ],
    };
    checkAppContract.mockResolvedValue(result);
    fetchAppSettings.mockResolvedValue([{ ...APP, contract: { version: 2, passed: false, checkedAt: result.checkedAt, checks: result.checks } }]);
    const onSaved = vi.fn();
    show(APP, onSaved);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vertrag prüfen' }));
    await waitFor(() => expect(checkAppContract).toHaveBeenCalledWith('termind', { url: 'https://probe.example.com', token: 'token-1234', signingKey: 'schluessel-1234' }, undefined));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onSaved.mock.calls[0][0].contract.passed).toBe(false);
  });

  it('zeigt das gespeicherte Ergebnis mit dem fehlenden Punkt', () => {
    show({
      ...APP,
      contract: {
        version: 2,
        passed: false,
        checkedAt: '2026-12-15T10:00:00.000Z',
        checks: [{ check: 'signature', ok: false, detail: 'Die Signatur stimmt nicht.' }],
      },
    } as AppSettings);
    expect(screen.getByRole('status')).toHaveTextContent('Nicht bestanden am');
    expect(screen.getByRole('list', { name: 'Ergebnis der Vertragsprüfung' })).toHaveTextContent('Signatur: fehlt – Die Signatur stimmt nicht.');
  });

  it('meldet, wenn die Prüfung selbst scheitert', async () => {
    checkAppContract.mockRejectedValue(new Error('x'));
    show();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Vertrag prüfen' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});
