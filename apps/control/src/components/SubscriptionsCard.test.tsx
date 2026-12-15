import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { ApiError } from '../lib/api-client';
import type { AppSettings, Subscription } from '../lib/api';
import { SubscriptionsCard } from './SubscriptionsCard';

expect.extend(matchers);

const fetchSubscriptions = vi.fn();
const fetchAppSettings = vi.fn();
const fetchPrices = vi.fn();
const fetchInstances = vi.fn();
const createSubscription = vi.fn();
const updateSubscription = vi.fn();
const extendTrial = vi.fn();
const addNote = vi.fn();
vi.mock('../lib/api', () => ({
  fetchSubscriptions: (...a: unknown[]) => fetchSubscriptions(...a),
  fetchAppSettings: (...a: unknown[]) => fetchAppSettings(...a),
  fetchPrices: (...a: unknown[]) => fetchPrices(...a),
  fetchInstances: (...a: unknown[]) => fetchInstances(...a),
  createSubscription: (...a: unknown[]) => createSubscription(...a),
  updateSubscription: (...a: unknown[]) => updateSubscription(...a),
  extendTrial: (...a: unknown[]) => extendTrial(...a),
  addNote: (...a: unknown[]) => addNote(...a),
}));

const base: Subscription = {
  id: 's1',
  companyId: 'o1',
  appId: 'a1',
  appSlug: 'soziolog',
  appName: 'SozioLog',
  phase: 'paying',
  startedAt: '2026-03-01',
  trialEndsAt: null,
  priceTier: 'mittel',
  priceTierLabel: 'Mittel',
  paymentInterval: 'yearly',
  customAmountSet: false,
  lastPhaseChangeAt: null,
  endedAt: null,
  awaitingApproval: false,
  awaitingConfirmation: false,
  instanceStatus: 'active',
  instanceSubdomain: 'solawi-rheintal',
  instanceDeletedAt: null,
  createdAt: '2026-03-01T00:00:00.000Z',
  updatedAt: '2026-03-01T00:00:00.000Z',
};
const SOZIOLOG: Subscription = base;
const TERMIND: Subscription = {
  ...base,
  id: 's2',
  appSlug: 'termind',
  appName: 'Termind',
  phase: 'trial',
  startedAt: '2026-12-01',
  trialEndsAt: '2026-12-20',
  priceTier: null,
  paymentInterval: null,
  instanceStatus: null,
};
const PAUSED: Subscription = { ...base, id: 's3', appSlug: 'archiv', appName: 'Pausenwerk', phase: 'paused' };

const app = (slug: string, name: string, over: Partial<AppSettings> = {}): AppSettings => ({
  id: `id-${slug}`,
  subscriptionCount: 0,
  subscriptionsByPhase: {},
  slug,
  name,
  demoEnabled: true,
  trialDays: 30,
  iconUrl: null,
  contract: { version: 1, passed: null, checkedAt: null, checks: [] },
  autoUpdate: false,
  latestVersion: null,
  latestVersionCheckedAt: null,
  outdatedInstances: 0,
  inquiry: { method: 'POST', path: '', url: '', keyHeader: 'x-inquiry-key', keySet: false, keyRotatedAt: null },
  ...over,
});
const APPS = [
  app('soziolog', 'SozioLog', { iconUrl: '/api/apps/soziolog/icon' }),
  app('termind', 'Termind'),
  app('archiv', 'Pausenwerk'),
  app('kursbuch', 'Kursbuch', { demoEnabled: false, trialDays: 14 }),
];

