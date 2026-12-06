import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n } from '../test-support/render-with-i18n';
import { InvoiceView } from './InvoiceView';
import type { InvoiceWithRetention } from '../lib/api';
import * as api from '../lib/api';

/**
 * Der Bestätigungsdialog vor dem Versand: Ein Klick auf „Versenden" oder
 * „Zahlungserinnerung senden" schickt NICHTS, erst die Bestätigung im Dialog.
 */

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ reload: vi.fn(async () => undefined) }),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../lib/api')>();
  return {
    ...original,
    sendInvoice: vi.fn(),
    sendPaymentReminder: vi.fn(),
    fetchInvoice: vi.fn(),
  };
});

const BASE = {
  id: 'r1',
  invoiceNumber: '2026-014',
  status: 'finalized',
  paymentState: 'overdue',
  invoiceDate: '2026-08-31',
  servicePeriodFrom: '2026-08-01',
  servicePeriodUntil: '2026-08-31',
  dueDate: '2026-09-14',
  finalizedAt: '2026-08-31T09:15:00.000Z',
  createdAt: '2026-08-31T08:00:00.000Z',
  paymentDate: null,
  paidAmount: null,
  recipientAddress: 'Hauptstraße 12\n79098 Freiburg',
  recipientName: 'Solawi Rheintal',
  recipientEmail: 'lena@example.com',
  sumGross: '583.10',
  openAmount: '200.00',
  cancellationInvoiceId: null,
  cancelledInvoiceId: null,
  lines: [],
} as unknown as InvoiceWithRetention;

function show(
  invoice: Partial<InvoiceWithRetention> = {},
  contactDataDeleted = false,
) {
  const onChanged = vi.fn();
  renderWithI18n(
    <MemoryRouter>
      <ToastProvider>
    <InvoiceView
      invoice={{ ...BASE, ...invoice }}
      companyId="c1"
      totpPossible
      contactDataDeleted={contactDataDeleted}
      onChanged={onChanged}
      onCancelled={vi.fn()}
    />
      </ToastProvider>
    </MemoryRouter>,
  );
  return onChanged;
}

