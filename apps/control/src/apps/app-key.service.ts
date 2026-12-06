import { timingSafeEqual } from 'node:crypto';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { generateToken, hashToken } from '../common/one-time-token';
import { PrismaService } from '../prisma/prisma.service';
import { setAppKeyHashes } from '../public/key';
import { AppsService } from './apps.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';

/**
 * Der Anfrage-Schlüssel je App für den öffentlichen Anfrageweg.
 *
 * Er steht NICHT im Manifest (Manifeste enthalten keine Geheimnisse) und nicht im Klartext in der
 * Datenbank: gespeichert wird nur der SHA-256-Hash. Der Schlüssel ist ein 256-Bit-Zufallswert, ein
 * schneller Hash genügt (kein Passwort). Der Klartext erscheint genau einmal – in der Antwort der
 * Erzeugung/Rotation. Rotieren macht den alten Schlüssel sofort ungültig.
 */
@Injectable()
export class AppKeyService implements OnModuleInit {
  private readonly logger = new Logger(AppKeyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly apps: AppsService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.apps.ready();
    await this.loadRegistry();
  }

  /** Erzeugt den Schlüssel einer aktiven App neu (erste Einrichtung und Rotation sind dasselbe). */
  async rotate(
    slug: string,
    actor: { userId: string | null; name: string },
    source: InquirySource,
  ): Promise<{ slug: string; key: string; rotatedAt: string }> {
    const app = await this.prisma.app.findFirst({ where: { slug, active: true }, select: { id: true } });
    if (app === null) throw new AppNotFoundError(slug);
    const key = generateToken();
    const rotatedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.app.update({
        where: { id: app.id },
        data: { inquiryKeyHash: hashToken(key), inquiryKeyRotatedAt: rotatedAt },
      });
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.appInquiryKeyRotated,
          objectType: 'App',
          objectId: app.id,
          // Nie der Schlüssel: das Audit-Log hat keinen Löschweg.
          afterValue: { app: slug },
          ...source,
        },
        tx,
      );
    });
    // Der Hash ist schon gespeichert: scheitert nur das Nachladen, darf der Klartext (einmalig) nicht verloren gehen.
    try {
      await this.loadRegistry();
    } catch (f) {
      this.logger.error(`Schlüsselregister nach der Rotation von ${slug} nicht neu geladen: ${f instanceof Error ? f.message : 'unbekannt'}`);
    }
    return { slug, key, rotatedAt: rotatedAt.toISOString() };
  }

  /**
   * Prüft den mitgeschickten Schlüssel gegen den der genannten App.
   *
   * Unbekannte, inaktive und schlüssellose App sind von einem falschen Schlüssel nicht zu unterscheiden
   * (kein Aufzählen von Apps); der Vergleich läuft in jedem Fall über zwei gleich lange Hashes.
   */
  async verify(slug: string, included: string | undefined): Promise<boolean> {
    const app = await this.prisma.app.findFirst({
      where: { slug, active: true },
      select: { inquiryKeyHash: true },
    });
    const expected = app?.inquiryKeyHash ?? hashToken('');
    const given = hashToken(included ?? '');
    const same = timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    return same && app?.inquiryKeyHash != null && (included ?? '') !== '';
  }

  private async loadRegistry(): Promise<void> {
    const rows = await this.prisma.app.findMany({
      where: { active: true, inquiryKeyHash: { not: null } },
      select: { inquiryKeyHash: true },
    });
    setAppKeyHashes(rows.map((r) => r.inquiryKeyHash as string));
  }
}