function renderCard(onChanged = vi.fn()) {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <SubscriptionsCard companyId="o1" onChanged={onChanged} />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe('SubscriptionsCard', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T12:00:00'));
    fetchSubscriptions.mockReset().mockResolvedValue([SOZIOLOG, TERMIND, PAUSED]);
    fetchAppSettings.mockReset().mockResolvedValue(APPS);
    fetchInstances.mockReset().mockResolvedValue([
      { appSlug: 'soziolog', url: 'https://solawi-rheintal.example.org' },
    ]);
    fetchPrices.mockReset().mockResolvedValue({
      tiers: [
        { key: 'mittel', label: 'Mittel', archived: false },
        { key: 'klein', label: 'Klein', archived: false },
      ],
    });
    createSubscription.mockReset();
    updateSubscription.mockReset();
    extendTrial.mockReset();
    addNote.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => vi.useRealTimers());

  it('zeigt je Abo Icon, Phase als Abzeichen, Testende, Preisstufe und Instanz', async () => {
    const { container } = renderCard();
    expect(await screen.findByRole('img', { name: 'SozioLog' })).toHaveAttribute('src', '/api/apps/soziolog/icon');
    expect(container).toHaveTextContent('Zahlend');
    expect(container).toHaveTextContent('Testphase bis 20.12.2026');
    expect(container).toHaveTextContent('noch 14 Tage');
    expect(container).toHaveTextContent('Pausiert');
    expect(container).toHaveTextContent('Mittel');
    expect(container).toHaveTextContent('Noch keine Instanz');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('zeigt bei der Instanz die Adresse und den Status', async () => {
    renderCard();
    expect(await screen.findByText((_, el) => el?.tagName === 'P' && el.textContent === 'solawi-rheintal.example.org')).toBeInTheDocument();
    expect(screen.getAllByText('Aktiv').length).toBeGreaterThan(0);
  });

  it('zeigt die laufende Version und den Hinweis auf eine neuere', async () => {
    fetchInstances.mockResolvedValue([
      { appSlug: 'soziolog', url: 'https://solawi-rheintal.example.org', deployedVersion: 'v1.0.0', latestVersion: 'v1.1.0', updateAvailable: true },
    ]);
    const { container } = renderCard();
    expect(await screen.findByText(/Läuft auf v1\.0\.0/)).toBeInTheDocument();
    expect(screen.getByText(/v1\.1\.0 verfügbar/)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('fällt auf die Subdomain zurück, wenn die Adressen nicht ladbar sind', async () => {
    fetchInstances.mockRejectedValue(new Error('x'));
    renderCard();
    expect((await screen.findAllByText('solawi-rheintal')).length).toBeGreaterThan(0);
  });

  it('zeigt archivierte Abos mit Hinweis auf die Löschung nach 14 Tagen', async () => {
    fetchSubscriptions.mockResolvedValue([{ ...base, phase: 'ended', instanceStatus: 'archived' }]);
    const { container } = renderCard();
    await screen.findByText('SozioLog');
    expect(container).toHaveTextContent('Archiviert');
    expect(container).toHaveTextContent('14 Tage nach dem Ende gelöscht');
  });

  it('meldet einen Ladefehler', async () => {
    fetchSubscriptions.mockRejectedValue(new Error('x'));
    renderCard();
    expect(await screen.findByRole('alert')).toHaveTextContent('Die Abos konnten nicht geladen werden.');
  });

  it('legt ein Abo als Testphase an: erst anlegen, dann Phase wechseln', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Abo hinzufügen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Abo hinzufügen' });
    // Nur Apps ohne Abo stehen zur Wahl; das Hinweisfeld ist ein NoticeBar.
    expect(within(dialog).getAllByRole('option').map((o) => o.textContent)).toEqual(
      expect.arrayContaining(['Kursbuch']),
    );
    expect(within(dialog).queryByRole('option', { name: 'SozioLog' })).toBeNull();
    expect(within(dialog).getByRole('radio', { name: /Demo/ })).toBeDisabled();
    createSubscription.mockResolvedValue({ ...TERMIND, id: 's9', appSlug: 'kursbuch', appName: 'Kursbuch', phase: 'inquiry' });
    updateSubscription.mockResolvedValue({ ...TERMIND, id: 's9', appName: 'Kursbuch' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abo anlegen' }));
    await waitFor(() => expect(updateSubscription).toHaveBeenCalledWith('s9', { phase: 'trial' }));
    expect(createSubscription).toHaveBeenCalledWith('o1', { appSlug: 'kursbuch', phase: 'inquiry' });
  });

  it('verlangt bei „Zahlend" Preisstufe und Abrechnung', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Abo hinzufügen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Abo hinzufügen' });
    fireEvent.click(within(dialog).getByRole('radio', { name: /Zahlend/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abo anlegen' }));
    expect(await within(dialog).findByText('Bitte Preisstufe und Abrechnung wählen.')).toBeInTheDocument();
    expect(createSubscription).not.toHaveBeenCalled();
  });

  it('wechselt die Phase und zeigt einen abgelehnten Wechsel verständlich', async () => {
    fetchSubscriptions.mockResolvedValue([{ ...PAUSED, phase: 'trial' }]);
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Phase ändern: Pausenwerk' }));
    const dialog = await screen.findByRole('dialog', { name: 'Phase ändern' });
    fireEvent.change(within(dialog).getByLabelText('Neue Phase'), { target: { value: 'paying' } });
    updateSubscription.mockRejectedValue(
      new ApiError({ code: 'phase_transition_invalid', message: 'roh' }, 422),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Phasenwechsel gibt es nicht von Hand');
    expect(updateSubscription).toHaveBeenCalledWith('s3', { phase: 'paying' });
  });

  it('verlangt beim Wechsel auf „Zahlend“ ohne Stufe eine Auswahl und zeigt den 422 verständlich', async () => {
    fetchSubscriptions.mockResolvedValue([{ ...PAUSED, phase: 'trial', priceTier: null, priceTierLabel: null }]);
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Phase ändern: Pausenwerk' }));
    const dialog = await screen.findByRole('dialog', { name: 'Phase ändern' });
    fireEvent.change(within(dialog).getByLabelText('Neue Phase'), { target: { value: 'paying' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    expect(await within(dialog).findByText('Bitte eine Preisstufe wählen.')).toBeInTheDocument();
    expect(updateSubscription).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText(/Preisstufe/), { target: { value: 'klein' } });
    updateSubscription.mockRejectedValue(
      new ApiError({ code: 'price_tier_required', message: 'price tier required' }, 422),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Phase wechseln' }));
    expect(await within(dialog).findByText(/Preisstufe nötig/)).toBeInTheDocument();
  });

  it('sperrt den Wechsel auf „Zahlend“, wenn die App keine Stufen hat, und weist auf die Preise', async () => {
    fetchSubscriptions.mockResolvedValue([{ ...PAUSED, phase: 'trial', priceTier: null, priceTierLabel: null }]);
    fetchPrices.mockResolvedValue({ tiers: [] });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Phase ändern: Pausenwerk' }));
    const dialog = await screen.findByRole('dialog', { name: 'Phase ändern' });
    fireEvent.change(within(dialog).getByLabelText('Neue Phase'), { target: { value: 'paying' } });
    expect(await within(dialog).findByText(/noch keine Preisstufen angelegt/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Phase wechseln' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Zu den Preisen der App' })).toBeInTheDocument();
  });

  it('verlängert die Testphase um 14 Tage und verlangt eine Begründung', async () => {
    const onChanged = vi.fn();
    renderCard(onChanged);
    fireEvent.click(await screen.findByRole('button', { name: 'Testphase verlängern: Termind' }));
    const dialog = await screen.findByRole('dialog', { name: 'Testphase verlängern' });
    expect(dialog).toHaveTextContent('Neues Ende: 03.01.2027');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Testphase verlängern' }));
    expect(await within(dialog).findByText('Bitte eine Begründung angeben.')).toBeInTheDocument();
    expect(extendTrial).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText(/Begründung/), { target: { value: 'Schulung offen' } });
    extendTrial.mockResolvedValue({ ...TERMIND, trialEndsAt: '2027-01-03' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Testphase verlängern' }));
    await waitFor(() => expect(extendTrial).toHaveBeenCalledWith('s2', '2027-01-03', 'Schulung offen', false));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('informiert die Kundin nur, wenn das Häkchen gesetzt ist', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Testphase verlängern: Termind' }));
    const dialog = await screen.findByRole('dialog', { name: 'Testphase verlängern' });
    const box = within(dialog).getByRole('checkbox', { name: 'Kundin per Mail über das neue Ende informieren' });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.change(within(dialog).getByLabelText(/Begründung/), { target: { value: 'Schulung offen' } });
    extendTrial.mockResolvedValue({ ...TERMIND, trialEndsAt: '2027-01-03' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Testphase verlängern' }));
    await waitFor(() => expect(extendTrial).toHaveBeenCalledWith('s2', '2027-01-03', 'Schulung offen', true));
  });

  it('nennt den Grund, wenn die gewünschte Mail an die Kundin nicht hinausging', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Testphase verlängern: Termind' }));
    const dialog = await screen.findByRole('dialog', { name: 'Testphase verlängern' });
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.change(within(dialog).getByLabelText(/Begründung/), { target: { value: 'x' } });
    extendTrial.mockResolvedValue({ ...TERMIND, trialEndsAt: '2027-01-03', notified: false, notifyReason: 'no_address' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Testphase verlängern' }));
    expect(await screen.findByText(/keine Kontaktadresse hinterlegt/)).toBeInTheDocument();
  });

  it('setzt den Fokus auf die leere Begründung', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Testphase verlängern: Termind' }));
    const dialog = await screen.findByRole('dialog', { name: 'Testphase verlängern' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Testphase verlängern' }));
    expect(within(dialog).getByLabelText(/Begründung/)).toHaveFocus();
  });

  it('zeigt ohne Stufenbezeichnung den Schlüssel', async () => {
    fetchSubscriptions.mockResolvedValue([{ ...SOZIOLOG, priceTierLabel: undefined, priceTier: 'mittel' }]);
    const { container } = renderCard();
    await screen.findByRole('img', { name: 'SozioLog' });
    expect(container).toHaveTextContent('mittel');
  });
});