describe('InvoiceView: Bestätigung vor dem Versand', () => {
  beforeEach(() => {
    vi.mocked(api.sendInvoice).mockResolvedValue(BASE as never);
    vi.mocked(api.sendPaymentReminder).mockResolvedValue(BASE as never);
  });
  afterEach(() => vi.clearAllMocks());

  it('Rechnung: Klick sendet nicht, Dialog zeigt Empfänger und Brutto, Abbrechen sendet nichts', async () => {
    show({ paymentState: 'open', status: 'finalized' });
    fireEvent.click(screen.getByRole('button', { name: /^Versenden$/ }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Rechnung versenden?')).toBeInTheDocument();
    expect(within(dialog).getByText('lena@example.com')).toBeInTheDocument();
    expect(within(dialog).getByText('Solawi Rheintal')).toBeInTheDocument();
    expect(within(dialog).getByText('2026-014')).toBeInTheDocument();
    expect(within(dialog).getByText(/583,10/)).toBeInTheDocument();
    expect(api.sendInvoice).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.sendInvoice).not.toHaveBeenCalled();
  });

  it('Rechnung: „Jetzt senden" sendet genau einmal', async () => {
    const onChanged = show({ paymentState: 'open' });
    fireEvent.click(screen.getByRole('button', { name: /^Versenden$/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Jetzt senden' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(api.sendInvoice).toHaveBeenCalledTimes(1);
    expect(api.sendPaymentReminder).not.toHaveBeenCalled();
  });

  it('bereits versendete Rechnung: Titel „erneut versenden"', async () => {
    show({ paymentState: 'open', status: 'sent' });
    fireEvent.click(screen.getByRole('button', { name: /Erneut versenden/ }));
    expect(await screen.findByText('Rechnung erneut versenden?')).toBeInTheDocument();
  });

  it('Erinnerung: zeigt den offenen Betrag, sendet erst nach Bestätigung einmal', async () => {
    const onChanged = show();
    fireEvent.click(screen.getByRole('button', { name: /Zahlungserinnerung senden/ }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Zahlungserinnerung senden?')).toBeInTheDocument();
    expect(within(dialog).getByText(/200,00/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/583,10/)).toBeNull();
    expect(api.sendPaymentReminder).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Erinnerung senden' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(api.sendPaymentReminder).toHaveBeenCalledTimes(1);
  });

  it('Erinnerung: Abbrechen sendet nichts', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: /Zahlungserinnerung senden/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.sendPaymentReminder).not.toHaveBeenCalled();
  });

  it('ohne E-Mail-Adresse: Hinweis, Senden-Knopf gesperrt', async () => {
    show({ recipientEmail: null, paymentState: 'open' });
    fireEvent.click(screen.getByRole('button', { name: /^Versenden$/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/keine E-Mail-Adresse/);
    expect(within(dialog).getByRole('button', { name: 'Jetzt senden' })).toBeDisabled();
    expect(api.sendInvoice).not.toHaveBeenCalled();
  });

  it('bei gelöschten Kontaktdaten erscheint nur der Warn-Dialog', async () => {
    show({ paymentState: 'open' }, true);
    fireEvent.click(screen.getByRole('button', { name: /^Versenden$/ }));

    const dialogs = await screen.findAllByRole('dialog');
    expect(dialogs).toHaveLength(1);
    expect(within(dialogs[0]!).getByText('Kontaktdaten wurden gelöscht')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jetzt senden' })).toBeNull();
    expect(api.sendInvoice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Trotzdem senden' }));
    await waitFor(() => expect(api.sendInvoice).toHaveBeenCalledTimes(1));
  });
});

describe('InvoiceView: Buchhaltung', () => {
  afterEach(() => vi.clearAllMocks());

  it('ohne Vermerk: eine verständliche Zeile und der Knopf „Als übergeben vermerken"', () => {
    show({ paymentState: 'open', transferStatus: null });
    expect(screen.getByText('An Buchhaltung übergeben')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Als übergeben vermerken' })).toBeInTheDocument();
    expect(screen.queryByText('Übertragung an die Buchhaltung')).toBeNull();
  });

  it('mit Vermerk: zeigt ihn und bietet nur noch die Änderung an', () => {
    show({ paymentState: 'open', transferStatus: 'lexoffice' });
    expect(screen.getByText(/lexoffice/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Vermerk ändern' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Als übergeben vermerken' })).toBeNull();
  });
});

/** Schmaler Bildschirm: `matchMedia` meldet „passt nicht" für jede Mindestbreite. */
function stubNarrow() {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

describe('InvoiceView: Posten als Karten unter 640 px', () => {
  const LINES = [
    {
      id: 'p1',
      label: 'Einrichtungspauschale',
      quantity: '2.000',
      unitPriceNet: '250.00',
      taxRate: '19.00',
      netAmount: '500.00',
      grossAmount: '595.00',
    },
  ] as unknown as InvoiceWithRetention['lines'];

  afterEach(() => vi.unstubAllGlobals());

  it('zeigt Bezeichnung, Menge × Einzelpreis, Steuer und nur Netto statt der Tabelle', () => {
    stubNarrow();
    show({ lines: LINES });

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Rechnungsposten' });
    const item = within(list).getByRole('listitem');
    expect(item).toHaveTextContent('Einrichtungspauschale');
    expect(item).toHaveTextContent('500,00');
    // Brutto steht nur in der Summe, nie je Position.
    expect(item).not.toHaveTextContent('595,00');
    expect(item).toHaveTextContent('250,00');
    expect(item).toHaveTextContent('Steuer');
  });

  it('zeigt ab 640 px weiterhin die Tabelle', () => {
    show({ lines: LINES });

    expect(screen.getByRole('table', { name: 'Rechnungsposten' })).toBeInTheDocument();
  });
});

describe('InvoiceView: Zahlung berichtigen und Stornorechnung [M13][H2]', () => {
  it('bietet bei einer bezahlten Rechnung im Menü „Weitere“ das Berichtigen an', async () => {
    show({ paymentState: 'paid', status: 'paid', paidAmount: '583.10', openAmount: '0.00' });
    // „Zahlung erfassen“ gibt es hier nicht mehr …
    expect(screen.queryByRole('button', { name: /^Zahlung erfassen$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Zahlungsstand berichtigen/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('radio', { name: /berichtigen/ })).toBeChecked();
  });

  it('bietet ohne erfasste Zahlung kein Berichtigen an', () => {
    show({ paymentState: 'open', status: 'sent', paidAmount: null });
    fireEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen' }));
    expect(screen.queryByRole('menuitem', { name: /Zahlungsstand berichtigen/ })).toBeNull();
  });

  it('lässt eine Stornorechnung versendbar, aber nicht bezahlbar oder erinnerbar', () => {
    vi.mocked(api.fetchInvoice).mockResolvedValue(BASE as never);
    show({
      paymentState: 'cancelled',
      status: 'finalized',
      isCancellation: true,
      cancelledInvoiceId: 'r0',
      sumGross: '-583.10',
      openAmount: '-583.10',
    });
    expect(screen.getByRole('button', { name: /^Versenden$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Zahlung erfassen/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Zahlungserinnerung/ })).toBeNull();
  });
});
