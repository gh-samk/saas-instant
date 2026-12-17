import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { ApiError } from '../lib/api-client';
import type { AppSettings } from '../lib/api';
import { AppDetailPage } from './AppDetailPage';
import { AppsList } from '../components/AppsList';

expect.extend(matchers);

const fetchAppSettings = vi.fn();
const saveAppSettings = vi.fn();
const rotateInquiryKey = vi.fn();
const checkAppVersions = vi.fn();
const fetchPrices = vi.fn();
const savePrices = vi.fn();
const fetchAppMails = vi.fn();
vi.mock('../lib/api', () => ({
  fetchAppSettings: (...a: unknown[]) => fetchAppSettings(...a),
  saveAppSettings: (...a: unknown[]) => saveAppSettings(...a),
  rotateInquiryKey: (...a: unknown[]) => rotateInquiryKey(...a),
  checkAppVersions: (...a: unknown[]) => checkAppVersions(...a),
  fetchPrices: (...a: unknown[]) => fetchPrices(...a),
  savePrices: (...a: unknown[]) => savePrices(...a),
  fetchAppMails: (...a: unknown[]) => fetchAppMails(...a),
}));
const auth = vi.hoisted(() => ({ accessRole: 'admin' }));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ state: { totpSetUp: false, accessRole: auth.accessRole } }),
}));

const TERMIND: AppSettings = {
  id: 'a-termind',
  subscriptionCount: 3,
  subscriptionsByPhase: { paying: 2, trial: 1 },
  slug: 'termind',
  name: 'Termind',
  demoEnabled: true,
  trialDays: 30,
  iconUrl: '/api/apps/termind/icon',
  autoUpdate: false,
  latestVersion: 'v1.3.0',
  latestVersionCheckedAt: '2026-12-05T04:00:00.000Z',
  outdatedInstances: 2,
  contract: { version: 1, passed: null, checkedAt: null, checks: [] },
  inquiry: {
    method: 'POST',
    path: '/api/public/apps/termind/inquiry',
    url: 'https://verwaltung.example/api/public/apps/termind/inquiry',
    keyHeader: 'x-inquiry-key',
    keySet: true,
    keyRotatedAt: '2026-11-01T10:00:00.000Z',
  },
};
const KURSBUCH: AppSettings = {
  ...TERMIND,
  id: 'a-kursbuch',
  slug: 'kursbuch',
  subscriptionCount: 0,
  subscriptionsByPhase: {},
  name: 'Kursbuch',
  demoEnabled: false,
  trialDays: 14,
  iconUrl: null,
  inquiry: { ...TERMIND.inquiry, keySet: false, keyRotatedAt: null },
};

const PRICES = {
  taxRatePercent: 19,
  paymentTermDays: 14,
  averageDays: 30,
  currency: 'EUR',
  updatedAt: null,
  tiers: [
    { key: 'klein', label: 'Klein', maxPersons: 10, monthlyCent: 1000, halfYearlyCent: 5500, yearlyCent: 11000, setupCent: 5000, archived: false },
  ],
};

