import { Body, Controller, Get, HttpStatus, Param, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { page } from '../common/pages';
import { WithoutCsrf } from '../common/decorators/without-csrf.decorator';
import { sourceFrom } from '../common/inquiry-source';
import { PAID_TERMS, acceptedTerms } from './paid-terms';
import { RegistrationService } from './registration.service';

/** 32 Zufallsbytes als base64url sind 43 Zeichen; mehr ist kein Token. */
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
 * ungefragt ab; ein schreibender GET belegte sonst den Scanner statt der Inhaberin der Adresse.
 */
@Controller('registration')
export class RegistrationPublicController {
  constructor(private readonly registration: RegistrationService) {}

  @Get('confirm/:token')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async confirmationPage(@Param('token') token: string, @Res() res: Response): Promise<void> {
    if (!isPossibleToken(token)) {
      respond(res, HttpStatus.NOT_FOUND, INVALID);
      return;
    }
    sendConfirmationForm(res, HttpStatus.OK, token, await this.registration.paidTerms(token));
  }

  @WithoutCsrf(
    'Der Aufrufer ist ein Mensch aus seinem Postfach, ohne Konto und ohne Sitzung — es gibt keine fremde Sitzung, ' +
      'die sich missbrauchen liesse. An die Stelle des CSRF-Tokens tritt der 256-Bit-Token in der Adresse (einmalig, ' +
      'ablaufend, gehasht gespeichert). Dieselbe Abwaegung gilt fuer jeden Link aus dem Postfach.',
  )
  @Post('confirm/:token')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async confirmation(
    @Param('token') token: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (!isPossibleToken(token)) {
      respond(res, HttpStatus.NOT_FOUND, INVALID);
      return;
    }
    const result = await this.registration.confirm(token, sourceFrom(req), acceptedTerms(body));
    if (result.kind === 'terms_missing') {
      sendConfirmationForm(res, HttpStatus.BAD_REQUEST, token, await this.registration.paidTerms(token), 'Bitte nehmt die AGB und den AVV an, sonst können wir die Buchung nicht bestätigen.');
    } else if (result.kind === 'invalid') {
      respond(res, HttpStatus.NOT_FOUND, INVALID);
    } else if (result.kind === 'demo') {
      respond(res, HttpStatus.OK, {
        heading: 'Danke — die Adresse ist bestätigt.',
        text: result.sent
          ? 'Die Zugangsdaten zur Demo kommen gleich per Mail.'
          : 'Die Zugangsdaten zur Demo konnten gerade nicht verschickt werden. Wir melden uns bei euch.',
      });
    } else {
      respond(res, HttpStatus.OK, {
        heading: 'Danke — die Adresse ist bestätigt.',
        text: result.booking
          ? 'Wir prüfen eure Buchung und melden uns bei euch.'
          : 'Eure Instanz wird eingerichtet. Die Einladung kommt per Mail.',
      });
    }
  }
}

/** Die Seite mit dem Knopf; bei zahlender Buchung zusätzlich die beiden Häkchen (AGB, AVV). */
function sendConfirmationForm(res: Response, status: HttpStatus, token: string, terms: { links: { text: string; url: string }[] } | null, error?: string): void {
  res
    .status(status)
    .type('text/html; charset=utf-8')
    .setHeader('Cache-Control', 'no-store')
    .send(
      page('Noch ein Klick, dann geht es weiter.', 'Bitte bestätigt, dass die Anfrage von euch kommt.', {
        action: `/api/registration/confirm/${encodeURIComponent(token)}`,
        button: 'Ja, die Anfrage ist von uns',
        ...(terms ? { checkboxes: PAID_TERMS.map((term) => ({ name: term.name, label: term.label })), links: terms.links } : {}),
        ...(error ? { error } : {}),
      }),
    );
}

function respond(res: Response, status: HttpStatus, content: { heading: string; text: string }): void {
  res
    .status(status)
    .type('text/html; charset=utf-8')
    .setHeader('Cache-Control', 'no-store')
    .send(page(content.heading, content.text));
}
