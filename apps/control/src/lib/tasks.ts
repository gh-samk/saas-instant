import {
  Archive,
  Building2,
  Clock,
  DatabaseBackup,
  FileSearch,
  FileWarning,
  HelpCircle,
  Landmark,
  MailWarning,
  MailX,
  PauseCircle,
  ShieldAlert,
  ReceiptText,
  RefreshCw,
  Scale,
  Server,
  Tag,
  Trash2,
  UserMinus,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import type { TaskKind, Urgency } from './api';
import { t } from '../i18n';

/**
 * Icon je Aufgabenart.
 *
 * Die Aufgabenkreise sind ALLE `bg-primaer-soft text-primaer` — bewusst keine
 * zweite Farbskala nach Dringlichkeit oder Art. Die acht Organisationsstatus
 * haben bereits eine gelernte Farbsprache; eine konkurrierende zweite hätte
 * zwei verschiedene Bedeutungen von „Rot" nebeneinander gestellt.
 * Unterschieden werden die Arten über Icon und Text.
 */
export const TASK_ICON: Record<TaskKind, LucideIcon> = {
  inquiry_unanswered: MailWarning,
  instance_still_active: Server,
  status_change_automatic: RefreshCw,
  deletion_suggestion: UserMinus,
  price_info_missing: Tag,
  audit_retention: Archive,
  // --- Etappe 3: Instanzen ---
  backup_missing: FileWarning,
  metrics_query_failed: WifiOff,
  reconciliation_deviation: FileSearch,
  no_entry_for_long: Clock,
  company_name_mismatch: Building2,
  // --- Etappe 4: Rechnungen ---
  // `Landmark` (Bankgebäude) statt eines Geldzeichens: Die übrigen zehn Icons
  // sind Vorgangs- und Werkzeugsymbole, keines ist ein Bedeutungsträger für
  // „Geld". Ein Warnsymbol wäre hier ebenfalls falsch — die Dringlichkeit
  // steht bereits in der Fälligkeitsspalte.
  invoice_overdue: Landmark,
  // `ReceiptText` (Beleg mit Zeilen) für die noch zu SCHREIBENDE Rechnung,
  // `Landmark` bleibt für die überfällige: Die eine ist Schreibtischarbeit,
  // die andere eine offene Forderung. Zwei Vorgänge, zwei Symbole.
  invoice_due: ReceiptText,
  // `Scale` (Waage) für die Preisstufe — ein Abwägen, kein Alarm. Die
  // Dringlichkeit steht in der Fälligkeitsspalte, nicht im Icon.
  tier_check: Scale,
  outbox_disrupted: MailX,
  // GoBD: Beleg weicht von seiner Prüfsumme ab / Lücke im Nummernkreis.
  document_tampered: ShieldAlert,
  // Sicherung der Verwaltung (Datenbank, Rechnungsarchiv) überfällig.
  control_backup_missing: DatabaseBackup,
  // Löschung nach 14 Tagen hängt.
  purge_failed: Trash2,
  // Pausieren oder Wiederaufnehmen beim Anbieter misslungen.
  pause_failed: PauseCircle,
  // Update einer Instanz gescheitert.
  update_failed: RefreshCw,
  // Organisationsdaten einer Instanz seit über 24 Stunden nicht abgeglichen.
  organisation_stale: RefreshCw,
  contract_unchecked: ShieldAlert,
  // Buchung prüfen / Bestätigung ausstehend.
  registration_review: Building2,
  confirmation_pending: Clock,
  registration_no_instance: Building2,
  // Rechnungskürzel der App / Aussteller-Profil fehlt: Rechnungen sind blockiert.
  invoice_prefix_missing: Tag,
  issuer_missing: Landmark,
};

/**
 * Deutsche Bezeichnung je Art — für die Meldung über abgeschnittene Listen.
 *
 * Der Titel einer einzelnen Aufgabe nennt immer die betroffene Organisation
 * („Anfrage von X ist unbeantwortet") und taugt deshalb nicht als Name der
 * GATTUNG. „Bei Anfragen ohne Reaktion werden 25 von 365 gezeigt" braucht
 * genau diesen Gattungsnamen.
 */
export const TASK_LABEL: Record<TaskKind, string> = {
  inquiry_unanswered: t('common.tasks.inquiryUnanswered'),
  instance_still_active: t('common.tasks.instanceStillActive'),
  status_change_automatic: t('common.tasks.statusChangeAutomatic'),
  deletion_suggestion: t('common.tasks.deletionSuggestion'),
  price_info_missing: t('common.tasks.priceInfoMissing'),
  audit_retention: t('common.tasks.auditRetention'),
  // --- Etappe 3: Instanzen ---
  backup_missing: t('common.tasks.backupMissing'),
  metrics_query_failed: t('common.tasks.metricsQueryFailed'),
  reconciliation_deviation: t('common.tasks.reconciliationDeviation'),
  no_entry_for_long: t('common.tasks.noEntryForLong'),
  company_name_mismatch: t('common.tasks.companyNameMismatch'),
  // --- Etappe 4: Rechnungen ---
  invoice_overdue: t('common.tasks.invoiceOverdue'),
  invoice_due: t('common.tasks.invoiceDue'),
  tier_check: t('common.tasks.tierCheck'),
  outbox_disrupted: t('common.tasks.outboxDisrupted'),
  document_tampered: t('common.tasks.documentTampered'),
  control_backup_missing: t('common.tasks.controlBackupMissing'),
  purge_failed: t('common.tasks.purgeFailed'),
  pause_failed: t('common.tasks.pauseFailed'),
  update_failed: t('common.tasks.updateFailed'),
  organisation_stale: t('common.tasks.organisationStale'),
  contract_unchecked: t('common.tasks.contractUnchecked'),
  registration_review: t('common.tasks.registrationReview'),
  confirmation_pending: t('common.tasks.confirmationPending'),
  registration_no_instance: t('common.tasks.registrationNoInstance'),
  invoice_prefix_missing: t('common.tasks.invoicePrefixMissing'),
  issuer_missing: t('common.tasks.issuerMissing'),
};

/**
 * DAS NETZ UNTER DEN BEIDEN TABELLEN.
 *
 * `AUFGABEN_ICON[art]` direkt zu indizieren sieht harmlos aus und ist es
 * nicht: Fehlt ein Eintrag, ist das Ergebnis `undefined`, und `<undefined />`
 * beendet das Rendern der GANZEN Dashboard-Seite. Der Typprüfer fängt das
 * nicht, sobald die Art aus einer Server-Antwort stammt statt aus dem
 * Literal — dort ist sie zur Laufzeit ein beliebiger String.
 *
 * Genau dieser Fall stand kurz bevor: Die Aufgabenquelle
 * `rechnung_ueberfaellig` war im Backend fertig, durfte aber nicht
 * registriert werden, weil die Startseite an dem Tag abgestürzt wäre, an dem
 * die erste Rechnung überfällig wird — also genau dann, wenn man sie braucht.
 *
 * Der Rückfall ist bewusst NEUTRAL (`HelpCircle`, kein Alarmzeichen): Eine
 * unbekannte Aufgabenart ist ein Wartungsversäumnis der Oberfläche, keine
 * Störung, über die die Nutzerin sich Sorgen machen soll.
 */
export function taskIcon(kind: TaskKind): LucideIcon {
  return TASK_ICON[kind] ?? HelpCircle;
}

/**
 * Dasselbe für die Bezeichnung — letzter Ausweg ist der rohe Schlüssel.
 *
 * Er ist hässlich, aber lesbar; ein `undefined` im Satz „Bei … werden 25 von
 * 365 gezeigt" wäre es nicht.
 */
export function taskLabel(kind: TaskKind): string {
  return TASK_LABEL[kind] ?? kind;
}

/**
 * Der Punkt vor einer Aufgabe — dieselbe Farbfamilie wie überall.
 *
 * Er ist ZUGABE, nie das alleinige Signal: Daneben steht der Titel, und die
 * Fälligkeit steht ausgeschrieben. Wer nur den Punkt sähe, wüsste nichts.
 */
export const TASK_URGENCY_POINT: Record<Urgency, string> = {
  high: 'bg-einwand-rahmen',
  medium: 'bg-bedenken-rahmen',
  low: 'bg-vorschlag-rahmen',
};
