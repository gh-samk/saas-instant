import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { InstanceCreateDialog } from './InstanceCreateDialog';

const fetchSubdomainSuggestion = vi.fn();
const checkSubdomain = vi.fn();
const fetchSubscriptions = vi.fn();
const fetchAppSettings = vi.fn();
const fetchLatestVersion = vi.fn();
const createInstance = vi.fn();
const generateInstancePreview = vi.fn();
vi.mock('../lib/api', () => ({
  fetchSubdomainSuggestion: (...a: unknown[]) => fetchSubdomainSuggestion(...a),
  checkSubdomain: (...a: unknown[]) => checkSubdomain(...a),
  fetchSubscriptions: (...a: unknown[]) => fetchSubscriptions(...a),
  fetchAppSettings: (...a: unknown[]) => fetchAppSettings(...a),
  fetchLatestVersion: (...a: unknown[]) => fetchLatestVersion(...a),
  generateInstancePreview: (...a: unknown[]) => generateInstancePreview(...a),
  createInstance: (...a: unknown[]) => createInstance(...a),
}));

const TAKEN = { available: false, reason: 'taken' };
const FREE = { available: true };
const WAIT = { timeout: 3000 };

function show() {
  return render(
    <InstanceCreateDialog
      open
      companyId="c1"
      companyName="Muster e. V."
      onClose={vi.fn()}
      onCreated={vi.fn()}
    />,
  );
}

function field(): HTMLInputElement {
  return screen.getByLabelText(/^Subdomain/) as HTMLInputElement;
}

