import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { ToastProvider } from '@saas-instant/ui';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { ApiError } from '../lib/api-client';
import { AppMailsTab } from './AppMailsTab';

expect.extend(matchers);

const fetchAppMails = vi.fn();
const saveAppMail = vi.fn();
const resetAppMail = vi.fn();
vi.mock('../lib/api', () => ({
  fetchAppMails: (...a: unknown[]) => fetchAppMails(...a),
  saveAppMail: (...a: unknown[]) => saveAppMail(...a),
  resetAppMail: (...a: unknown[]) => resetAppMail(...a),
}));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ state: { totpSetUp: false, accessRole: 'admin' }, refresh: vi.fn() }),
}));

const MAIL = {
  kind: 'trial_start',
  label: 'Testphase',
  subject: 'Deine Testphase beginnt',
  text: 'Hallo {{name}}, los geht es: {{link}}',
  standardSubject: 'Deine Testphase beginnt',
  standardText: 'Hallo {{name}}, los geht es: {{link}}',
  customized: false,
  placeholders: ['name', 'link'],
  subjectPlaceholders: ['app'],
  requiredPlaceholders: ['link'],
};
const OTHER = { ...MAIL, kind: 'ended', label: 'Beendet', subject: 'Dein Abo ist beendet', customized: true };

/** Tabelle und Karten zeigen beide „Bearbeiten“; hier zählt die Tabelle. */
async function editButton(label: string) {
  return within(await screen.findByRole('table')).getByRole('button', { name: `Bearbeiten: ${label}` });
}

function renderTab() {
  return render(
    <ToastProvider>
      <AppMailsTab app={{ slug: 'termind', name: 'Termind' }} totpPossible={false} />
    </ToastProvider>,
  );
}

describe('Reiter „Mails“', () => {
  beforeEach(() => {
    fetchAppMails.mockReset().mockResolvedValue([MAIL, OTHER]);
    saveAppMail.mockReset();
    resetAppMail.mockReset();
  });

  it('listet Phase, Betreff und Stand je Vorlage und ist zugänglich', async () => {
    const { container } = renderTab();
    expect((await screen.findAllByText('Deine Testphase beginnt')).length).toBeGreaterThan(0);
    expect(fetchAppMails).toHaveBeenCalledWith('termind');
    expect(screen.getAllByText('Standard').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Angepasst').length).toBeGreaterThan(0);
    // Unter sm stehen dieselben Vorlagen als Karten.
    expect(screen.getByRole('list', { name: 'Mailvorlagen' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('fügt {{Platzhalter}} unverstümmelt ein: an der Cursorposition, über eine Auswahl und mehrfach', async () => {
    renderTab();
    fireEvent.click(await editButton('Testphase'));
    const dialog = await screen.findByRole('dialog');
    const text = within(dialog).getByLabelText('Text') as HTMLTextAreaElement;
    text.focus();
    text.setSelectionRange(6, 6);
    fireEvent.click(within(dialog).getByRole('button', { name: '{{link}} einfügen (Pflicht)' }));
    expect(text.value).toBe('Hallo {{link}}{{name}}, los geht es: {{link}}');
    // Cursor steht direkt hinter dem Token: ein zweiter Klick setzt dahinter an.
    expect(text.selectionStart).toBe(6 + '{{link}}'.length);
    fireEvent.click(within(dialog).getByRole('button', { name: '{{name}} einfügen' }));
    expect(text.value).toBe('Hallo {{link}}{{name}}{{name}}, los geht es: {{link}}');
    // Auswahl wird ersetzt.
    text.setSelectionRange(0, 5);
    fireEvent.click(within(dialog).getByRole('button', { name: '{{name}} einfügen' }));
    expect(text.value.startsWith('{{name}} {{link}}')).toBe(true);
  });

  it('fügt im Betreff nur dessen Platzhalter ein', async () => {
    renderTab();
    fireEvent.click(await editButton('Testphase'));
    const dialog = await screen.findByRole('dialog');
    const subject = within(dialog).getByLabelText('Betreff') as HTMLInputElement;
    subject.focus();
    subject.setSelectionRange(5, 5);
    fireEvent.click(await within(dialog).findByRole('button', { name: '{{app}} einfügen' }));
    expect(subject.value).toBe('Deine{{app}} Testphase beginnt');
    expect(within(dialog).queryByRole('button', { name: '{{name}} einfügen' })).toBeNull();
  });

  it('markiert fehlende Eingaben am Feld und setzt den Fokus dorthin', async () => {
    renderTab();
    fireEvent.click(await editButton('Testphase'));
    const dialog = await screen.findByRole('dialog');
    const text = within(dialog).getByLabelText('Text') as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: 'Hallo ohne Pflichtangabe' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('{{link}}');
    expect(text).toHaveAttribute('aria-invalid', 'true');
    expect(text).toHaveAccessibleDescription(/\{\{link\}\}/);
    expect(text).toHaveFocus();
    expect(saveAppMail).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText('Betreff'), { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(within(dialog).getByLabelText('Betreff')).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByLabelText('Betreff')).toHaveFocus();
  });

  it('speichert die Vorlage', async () => {
    renderTab();
    fireEvent.click(await editButton('Testphase'));
    const dialog = await screen.findByRole('dialog');
    saveAppMail.mockResolvedValue({ ...MAIL, customized: true });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() =>
      expect(saveAppMail).toHaveBeenCalledWith('termind', 'trial_start', { subject: MAIL.subject, text: MAIL.text }, undefined),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('zeigt die Meldung des Servers im Klartext', async () => {
    saveAppMail.mockRejectedValue(
      new ApiError({ code: 'app_mail_invalid', message: 'Der Platzhalter {{link}} fehlt.' }, 400),
    );
    renderTab();
    fireEvent.click(await editButton('Testphase'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Der Platzhalter {{link}} fehlt.');
  });

  it('fragt bei fehlendem Nachweis nach', async () => {
    saveAppMail.mockRejectedValue(new ApiError({ code: 'login_failed', message: 'Nachweis nötig' }, 401));
    renderTab();
    fireEvent.click(await editButton('Testphase'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByRole('dialog', { name: 'Mailvorlage ändern' })).toBeInTheDocument();
  });

  it('setzt erst nach Bestätigung auf Standard zurück', async () => {
    resetAppMail.mockResolvedValue({ ...OTHER, customized: false });
    renderTab();
    fireEvent.click(await editButton('Beendet'));
    fireEvent.click(await screen.findByRole('button', { name: 'Auf Standard zurücksetzen' }));
    expect(resetAppMail).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Zurücksetzen' }));
    await waitFor(() => expect(resetAppMail).toHaveBeenCalledWith('termind', 'ended', undefined));
    await waitFor(() => expect(screen.queryByText('Angepasst')).toBeNull());
  });

  it('meldet einen Ladefehler', async () => {
    fetchAppMails.mockRejectedValue(new Error('x'));
    renderTab();
    expect(await screen.findByRole('alert')).toHaveTextContent('Die Mailvorlagen konnten nicht geladen werden.');
  });
});
