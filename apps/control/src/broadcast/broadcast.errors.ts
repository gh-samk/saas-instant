import { HttpStatus } from '@nestjs/common';
import { BusinessError } from '../common/errors/business-error';

/** Das Absenden passt nicht zur Vorschau (Inhalt verändert, abgelaufen oder von jemand anderem): erst neu ansehen. */
export class PreviewMismatchError extends BusinessError {
  constructor() {
    super(
      'vorschau_abweichend',
      'Die Vorschau passt nicht mehr zu dem, was abgeschickt werden soll, oder ist abgelaufen. ' +
        'Bitte die Vorschau neu erstellen. Es wurde nichts eingestellt.',
      HttpStatus.CONFLICT,
    );
  }
}

/** Für diese App gibt es keine Organisation mit laufendem oder pausiertem Abo und bestätigter Kontaktadresse. */
export class NoRecipientError extends BusinessError {
  constructor() {
    super(
      'keine_empfaenger',
      'Für diese App gibt es keine Organisation mit laufendem oder pausiertem Abo und bestätigter Kontaktadresse. ' +
        'Es wurde nichts eingestellt.',
      HttpStatus.CONFLICT,
    );
  }
}
