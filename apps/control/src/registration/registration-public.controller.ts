import { Controller, Get, HttpStatus, Param, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { page } from '../consent/pages';
import { WithoutCsrf } from '../common/decorators/without-csrf.decorator';
import { sourceFrom } from '../common/inquiry-source';
import { RegistrationService } from './registration.service';

/** 32 Zufallsbytes als base64url sind 43 Zeichen; mehr ist kein Token (wie an Einwilligung und Aufnahmeformular). */
const TOKEN_MAX = 64;
const isPossibleToken = (value: string): boolean =>
  value.length > 0 && value.length <= TOKEN_MAX && /^[A-Za-z0-9_-]+$/.test(value);

const INVALID = {
  heading: 'Dieser Link gilt nicht mehr.',
  text:
    'Bestätigungslinks gelten sieben Tage und lassen sich einmal benutzen. Möglicherweise ist die Frist abgelaufen ' +
    'oder die Adresse ist schon bestätigt.\n\nFrage einfach noch einmal an — wir schicken einen neuen.',
};

/**
 * DER BESTÄTIGUNGSLINK AUS DEM POSTFACH (Double-Opt-in einer Testphase-, Buchungs- oder Demo-Registrierung).
 *
 * Kein Konto, keine Sitzung: An ihre Stelle tritt der 256-Bit-Token in der Adresse, gehasht gespeichert, einmalig
 * und ablaufend. Der GET zeigt nur eine Seite mit einem Knopf — erst der POST schreibt. Mailscanner rufen Links
 * ungefragt ab; ein schreibender GET belegte sonst den Scanner statt der Inhaberin der Adresse (wie bei der
 * Einwilligung, [A.13]). Nach dem POST geht es per Weiterleitung zum Erfassungsbogen.
 */
@Controller('registration')
export class RegistrationPublicController {
  constructor(private readonly registration: RegistrationService) {}

  @Get('confirm/:token')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  confirmationPage(@Param('token') token: string, @Res() res: Response): void {
    if (!isPossibleToken(token)) {
      respond(res, HttpStatus.NOT_FOUND, INVALID);
      return;
    }
    res
      .status(HttpStatus.OK)
      .type('text/html; charset=utf-8')
      .setHeader('Cache-Control', 'no-store')
      .send(
        page(
          'Noch ein Klick, dann geht es weiter.',
          'Bitte bestätigt, dass die Anfrage von euch kommt. Danach folgen ein paar Angaben zu eurer Organisation.',
          { action: `/api/registration/confirm/${encodeURIComponent(token)}`, button: 'Ja, die Anfrage ist von uns' },
        ),
      );
  }

  @WithoutCsrf(
    'Der Aufrufer ist ein Mensch aus seinem Postfach, ohne Konto und ohne Sitzung — es gibt keine fremde Sitzung, ' +
      'die sich missbrauchen liesse. An die Stelle des CSRF-Tokens tritt der 256-Bit-Token in der Adresse (einmalig, ' +
      'ablaufend, gehasht gespeichert). Dieselbe Abwaegung wie bei der Bestaetigung der Einwilligung.',
  )
  @Post('confirm/:token')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async confirmation(
    @Param('token') token: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (!isPossibleToken(token)) {
      respond(res, HttpStatus.NOT_FOUND, INVALID);
      return;
    }
    const result = await this.registration.confirm(token, sourceFrom(req));
    if (result.kind === 'invalid') {
      respond(res, HttpStatus.NOT_FOUND, INVALID);
    } else if (result.kind === 'demo') {
      respond(res, HttpStatus.OK, {
        heading: 'Danke — die Adresse ist bestätigt.',
        text: result.sent
          ? 'Die Zugangsdaten zur Demo kommen gleich per Mail.'
          : 'Die Zugangsdaten zur Demo konnten gerade nicht verschickt werden. Wir melden uns bei euch.',
      });
    } else {
      // 303: Der Browser holt den Erfassungsbogen per GET; der Token dort ist ein anderer als dieser.
      res
        .status(HttpStatus.SEE_OTHER)
        .setHeader('Cache-Control', 'no-store')
        .setHeader('Location', `/api/intake/${encodeURIComponent(result.intakeToken)}`)
        .end();
    }
  }
}

function respond(res: Response, status: HttpStatus, content: { heading: string; text: string }): void {
  res
    .status(status)
    .type('text/html; charset=utf-8')
    .setHeader('Cache-Control', 'no-store')
    .send(page(content.heading, content.text));
}
