import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { ApiError } from '../lib/api-client';
import type { InstanceVersion } from '../lib/api';
import { InstanceVersionBar } from './InstanceVersionBar';

expect.extend(matchers);

const updateInstance = vi.fn();
const fetchSubscriptions = vi.fn();
const fetchAppSettings = vi.fn();
vi.mock('../lib/api', () => ({
  updateInstance: (...a: unknown[]) => updateInstance(...a),
  fetchSubscriptions: (...a: unknown[]) => fetchSubscriptions(...a),
  fetchAppSettings: (...a: unknown[]) => fetchAppSettings(...a),
}));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ reload: vi.fn().mockResolvedValue(undefined), state: { totpSetUp: false } }),
}));

const IDLE: InstanceVersion = {
  deployed: 'v1.0.0', latest: 'v1.1.0', updateAvailable: true, state: 'idle', message: null, startedAt: null,
};

function show(version: InstanceVersion = IDLE, onChanged = vi.fn(), app?: string) {
  return render(
    <ToastProvider>
      <InstanceVersionBar
        companyId="c1"
        app={app}
        subscriptionId="s1"
        subdomain="verein"
        version={version}
        totpPossible={false}
        onChanged={onChanged}
      />
    </ToastProvider>,
  );
}

describe('InstanceVersionBar', () => {
  beforeEach(() => {
    updateInstance.mockReset().mockResolvedValue({ state: 'running', version: 'v1.1.0' });
    fetchSubscriptions.mockReset().mockResolvedValue([{ id: 's1', appSlug: 'termind' }]);
    fetchAppSettings.mockReset().mockResolvedValue([{ slug: 'termind', autoUpdate: true }]);
  });

  it('zeigt den Hinweis zur Automatik und ist zugänglich', async () => {
    const { container } = show();
    expect(screen.getByText('Version v1.0.0 → v1.1.0 verfügbar')).toBeInTheDocument();
    expect(await screen.findByText(/Instanz bekommt das Update nachts von selbst/)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('sagt bei ausgeschalteter Automatik, dass der Knopf zu benutzen ist', async () => {
    fetchAppSettings.mockResolvedValue([{ slug: 'termind', autoUpdate: false }]);
    show();
    expect(await screen.findByText(/Aktualisierung ist für diese App aus/)).toBeInTheDocument();
  });

  it('startet erst nach der Bestätigung und reicht die App durch', async () => {
    const onChanged = vi.fn();
    show(IDLE, onChanged, 'termind');
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt updaten' }));
    expect(updateInstance).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Jetzt updaten' }));
    await waitFor(() => expect(updateInstance).toHaveBeenCalledWith('c1', undefined, 'termind'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('verlangt nach einem gescheiterten Update ein Häkchen und schickt die Bestätigung mit', async () => {
    show({ ...IDLE, state: 'failed', message: 'Sicherung vor dem Update: x' });
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt updaten' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Jetzt updaten' });
    expect(confirm).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(confirm);
    await waitFor(() => expect(updateInstance).toHaveBeenCalledWith('c1', undefined, undefined, true));
  });

  it('fragt bei fehlendem Nachweis nach dem zweiten Faktor und wiederholt mit Nachweis', async () => {
    updateInstance.mockRejectedValueOnce(new ApiError({ code: 'login_failed', message: 'Nachweis nötig' }, 401));
    const onChanged = vi.fn();
    show(IDLE, onChanged);
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt updaten' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Jetzt updaten' }));
    const evidence = await screen.findByLabelText('Aktuelles Passwort');
    fireEvent.change(evidence, { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    await waitFor(() => expect(updateInstance).toHaveBeenLastCalledWith('c1', { currentPassword: 'pw' }, undefined));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('zeigt einen 409 als lesbare Meldung', async () => {
    updateInstance.mockRejectedValue(new ApiError({ code: 'update_running', message: 'Für diese Instanz läuft bereits ein Update.' }, 409));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt updaten' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Jetzt updaten' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Für diese Instanz läuft bereits ein Update.');
  });

  it('zeigt bei `running` den Fortschritt ohne Knopf', () => {
    show({ ...IDLE, state: 'running', message: 'Sicherung läuft …' });
    expect(screen.getByText('Das Update läuft')).toBeInTheDocument();
    expect(screen.getByText('Sicherung läuft …')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jetzt updaten' })).not.toBeInTheDocument();
  });

  it('zeigt bei `failed` Grund und Verweis auf die Sicherungen', () => {
    show({ ...IDLE, state: 'failed', message: 'Prüfung fehlgeschlagen' });
    expect(screen.getByRole('alert')).toHaveTextContent('Prüfung fehlgeschlagen');
    expect(screen.getByRole('alert')).toHaveTextContent(/Bereich „Sicherungen“/);
  });

  it('zeigt ohne neuere Version nichts', () => {
    show({ ...IDLE, updateAvailable: false });
    expect(screen.queryByRole('button', { name: 'Jetzt updaten' })).not.toBeInTheDocument();
    expect(screen.queryByText(/verfügbar/)).not.toBeInTheDocument();
  });
});
