import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import type { AppSettings } from '../lib/api';
import { SubscriptionAddDialog } from './SubscriptionAddDialog';

const fetchPrices = vi.fn();
vi.mock('../lib/api', () => ({
  fetchPrices: (...a: unknown[]) => fetchPrices(...a),
  createSubscription: vi.fn(),
  updateSubscription: vi.fn(),
}));

const app = (slug: string, name: string) => ({ slug, name, demoEnabled: true, trialDays: 14 }) as AppSettings;
const TIER = { key: 'klein', label: 'Klein', archived: false };

function renderDialog() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="/"
          element={
            <SubscriptionAddDialog
              companyId="o1"
              apps={[app('termind', 'Termind'), app('kursbuch', 'Kursbuch')]}
              onClose={vi.fn()}
              onDone={vi.fn()}
            />
          }
        />
        <Route path="/settings/apps/:slug" element={<p>App-Seite</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SubscriptionAddDialog: Preisstufen je App', () => {
  beforeEach(() => {
    fetchPrices.mockReset().mockImplementation((slug: string) =>
      Promise.resolve({ tiers: slug === 'termind' ? [TIER] : [] }),
    );
  });

  it('lädt die Stufen der gewählten App neu und setzt die Wahl zurück', async () => {
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(fetchPrices).toHaveBeenCalledWith('termind'));
    fireEvent.click(within(dialog).getByRole('radio', { name: /Zahlend/ }));
    const select = await within(dialog).findByLabelText('Preisstufe');
    await within(dialog).findByRole('option', { name: 'Klein' });
    fireEvent.change(select, { target: { value: 'klein' } });
    expect(select).toHaveValue('klein');
    fireEvent.change(within(dialog).getByLabelText('App'), { target: { value: 'kursbuch' } });
    await waitFor(() => expect(fetchPrices).toHaveBeenCalledWith('kursbuch'));
    expect(select).toHaveValue('');
    expect(within(dialog).queryByRole('option', { name: 'Klein' })).toBeNull();
  });

  it('weist bei einer App ohne Stufen darauf hin und führt zu deren Preisen', async () => {
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Zahlend/ }));
    fireEvent.change(within(dialog).getByLabelText('App'), { target: { value: 'kursbuch' } });
    expect(await within(dialog).findByText(/Für diese App sind noch keine Preisstufen angelegt/)).toBeInTheDocument();
    // Ohne Stufe lässt sich „Zahlend“ nicht abschicken.
    expect(within(dialog).getByRole('button', { name: 'Abo anlegen' })).toBeDisabled();
    expect(within(dialog).getByLabelText('Preisstufe')).toHaveAccessibleDescription(/noch keine Preisstufen/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Zu den Preisen der App' }));
    expect(await screen.findByText('App-Seite')).toBeInTheDocument();
  });

  it('meldet einen Ladefehler der Stufen sichtbar', async () => {
    fetchPrices.mockRejectedValue(new Error('x'));
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Zahlend/ }));
    expect(await within(dialog).findByText('Die Preisstufen der App konnten nicht geladen werden.')).toBeInTheDocument();
  });
});