describe('InstanceCreateDialog: Prüfzustand der Subdomain', () => {
  beforeEach(() => {
    fetchSubdomainSuggestion.mockReset().mockResolvedValue({ subdomain: 'muster' });
    checkSubdomain.mockReset();
    fetchSubscriptions.mockReset().mockResolvedValue([]);
    fetchAppSettings.mockReset().mockResolvedValue([]);
  });

  it('kennzeichnet die Subdomain als Pflichtfeld', async () => {
    checkSubdomain.mockResolvedValue(FREE);
    show();
    expect(await screen.findByLabelText('Subdomain *')).toBeRequired();
  });

  it('reserviert die Statuszeile schon vor und während der Prüfung', async () => {
    checkSubdomain.mockReturnValue(new Promise(() => undefined));
    const { container } = show();
    // Vor der Eingabe: leere Zeile mit Mindesthöhe; während der Prüfung: „Wird geprüft …“ in derselben Zeile.
    expect(container.ownerDocument.querySelector('p.min-h-5')).not.toBeNull();
    expect(await screen.findByText('Wird geprüft …', undefined, WAIT)).toBeInTheDocument();
    expect(container.ownerDocument.querySelectorAll('p.min-h-5')).toHaveLength(1);
  });

  it('ersetzt einen vergebenen Vorschlag still durch den ersten freien, ohne Fehlermeldung', async () => {
    checkSubdomain.mockImplementation(async (_c: string, value: string) =>
      value === 'muster' ? TAKEN : FREE,
    );
    show();
    await waitFor(() => expect(field().value).toBe('muster-2'), WAIT);
    expect(await screen.findByText('Verfügbar', undefined, WAIT)).toBeInTheDocument();
    expect(screen.queryByText(/bereits vergeben/)).not.toBeInTheDocument();
    expect(field()).not.toHaveAttribute('aria-invalid');
  });

  it('meldet „vergeben" erst nach Eingabe und bietet den freien Namen an', async () => {
    checkSubdomain.mockImplementation(async (_c: string, value: string) =>
      value === 'verein' ? TAKEN : FREE,
    );
    show();
    await waitFor(() => expect(field().value).toBe('muster'), WAIT);
    fireEvent.change(field(), { target: { value: 'verein' } });
    expect(await screen.findByText('Diese Subdomain ist bereits vergeben.', undefined, WAIT)).toBeInTheDocument();
    const offer = await screen.findByRole('button', { name: 'verein-2' }, WAIT);
    fireEvent.click(offer);
    expect(field().value).toBe('verein-2');
    expect(await screen.findByText('Verfügbar', undefined, WAIT)).toBeInTheDocument();
  });

  it('sagt bei nicht prüfbarer Lage „Prüfung gerade nicht möglich" statt „vergeben"', async () => {
    checkSubdomain.mockResolvedValue({ available: false, reason: 'unverifiable' });
    show();
    expect(await screen.findByText(/Prüfung gerade nicht möglich/, undefined, WAIT)).toBeInTheDocument();
    expect(screen.queryByText(/bereits vergeben/)).not.toBeInTheDocument();
    expect(field()).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
    // Wiederholen prüft erneut — und kommt diesmal durch.
    checkSubdomain.mockResolvedValue(FREE);
    fireEvent.click(screen.getByRole('button', { name: 'Erneut prüfen' }));
    expect(await screen.findByText('Verfügbar', undefined, WAIT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeEnabled();
  });

  it('behandelt einen Netzfehler wie „nicht prüfbar", nicht wie „vergeben"', async () => {
    checkSubdomain.mockRejectedValue(new TypeError('Failed to fetch'));
    show();
    expect(await screen.findByText(/Prüfung gerade nicht möglich/, undefined, WAIT)).toBeInTheDocument();
    expect(screen.queryByText(/bereits vergeben/)).not.toBeInTheDocument();
  });
});

describe('InstanceCreateDialog: Version', () => {
  const PREVIEW = {
    previewId: 'v1', subdomain: 'muster', url: 'https://muster.example.com', applicationName: 'a', databaseName: 'd',
    environmentVariables: [], validUntil: '', deviatesBySuggestionFrom: false, suggestedSubdomain: 'muster',
  };
  beforeEach(() => {
    fetchSubdomainSuggestion.mockReset().mockResolvedValue({ subdomain: 'muster' });
    checkSubdomain.mockReset().mockResolvedValue(FREE);
    generateInstancePreview.mockReset().mockResolvedValue(PREVIEW);
    createInstance.mockReset().mockResolvedValue({});
    fetchSubscriptions.mockReset().mockResolvedValue([{ appSlug: 'termind', instanceStatus: null }]);
    fetchAppSettings.mockReset().mockResolvedValue([{ slug: 'termind', latestVersion: 'v1.3.0' }]);
    fetchLatestVersion.mockReset().mockRejectedValue(new Error('nicht erreichbar'));
  });

  it('belegt mit der frisch ermittelten Version vor, nicht mit dem gespeicherten Wert', async () => {
    fetchLatestVersion.mockResolvedValue({ latest: 'v1.4.0' });
    show();
    expect(await screen.findByLabelText('Version')).toHaveValue('v1.4.0');
    expect(fetchLatestVersion).toHaveBeenCalledWith('termind');
  });

  it('fällt bei Fehler der frischen Abfrage auf den gespeicherten Wert zurück, bietet ihn an und schickt die angezeigte Version immer mit', async () => {
    show();
    const version = await screen.findByLabelText('Version');
    expect(version).toHaveValue('v1.3.0');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Weiter' })).toBeEnabled(), WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Instanz jetzt anlegen' }));
    await waitFor(() => expect(createInstance).toHaveBeenCalledWith('c1', { subdomain: 'muster', version: 'v1.3.0' }, undefined));
  });

  it('schickt eine vom Nutzer geänderte Version mit', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('Version'), { target: { value: 'v1.2.0' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Weiter' })).toBeEnabled(), WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Instanz jetzt anlegen' }));
    await waitFor(() => expect(createInstance).toHaveBeenCalledWith('c1', { subdomain: 'muster', version: 'v1.2.0' }, undefined));
  });

  it('nimmt bei unbrauchbarem frischem Wert den gespeicherten', async () => {
    fetchLatestVersion.mockResolvedValue({ latest: 'main' });
    show();
    expect(await screen.findByLabelText('Version')).toHaveValue('v1.3.0');
  });

  it('reicht die App an die Prüfung der Subdomain und an das Anlegen durch', async () => {
    render(
      <InstanceCreateDialog open companyId="c1" app="termind" companyName="Muster e. V." onClose={vi.fn()} onCreated={vi.fn()} />,
    );
    await waitFor(() => expect(checkSubdomain).toHaveBeenCalledWith('c1', 'muster', 'termind'), WAIT);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Weiter' })).toBeEnabled(), WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    await waitFor(() => expect(generateInstancePreview).toHaveBeenCalledWith('c1', 'muster', 'termind'));
    fireEvent.click(await screen.findByRole('button', { name: 'Instanz jetzt anlegen' }));
    await waitFor(() =>
      expect(createInstance).toHaveBeenCalledWith('c1', { subdomain: 'muster', version: 'v1.3.0' }, 'termind'),
    );
  });

  it('sperrt „Weiter" bei ungültiger Version', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('Version'), { target: { value: '1.3' } });
    expect(await screen.findByText('Die Version muss die Form v1.2.3 haben.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
  });

  it('zeigt erst einen Platzhalter und nennt bei mehreren Abos die App', async () => {
    let release: (v: unknown) => void = () => undefined;
    fetchAppSettings.mockReturnValue(new Promise((resolve) => (release = resolve)));
    render(
      <InstanceCreateDialog open companyId="c1" app="termind" appName="Termind" companyName="Muster e. V." onClose={vi.fn()} onCreated={vi.fn()} />,
    );
    // Der App-Name steht von Anfang an da und springt nicht nach.
    expect(screen.getByText('Termind')).toBeInTheDocument();
    expect(await screen.findByText('Version wird ermittelt …')).toBeInTheDocument();
    expect(screen.queryByText('Es wird die Standardversion der App verwendet.')).not.toBeInTheDocument();
    release([{ slug: 'termind', name: 'Termind', latestVersion: null }]);
    expect(await screen.findByText('Es wird die Standardversion der App verwendet.')).toBeInTheDocument();
    expect(screen.queryByText('Version wird ermittelt …')).not.toBeInTheDocument();
    expect(screen.getByText('Termind')).toBeInTheDocument();
  });

  it('lässt das Feld ohne bekannte Version weg', async () => {
    fetchAppSettings.mockResolvedValue([{ slug: 'termind', latestVersion: null }]);
    show();
    await waitFor(() => expect(fetchAppSettings).toHaveBeenCalled());
    expect(screen.queryByLabelText('Version')).not.toBeInTheDocument();
    expect(screen.getByText('Es wird die Standardversion der App verwendet.')).toBeInTheDocument();
  });
});
