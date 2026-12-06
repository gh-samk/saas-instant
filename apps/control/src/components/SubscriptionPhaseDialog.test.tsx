import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { ApiError } from '../lib/api-client';
import type { Subscription } from '../lib/api';
import { SubscriptionPhaseDialog } from './SubscriptionPhaseDialog';

expect.extend(matchers);

const fetchPrices = vi.fn();
const updateSubscription = vi.fn();
vi.mock('../lib/api', () => ({
  fetchPrices: (...a: unknown[]) => fetchPrices(...a),
  updateSubscription: (...a: unknown[]) => updateSubscription(...a),
  addNote: vi.fn(),
}));

const SUB = {
  id: 's1',
  companyId: 'o1',
  appSlug: 'termind',
  appName: 'Termind',
  phase: 'trial',
  priceTier: null,
} as Subscription;

function renderDialog(subscription: Subscription = SUB) {
  return render(
    <MemoryRouter>
      <SubscriptionPhaseDialog subscription={subscription} demoEnabled onClose={vi.fn()} onDone={vi.fn()} />
    </MemoryRouter>,
  );
}

async function chooseTarget(phase: string) {
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Neue Phase'), { target: { value: phase } });
  return dialog;
}

describe('SubscriptionPhaseDialog: Preisstufe bei „Zahlend“', () => {
  beforeEach(() => {
    fetchPrices.mockReset().mockResolvedValue({ tiers: [{ key: 'klein', label: 'Klein', archived: false }] });
    updateSubscription.mockReset();
  });

  it('blockiert „Zahlend“ ohne Stufe: es geht kein Aufruf hinaus', async () => {
    renderDialog();
    const dialog = await chooseTarget('paying');
    await within(dialog).findByRole('option', { name: 'Klein' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    expect(await within(dialog).findByText('Bitte eine Preisstufe wählen.')).toBeInTheDocument();
    expect(updateSubscription).not.toHaveBeenCalled();
  });

  it('sendet Phase und gewählte Stufe in einem Aufruf', async () => {
    updateSubscription.mockResolvedValue({ ...SUB, phase: 'paying' });
    renderDialog();
    const dialog = await chooseTarget('paying');
    await within(dialog).findByRole('option', { name: 'Klein' });
    fireEvent.change(within(dialog).getByLabelText(/Preisstufe/), { target: { value: 'klein' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    await waitFor(() => expect(updateSubscription).toHaveBeenCalledWith('s1', { phase: 'paying', priceTier: 'klein' }));
    expect(fetchPrices).toHaveBeenCalledWith('termind');
  });

  it('zeigt ohne Stufen der App den Hinweis mit Button und sperrt das Absenden', async () => {
    fetchPrices.mockResolvedValue({ tiers: [] });
    renderDialog();
    const dialog = await chooseTarget('paying');
    expect(await within(dialog).findByText(/noch keine Preisstufen angelegt/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Zu den Preisen der App' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Phase wechseln' })).toBeDisabled();
  });

  it('zeigt price_tier_required auf Deutsch statt des Serversatzes', async () => {
    updateSubscription.mockRejectedValue(
      new ApiError({ code: 'price_tier_required', message: 'price tier required' }, 422),
    );
    renderDialog();
    const dialog = await chooseTarget('paying');
    await within(dialog).findByRole('option', { name: 'Klein' });
    fireEvent.change(within(dialog).getByLabelText(/Preisstufe/), { target: { value: 'klein' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    const alert = await within(dialog).findByText(/Preisstufe nötig/);
    expect(alert).toHaveTextContent('Bitte wähle eine Preisstufe der App.');
    expect(screen.queryByText('price tier required')).toBeNull();
  });

  it('verlangt bei einer anderen Zielphase keine Stufe', async () => {
    updateSubscription.mockResolvedValue({ ...SUB, phase: 'exempt' });
    renderDialog();
    const dialog = await chooseTarget('exempt');
    expect(within(dialog).queryByLabelText(/Preisstufe/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    await waitFor(() => expect(updateSubscription).toHaveBeenCalledWith('s1', { phase: 'exempt' }));
    expect(fetchPrices).not.toHaveBeenCalled();
  });

  it('verlangt bei archivierter Stufe eine aktive und sagt warum', async () => {
    updateSubscription.mockResolvedValue({ ...SUB, phase: 'paying' });
    renderDialog({ ...SUB, priceTier: 'alt', priceTierActive: false });
    const dialog = await chooseTarget('paying');
    expect(within(dialog).getByText('Die bisherige Stufe ist archiviert. Bitte eine aktive Stufe wählen.')).toBeInTheDocument();
    await within(dialog).findByRole('option', { name: 'Klein' });
    fireEvent.change(within(dialog).getByLabelText(/Preisstufe/), { target: { value: 'klein' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    await waitFor(() => expect(updateSubscription).toHaveBeenCalledWith('s1', { phase: 'paying', priceTier: 'klein' }));
  });

  it('bietet „Pausiert“ nicht als Ziel an', async () => {
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('option', { name: 'Pausiert' })).toBeNull();
    expect(within(dialog).getByRole('option', { name: 'Zahlend' })).toBeEnabled();
  });

  it('sperrt bei einem pausierten Abo „Zahlend“, erklärt es und lässt andere Ziele zu', async () => {
    updateSubscription.mockResolvedValue({ ...SUB, phase: 'ended' });
    renderDialog({ ...SUB, phase: 'paused', priceTier: 'klein', priceTierActive: true });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('option').map((o) => o.textContent)).toEqual(['Pausiert', 'Beitragsbefreit', 'Archiviert']);
    // Die aktuelle Phase ist kein wählbares Ziel; Absenden bleibt gesperrt, bis ein anderes gewählt ist.
    expect(within(dialog).getByRole('option', { name: 'Pausiert' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Phase wechseln' })).toBeDisabled();
    expect(
      within(dialog).getByText('Die Pause endet automatisch, sobald die überfällige Rechnung bezahlt ist. Zahlung unter Rechnungen erfassen.'),
    ).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Neue Phase'), { target: { value: 'ended' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abo archivieren' }));
    await waitFor(() => expect(updateSubscription).toHaveBeenCalledWith('s1', { phase: 'ended' }));
  });

  it('zeigt phase_transition_invalid auf Deutsch', async () => {
    updateSubscription.mockRejectedValue(new ApiError({ code: 'phase_transition_invalid', message: 'invalid' }, 422));
    renderDialog({ ...SUB, priceTier: 'klein', priceTierActive: true });
    const dialog = await chooseTarget('exempt');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    expect(await within(dialog).findByText(/Phasenwechsel gibt es nicht von Hand/)).toBeInTheDocument();
  });

  it('verlangt keine Stufe bei aktiver Stufe oder abweichendem Betrag', async () => {
    const { unmount } = renderDialog({ ...SUB, priceTier: 'klein', priceTierActive: true });
    let dialog = await chooseTarget('paying');
    expect(within(dialog).queryByLabelText(/Preisstufe/)).toBeNull();
    unmount();
    renderDialog({ ...SUB, priceTier: null, customAmountSet: true });
    dialog = await chooseTarget('paying');
    expect(within(dialog).queryByLabelText(/Preisstufe/)).toBeNull();
  });

  it('ist zugänglich', async () => {
    renderDialog();
    const dialog = await chooseTarget('paying');
    await within(dialog).findByRole('option', { name: 'Klein' });
    expect(await axe(dialog)).toHaveNoViolations();
  });
});
