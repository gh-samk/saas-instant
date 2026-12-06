import { HttpStatus } from '@nestjs/common';
import { BusinessError } from '../common/errors/business-error';

/** Es gibt kein Abo mit dieser Kennung (oder die Organisation hat keins für diese App). */
export class SubscriptionNotFoundError extends BusinessError {
  constructor() {
    super(
      'subscription_not_found',
      'Dieses Abo gibt es nicht (mehr).',
      HttpStatus.NOT_FOUND,
    );
  }
}

/** Die App ist unbekannt oder inaktiv. */
export class AppNotFoundError extends BusinessError {
  constructor(slug: string) {
    super(
      'app_not_found',
      'Diese App gibt es nicht oder sie ist nicht aktiv.',
      HttpStatus.NOT_FOUND,
      { slug },
    );
  }
}

/** Beim Anlegen sind nur Anfrage und Demo erlaubt; alles andere ist ein Phasenwechsel mit seinen Regeln. */
export class SubscriptionPhaseNotAllowedError extends BusinessError {
  constructor(phase: string) {
    super(
      'subscription_phase_not_allowed',
      'Ein neues Abo beginnt als Anfrage oder Demo. Weitere Phasen setzt der Phasenwechsel.',
      HttpStatus.UNPROCESSABLE_ENTITY,
      { phase },
    );
  }
}

/** `paused` setzt und hebt nur die Automatik; von Hand geht weder hinein noch aus der Pause heraus, außer nach `ended` und `exempt`. */
export class PhaseTransitionInvalidError extends BusinessError {
  constructor(from: string, to: string) {
    super(
      'phase_transition_invalid',
      'Die Pause setzt und hebt das System selbst (Rechnung überfällig, Zahlung vermerkt); von Hand sind aus der Pause nur „Beendet“ und „Beitragsbefreit“ möglich.',
      HttpStatus.UNPROCESSABLE_ENTITY,
      { from, to },
    );
  }
}

/** Die Organisation hat für diese App schon ein Abo. */
export class SubscriptionExistsError extends BusinessError {
  constructor() {
    super(
      'subscription_exists',
      'Die Organisation hat für diese App bereits ein Abo.',
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * Die Anfrage nennt keine App, die Organisation hat aber mehrere Abos.
 * Die heutige Oberfläche kennt keine App-Auswahl; sie arbeitet mit genau einem Abo.
 */
export class SubscriptionAmbiguousError extends BusinessError {
  constructor() {
    super(
      'subscription_ambiguous',
      'Die Organisation hat mehrere Abos. Bitte die App angeben.',
      HttpStatus.CONFLICT,
    );
  }
}

/** `exempt` setzt ausschließlich das Personal von Hand; kein Zeitplan, keine Anfrage, kein Dienst. */
export class ExemptOnlyManualError extends BusinessError {
  constructor() {
    super(
      'exempt_only_manual',
      'Beitragsbefreiung wird nur von Hand durch angemeldetes Personal gesetzt.',
      HttpStatus.FORBIDDEN,
    );
  }
}

/** Die Demo dieser App ist abgeschaltet. */
export class DemoDisabledError extends BusinessError {
  constructor(slug: string) {
    super(
      'demo_disabled',
      'Für diese App ist die Demo abgeschaltet.',
      HttpStatus.UNPROCESSABLE_ENTITY,
      { slug },
    );
  }
}

/** Die Testphase lässt sich nur in der Phase Testphase verlängern. */
export class TrialExtensionNotAllowedError extends BusinessError {
  constructor(message: string, status: HttpStatus = HttpStatus.UNPROCESSABLE_ENTITY) {
    super('trial_extension_not_allowed', message, status);
  }
}

/** Die Bestätigungsmail für dieses Abo ging zu oft oder zu kurz hintereinander hinaus. */
export class ConfirmationThrottledError extends BusinessError {
  constructor(message: string) {
    super('confirmation_throttled', message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** Das Abo wartet auf die Freigabe: nur Freigeben oder Ablehnen entscheidet, nicht der Phasenwechsel und keine Instanz. */
export class AwaitingApprovalError extends BusinessError {
  constructor() {
    super(
      'awaiting_approval',
      'Diese Buchung wartet auf die Freigabe. Bitte freigeben oder ablehnen – ein Phasenwechsel oder eine Instanz von Hand ist erst danach möglich.',
      HttpStatus.CONFLICT,
    );
  }
}

/** Das Abo wartet nicht (mehr) auf die Freigabe – etwa, weil jemand anderes schon entschieden hat. */
export class NotAwaitingApprovalError extends BusinessError {
  constructor() {
    super(
      'not_awaiting_approval',
      'Dieses Abo wartet nicht auf eine Freigabe (mehr). Bitte neu laden.',
      HttpStatus.CONFLICT,
    );
  }
}

/** Für dieses Abo lässt sich keine Bestätigungsmail auslösen (andere Phase oder schon bestätigt). */
export class ConfirmationNotPossibleError extends BusinessError {
  constructor(message: string) {
    super('confirmation_not_possible', message, HttpStatus.UNPROCESSABLE_ENTITY);
  }
}

/** Ein zahlendes Abo braucht eine Preisstufe (oder einen abweichenden Betrag), sonst lässt sich nichts abrechnen. */
export class PriceTierRequiredError extends BusinessError {
  constructor() {
    super(
      'price_tier_required',
      'Für ein zahlendes Abo braucht es eine Preisstufe oder einen abweichenden Betrag. Hat die App noch keine Preise, zuerst in den App-Einstellungen Preise speichern.',
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