function renderDetail(path = '/settings/apps/termind') {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings/apps/:slug" element={<AppDetailPage />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

describe('Einstellungen → Apps (Liste)', () => {
  beforeEach(() => {
    fetchAppSettings.mockReset().mockResolvedValue([TERMIND, KURSBUCH]);
  });

  it('zeigt Icon beziehungsweise Initialen und einen Bearbeiten-Knopf je App', async () => {
    const { container } = render(
      <MemoryRouter>
        <AppsList />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('img', { name: 'Termind' })).toHaveAttribute('src', '/api/apps/termind/icon');
    const edit = screen.getByRole('link', { name: 'Bearbeiten: Kursbuch' });
    expect(edit).toHaveAttribute('href', '/settings/apps/kursbuch');
    expect(container).toHaveTextContent('Demo aus');
    expect(container).toHaveTextContent('Testphase 14 Tage');
    expect(container).toHaveTextContent('3 Abos');
    expect(container).toHaveTextContent('1 Testphase');
    expect(container).toHaveTextContent('2 Zahlend');
    expect(container).toHaveTextContent('0 Abos');
    expect(container).toHaveTextContent('Preisstufen: –');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('zeigt „Vertrag nicht geprüft“ nur bei Vertrag 2 ohne bestandene Prüfung', async () => {
    const contract2 = (passed: boolean | null) => ({ ...TERMIND.contract, version: 2 as const, passed });
    fetchAppSettings.mockResolvedValue([
      { ...TERMIND, contract: contract2(null) },
      { ...KURSBUCH, contract: contract2(true) },
      { ...KURSBUCH, id: 'a-alt', slug: 'alt', name: 'Alt' },
    ]);
    render(
      <MemoryRouter>
        <AppsList />
      </MemoryRouter>,
    );
    await screen.findByText('Termind');
    expect(screen.getAllByText('Vertrag nicht geprüft')).toHaveLength(1);
  });

  it('meldet einen Ladefehler und lädt auf Knopfdruck neu', async () => {
    fetchAppSettings.mockRejectedValueOnce(new Error('x'));
    render(
      <MemoryRouter>
        <AppsList />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Die Apps konnten nicht geladen werden.');
    fireEvent.click(screen.getByRole('button', { name: 'Erneut laden' }));
    expect(await screen.findByText('Termind')).toBeInTheDocument();
  });
});

describe('App-Detailseite', () => {
  const contract2 = { ...TERMIND.contract, version: 2 as const, passed: false, checkedAt: '2026-12-10T08:00:00.000Z' };
  afterEach(() => {
    auth.accessRole = 'admin';
  });

  async function open(path: string) {
    fetchAppSettings.mockReset().mockResolvedValue([{ ...TERMIND, contract: contract2 }]);
    fetchPrices.mockReset().mockResolvedValue(PRICES);
    fetchAppMails.mockReset().mockResolvedValue([]);
    renderDetail(path);
    await screen.findByRole('tablist');
  }

  it('öffnet mit ?tab=contract den Reiter „Vertrag“', async () => {
    await open('/settings/apps/termind?tab=contract');
    expect(screen.getByRole('tab', { name: 'Vertrag' })).toHaveAttribute('aria-selected', 'true');
  });

  it('lässt die Rolle Mitarbeit mit ?tab=contract auf „Preise“ landen (kein Reiter „Vertrag“)', async () => {
    auth.accessRole = 'staff';
    await open('/settings/apps/termind?tab=contract');
    expect(screen.queryByRole('tab', { name: 'Vertrag' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Preise' })).toHaveAttribute('aria-selected', 'true');
  });

  it('fällt bei unbekanntem Schlüssel auf den ersten Reiter zurück', async () => {
    await open('/settings/apps/termind?tab=gibtsnicht');
    expect(screen.getByRole('tab', { name: 'Preise' })).toHaveAttribute('aria-selected', 'true');
  });

  it('nennt auf der Detailseite, dass der Vertrag nicht geprüft ist', async () => {
    fetchAppSettings.mockReset().mockResolvedValue([{ ...TERMIND, contract: { ...TERMIND.contract, version: 2, passed: false, checkedAt: '2026-12-10T08:00:00.000Z' } }]);
    fetchPrices.mockReset().mockResolvedValue(PRICES);
    fetchAppMails.mockReset().mockResolvedValue([]);
    renderDetail();
    expect(await screen.findByRole('status')).toHaveTextContent('Vertrag nicht geprüft');
  });

  beforeEach(() => {
    fetchAppSettings.mockReset().mockResolvedValue([TERMIND, KURSBUCH]);
    saveAppSettings.mockReset();
    rotateInquiryKey.mockReset();
    savePrices.mockReset();
    fetchAppMails.mockReset().mockResolvedValue([]);
    fetchPrices.mockReset().mockResolvedValue(PRICES);
  });

  it('hat echte Reiter und ist zugänglich', async () => {
    const { container } = renderDetail();
    expect(await screen.findByRole('heading', { name: 'Termind' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Preise' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: 'Ablauf' }));
    expect(screen.getByRole('tab', { name: 'Zugangswege' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('link', { name: 'Zu allen Apps' })).toHaveAttribute('href', '/settings?tab=apps');
    expect(screen.getByText(/14 Tage überfällig/)).toBeInTheDocument();
    expect(screen.getByText(/nach 14 Tagen|14 Tage gestoppt/)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('zeigt im ersten Reiter die Preisstufen dieser App und ist zugänglich', async () => {
    const { container } = renderDetail();
    expect(await screen.findByRole('heading', { name: 'Preisstufen von Termind' })).toBeInTheDocument();
    expect(screen.getByText(/Die Stufen gelten nur für diese App/)).toBeInTheDocument();
    expect(await screen.findByDisplayValue('Klein')).toBeInTheDocument();
    expect(fetchPrices).toHaveBeenCalledWith('termind');
    expect(screen.getByRole('button', { name: 'Preisstufe hinzufügen' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('hat „Mails“ als letzten Reiter', async () => {
    renderDetail();
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((x) => x.textContent)).toEqual(['Preise', 'Ablauf', 'Rechnungen', 'Updates', 'Zugangswege', 'Mails']);
    expect(fetchAppMails).toHaveBeenCalledWith('termind');
  });

  it('Rechnungen: speichert das Kürzel in Großbuchstaben, nur im richtigen Format', async () => {
    fetchAppSettings.mockResolvedValue([{ ...TERMIND, invoicePrefix: null, invoicePrefixLocked: false }, KURSBUCH]);
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Rechnungen' }));
    const save = screen.getByRole('button', { name: 'Kürzel speichern' });
    expect(save).toBeDisabled();
    const input = screen.getByLabelText('Kürzel');
    fireEvent.change(input, { target: { value: 'a' } });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: 'ter' } });
    expect(input).toHaveValue('TER');
    expect(screen.getByText('Beispiel: TER-2026-0001')).toBeInTheDocument();
    saveAppSettings.mockResolvedValueOnce({ ...TERMIND, invoicePrefix: 'TER', invoicePrefixLocked: false });
    fireEvent.click(save);
    await waitFor(() => expect(saveAppSettings).toHaveBeenLastCalledWith('termind', { invoicePrefix: 'TER' }, undefined));
  });

  it('Rechnungen: das Kürzel ist nach der ersten Rechnung gesperrt', async () => {
    fetchAppSettings.mockResolvedValue([{ ...TERMIND, invoicePrefix: 'TER', invoicePrefixLocked: true }, KURSBUCH]);
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Rechnungen' }));
    expect(screen.getByLabelText('Kürzel')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Kürzel speichern' })).toBeNull();
    expect(screen.getByText(/Es gibt schon eine Rechnung mit diesem Kürzel/)).toBeInTheDocument();
  });

  it('Updates: zeigt Version und veraltete Instanzen, prüft auf Knopfdruck', async () => {
    const { container } = renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Updates' }));
    expect(screen.getByText('v1.3.0')).toBeInTheDocument();
    expect(screen.getByText('2 Instanzen')).toBeInTheDocument();
    expect(screen.getByText(/Automatik auf dem Server eingeschaltet sein/)).toBeInTheDocument();
    checkAppVersions.mockResolvedValue({ versions: ['v1.4.0', 'v1.3.0'], latest: 'v1.4.0', checkedAt: '2026-12-06T10:00:00.000Z' });
    fetchAppSettings.mockResolvedValue([{ ...TERMIND, latestVersion: 'v1.4.0', outdatedInstances: 3 }, KURSBUCH]);
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt prüfen' }));
    expect(await screen.findByText('v1.4.0')).toBeInTheDocument();
    expect(screen.getByText('3 Instanzen')).toBeInTheDocument();
    expect(checkAppVersions).toHaveBeenCalledWith('termind');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('Updates: Schalter speichert autoUpdate; ein Fehler bleibt sichtbar', async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Updates' }));
    const toggle = screen.getByRole('switch', { name: 'Automatisch nachts aktualisieren' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    saveAppSettings.mockRejectedValueOnce(new Error('x'));
    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent('Die Einstellung ließ sich nicht speichern.');
    saveAppSettings.mockResolvedValueOnce({ ...TERMIND, autoUpdate: true });
    fireEvent.click(screen.getByRole('switch', { name: 'Automatisch nachts aktualisieren' }));
    await waitFor(() => expect(saveAppSettings).toHaveBeenLastCalledWith('termind', { autoUpdate: true }, undefined));
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Automatisch nachts aktualisieren' })).toHaveAttribute('aria-checked', 'true'),
    );
  });

  it('meldet einen Ladefehler der Preise', async () => {
    fetchPrices.mockRejectedValue(new Error('x'));
    renderDetail();
    expect(await screen.findByText('Die Preisliste konnte nicht geladen werden.')).toBeInTheDocument();
  });

  it('meldet eine unbekannte App', async () => {
    renderDetail('/settings/apps/gibtsnicht');
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese App gibt es nicht');
  });

  it('speichert Demo und Testdauer; ungültige Tage werden nicht gesendet', async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Ablauf' }));
    const days = await screen.findByLabelText('Testphase in Tagen');
    fireEvent.change(days, { target: { value: '0' } });
    expect(await screen.findByText('Bitte ganze Tage von 1 bis 365 angeben.')).toBeInTheDocument();
    fireEvent.change(days, { target: { value: '21' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Demo anbieten' }));
    saveAppSettings.mockResolvedValue({ ...TERMIND, demoEnabled: false, trialDays: 21 });
    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() =>
      expect(saveAppSettings).toHaveBeenCalledWith('termind', { demoEnabled: false, trialDays: 21 }, undefined),
    );
  });

  it('zeigt Endpunkt, Headername, Schlüsselstand und das Beispiel ohne Schlüssel', async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Zugangswege' }));
    expect(screen.getAllByText(TERMIND.inquiry.url).length).toBeGreaterThan(0);
    expect(screen.getAllByText('x-inquiry-key').length).toBeGreaterThan(0);
    expect(screen.getByText('Schlüssel gesetzt')).toBeInTheDocument();
    const example = screen.getByText(/process\.env\.INQUIRY_KEY/);
    expect(example.textContent).toContain("fetch('https://verwaltung.example/api/public/apps/termind/inquiry'");
  });

  it('rotiert den Schlüssel und zeigt den Klartext nur im Dialog', async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Zugangswege' }));
    rotateInquiryKey.mockResolvedValue({ slug: 'termind', key: 'GEHEIM-123', rotatedAt: '2026-12-06T08:00:00.000Z' });
    fireEvent.click(screen.getByRole('button', { name: 'Schlüssel rotieren' }));
    const dialog = await screen.findByRole('dialog', { name: 'Neuer Schlüssel' });
    expect(dialog).toHaveTextContent('GEHEIM-123');
    fireEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    await waitFor(() => expect(screen.queryByText('GEHEIM-123')).toBeNull());
  });

  it('fragt bei fehlendem Nachweis nach', async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Zugangswege' }));
    rotateInquiryKey.mockRejectedValueOnce(
      new ApiError({ code: 'login_failed', message: 'Nachweis nötig' }, 401),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Schlüssel rotieren' }));
    expect(await screen.findByRole('dialog', { name: 'Anfrage-Schlüssel erneuern' })).toBeInTheDocument();
  });

  it('meldet einen Fehler beim Rotieren sichtbar', async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Zugangswege' }));
    rotateInquiryKey.mockRejectedValue(new Error('x'));
    fireEvent.click(screen.getByRole('button', { name: 'Schlüssel rotieren' }));
    expect(await screen.findByText('Der Schlüssel konnte nicht erneuert werden.')).toBeInTheDocument();
  });
});
