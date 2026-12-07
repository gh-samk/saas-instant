import { HttpStatus } from '@nestjs/common';
import { BusinessError } from '../common/errors/business-error';

/** Für diese Instanz läuft schon ein Update (die Sperre ist gesetzt). */
export class UpdateRunningError extends BusinessError {
  constructor() {
    super('update_running', 'Für diese Instanz läuft bereits ein Update.', HttpStatus.CONFLICT);
  }
}

/** Es ist keine Version der App bekannt, auf die sich aktualisieren ließe. */
export class NoVersionKnownError extends BusinessError {
  constructor() {
    super(
      'update_no_version',
      'Für diese App ist keine Version bekannt. Prüfe die Release-Quelle im Manifest und lass die Versionen neu ermitteln.',
      HttpStatus.CONFLICT,
    );
  }
}

/** Das letzte Update ist gescheitert; ein neues überschreibt womöglich die Sicherung davor (eine je Instanz und Tag). */
export class UpdateFailedUnconfirmedError extends BusinessError {
  constructor() {
    super(
      'update_failed_unconfirmed',
      'Das letzte Update dieser Instanz ist gescheitert. Ein neues Update kann die Sicherung vor dem gescheiterten überschreiben (eine Sicherung je Instanz und Tag). Sichere sie vorher oder bestätige ausdrücklich.',
      HttpStatus.CONFLICT,
    );
  }
}

/** Die gewünschte Version ist kein Release-Tag der App. */
export class UnknownVersionError extends BusinessError {
  constructor(version: string) {
    super('version_unknown', `Die Version ${version} gibt es für diese App nicht. Bitte eine der angebotenen Versionen wählen.`, HttpStatus.BAD_REQUEST);
  }
}

/** Die Instanz läuft schon auf der neuesten Version. */
export class UpdateNotNeededError extends BusinessError {
  constructor() {
    super('update_not_needed', 'Die Instanz läuft bereits auf der neuesten Version.', HttpStatus.CONFLICT);
  }
}

/** Die Release-Quelle der App ist nicht abfragbar (keine https-Adresse im Manifest oder der Abruf scheiterte). */
export class ReleaseSourceError extends BusinessError {
  constructor(reason: string) {
    super('release_source_unavailable', reason, HttpStatus.BAD_GATEWAY);
  }
}
