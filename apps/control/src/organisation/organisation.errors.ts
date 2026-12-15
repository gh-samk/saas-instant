import { HttpStatus } from '@nestjs/common';
import { BusinessError } from '../common/errors/business-error';

/** Die Adresse ist schon die Kontaktadresse einer anderen Organisation; eine Adresse gehört zu genau einer. */
export class ContactEmailTakenError extends BusinessError {
  constructor() {
    super(
      'contact_email_taken',
      'Diese E-Mail-Adresse ist schon die Kontaktadresse einer anderen Organisation. Eine Adresse gehört zu genau einer Organisation.',
      HttpStatus.CONFLICT,
    );
  }
}

/** Verletzt der Fehler den Eindeutigkeitsindex der Kontaktadresse (Prisma `P2002` auf `contactEmailIdx`)? Dann ist sie vergeben. */
export function isContactEmailConflict(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { target?: unknown } } | null;
  return e?.code === 'P2002' && JSON.stringify(e.meta?.target ?? '').includes('contactEmailIdx');
}

/** „Vertrag prüfen" gibt es nur für Apps, deren Manifest `provisioning.contract: 2` erklärt. */
export class ContractNotDeclaredError extends BusinessError {
  constructor(appSlug: string) {
    super(
      'contract_not_declared',
      'Diese App erklärt im Manifest nicht den Instanz-Vertrag 2 (provisioning.contract: 2); es gibt nichts zu prüfen.',
      HttpStatus.BAD_REQUEST,
      { app: appSlug },
    );
  }
}

/** Die Adresse der Probe-Instanz ist nicht zulässig (nur https, ohne Zugangsdaten in der Adresse). */
export class ProbeAddressInvalidError extends BusinessError {
  constructor() {
    super(
      'probe_address_invalid',
      'Die Adresse der Probe-Instanz muss mit https:// beginnen (http nur für localhost) und darf keine Zugangsdaten enthalten.',
      HttpStatus.BAD_REQUEST,
    );
  }
}
