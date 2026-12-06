import type { DbClient } from '../prisma/db-client';
import type { SentMail } from './mail.service';

/**
 * Schreibt den Nachweis einer verschickten Kundenmail ins Mail-Protokoll: tatsächlicher Betreff und gerenderter Text,
 * Link und Passwort durch eine Marke ersetzt (`SentMail.snapshot`). Erst NACH dem Versand aufrufen; die Zeile steht
 * dann als gesendet da. Der Aufrufer fängt Fehler ab — ein fehlender Nachweis ändert nichts am Versand.
 */
export async function recordSentMail(
  db: DbClient,
  entry: { companyId: string; appSlug?: string; email: string; mail: SentMail },
): Promise<void> {
  const app = entry.appSlug
    ? await db.app.findUnique({ where: { slug: entry.appSlug }, select: { id: true } })
    : null;
  await db.mailDelivery.create({
    data: {
      companyId: entry.companyId,
      appId: app?.id ?? null,
      recipientAddress: entry.email,
      channel: 'transactional',
      subject: entry.mail.subject,
      contentSnapshot: entry.mail.snapshot,
      deliveryStatus: 'sent',
      sentAt: new Date(),
    },
  });
}
