import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { ApiError } from '../lib/api-client';
import type { AppSettings } from '../lib/api';
import { AppUpdatesTab } from './AppUpdatesTab';

expect.extend(matchers);

const checkAppVersions = vi.fn();
const fetchAppSettings = vi.fn();
const saveAppSettings = vi.fn();
vi.mock('../lib/api', () => ({
  checkAppVersions: (...a: unknown[]) => checkAppVersions(...a),
  fetchAppSettings: (...a: unknown[]) => fetchAppSettings(...a),
  saveAppSettings: (...a: unknown[]) => saveAppSettings(...a),
}));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ reload: vi.fn().mockResolvedValue(undefined), state: { totpSetUp: false } }),
}));

const APP = {
  id: 'a1', slug: 'termind', name: 'Termind', autoUpdate: false, latestVersion: 'v1.3.0',
  latestVersionCheckedAt: '2026-12-05T04:00:00.000Z', outdatedInstances: 1,
} as AppSettings;

function show(onSaved = vi.fn()) {
  return render(
    <ToastProvider>
      <AppUpdatesTab app={APP} totpPossible={false} onSaved={onSaved} />
    </ToastProvider>,
  );
}

describe('AppUpdatesTab', () => {
  beforeEach(() => {
    checkAppVersions.mockReset();
    fetchAppSettings.mockReset();
    saveAppSettings.mockReset();
  });

  it('zeigt Version, Prüfdatum und Zahl der veralteten Instanzen', async () => {
    const { container } = show();
    expect(screen.getByText('v1.3.0')).toBeInTheDocument();
    expect(screen.getByText('05.12.2026')).toBeInTheDocument();
    expect(screen.getByText('1 Instanz')).toBeInTheDocument();
    expect(screen.queryByText(/CONTROL_AUTO_UPDATE_ENABLED/)).not.toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('meldet, wenn „Jetzt prüfen“ scheitert', async () => {
    checkAppVersions.mockRejectedValue(new Error('x'));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt prüfen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Die Versionen ließen sich nicht ermitteln.');
  });

  it('fragt beim Schalter nach dem zweiten Faktor und sendet den Nachweis mit', async () => {
    saveAppSettings.mockRejectedValueOnce(new ApiError({ code: 'login_failed', message: 'Nachweis nötig' }, 401));
    const onSaved = vi.fn();
    show(onSaved);
    fireEvent.click(screen.getByRole('switch', { name: 'Automatisch nachts aktualisieren' }));
    fireEvent.change(await screen.findByLabelText('Aktuelles Passwort'), { target: { value: 'pw' } });
    saveAppSettings.mockResolvedValueOnce({ ...APP, autoUpdate: true });
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    await waitFor(() =>
      expect(saveAppSettings).toHaveBeenLastCalledWith('termind', { autoUpdate: true }, { currentPassword: 'pw' }),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ ...APP, autoUpdate: true }));
  });
});
