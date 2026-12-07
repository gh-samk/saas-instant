import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { ApiError } from '../lib/api-client';
import type { AppSettings } from '../lib/api';
import { AppFlowTab } from './AppFlowTab';

const saveAppSettings = vi.fn();
vi.mock('../lib/api', () => ({
  saveAppSettings: (...a: unknown[]) => saveAppSettings(...a),
}));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ reload: vi.fn().mockResolvedValue(undefined), state: { totpSetUp: false } }),
}));

const APP = { id: 'a1', slug: 'termind', name: 'Termind', demoEnabled: true, trialDays: 30 } as AppSettings;

describe('AppFlowTab', () => {
  beforeEach(() => saveAppSettings.mockReset());

  it('reicht den Nachweis des zweiten Faktors an saveAppSettings durch', async () => {
    saveAppSettings.mockRejectedValueOnce(new ApiError({ code: 'login_failed', message: 'Nachweis nötig' }, 401));
    render(
      <ToastProvider>
        <AppFlowTab app={APP} totpPossible={false} onSaved={vi.fn()} />
      </ToastProvider>,
    );
    fireEvent.change(screen.getByLabelText('Testphase in Tagen'), { target: { value: '21' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    fireEvent.change(await screen.findByLabelText('Aktuelles Passwort'), { target: { value: 'pw' } });
    saveAppSettings.mockResolvedValueOnce({ ...APP, trialDays: 21 });
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    await waitFor(() =>
      expect(saveAppSettings).toHaveBeenLastCalledWith(
        'termind',
        { demoEnabled: true, trialDays: 21 },
        { currentPassword: 'pw' },
      ),
    );
  });
});
