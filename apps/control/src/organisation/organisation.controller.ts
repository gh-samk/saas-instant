import { Controller, Get, Headers, HttpCode, HttpException, HttpStatus, Param, Post, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { page } from '../consent/pages';
import { WithoutCsrf } from '../common/decorators/without-csrf.decorator';
import { AllowWhileLocked } from '../vault/allow-while-locked.decorator';
import { ContactEmailService } from './contact-email.service';
import { OrganisationSyncService } from './organisation-sync.service';
import { SIGNATURE_HEADER } from './organisation-signature';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isPossibleToken = (value: string): boolean => value.length > 0 && value.length <= 64 && /^[A-Za-z0-9_-]+$/.test(value);

const INVALID = {
  heading: 'Dieser Link gilt nicht mehr.',
  text: 'Bestätigungslinks gelten sieben Tage und lassen sich einmal benutzen. Möglicherweise ist die Frist abgelaufen oder die Adresse ist schon bestätigt.',
};

/**
 * Die Wege des Instanz-Vertrags 2, die ohne Sitzung erreichbar sind:
 *
 * - `POST /organisation/notice/:instanceId`: der signierte Hinweis einer Instanz, dass sich ihre Organisationsdaten
 *   geändert haben. Er trägt keine Daten; danach holt die Verwaltung selbst.
 * - `GET|POST /organisation/confirm/:token`: der Klick der neuen Kontaktadresse (GET zeigt nur die Seite mit dem Knopf,
 *   erst der POST schreibt; Mailscanner rufen Links ungefragt ab).
 */
@Controller('organisation')
export class OrganisationController {
  constructor(
    private readonly sync: OrganisationSyncService,
    private readonly contactEmail: ContactEmailService,
  ) {}

  @WithoutCsrf(
    'Server-zu-Server-Weg: Der Aufrufer ist eine Kundeninstanz ohne Sitzung und Cookie. An die Stelle des CSRF-Tokens tritt ' +
      'die HMAC-Signatur je Instanz mit Zeitstempel und Nonce; die Route wertet keine Sitzung aus.',
  )
  @AllowWhileLocked(
    'Schreibt nur Vormerkungen (Spalten ohne Kundendaten: Kennzeichen, Zeitpunkt, Nonce) und liest keine verschlüsselten Felder. ' +
      'Der Abgleich selbst wartet auf das Entsperren; eine verlorene Meldung wäre eine verlorene Änderung.',
  )
  @Post('notice/:instanceId')
  @HttpCode(202)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async notice(
    @Param('instanceId') instanceId: string,
    @Headers(SIGNATURE_HEADER) signature: string | undefined,
  ): Promise<{ ok: true }> {
    // Eine Antwort für jeden Fehler: unbekannte Instanz, falsche Signatur, Wiederholung.
    if (!UUID.test(instanceId) || !(await this.sync.noticeReceived(instanceId, signature))) {
      throw new HttpException({ errorCode: 'invalid_signature', message: 'Die Meldung wurde abgewiesen.' }, HttpStatus.UNAUTHORIZED);
    }
    return { ok: true };
  }

  @Get('confirm/:token')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  confirmationPage(@Param('token') token: string, @Res() res: Response): void {
    if (!isPossibleToken(token)) return respond(res, HttpStatus.NOT_FOUND, INVALID);
    res
      .status(HttpStatus.OK)
      .type('text/html; charset=utf-8')
      .setHeader('Cache-Control', 'no-store')
      .send(
        page('Noch ein Klick, dann gilt die neue Adresse.', 'Bitte bestätigt, dass diese Adresse die neue Kontaktadresse eurer Organisation werden soll.', {
          action: `/api/organisation/confirm/${encodeURIComponent(token)}`,
          button: 'Ja, diese Adresse gehört uns',
        }),
      );
  }

  @WithoutCsrf(
    'Der Aufrufer ist ein Mensch aus seinem Postfach, ohne Konto und ohne Sitzung. An die Stelle des CSRF-Tokens tritt der ' +
      '256-Bit-Token in der Adresse (einmalig, ablaufend, gehasht gespeichert), wie bei der Bestätigung der Registrierung.',
  )
  @Post('confirm/:token')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async confirmation(@Param('token') token: string, @Res() res: Response): Promise<void> {
    const done = isPossibleToken(token) ? await this.contactEmail.confirm(token) : null;
    if (done === null) return respond(res, HttpStatus.NOT_FOUND, INVALID);
    await this.sync.companyChanged(done.companyId);
    respond(res, HttpStatus.OK, {
      heading: 'Danke, die Adresse ist bestätigt.',
      text: 'Ab jetzt gehen Links und Rechnungen an diese Adresse.',
    });
  }
}

function respond(res: Response, status: HttpStatus, content: { heading: string; text: string }): void {
  res.status(status).type('text/html; charset=utf-8').setHeader('Cache-Control', 'no-store').send(page(content.heading, content.text));
}
