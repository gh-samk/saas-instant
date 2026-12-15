import type { PaymentMethod } from '.prisma/control-client';
import {
  ORGANISATION_FIELDS,
  dateStringFromDate,
  maskIban,
  normalizeIban,
  toDate,
  unitOf,
  type Flat,
} from '@saas-instant/shared';

/** Organisation → flacher Stand. Die IBAN steht darin nur maskiert: aus diesem Stand kann sie nie hinausgehen. */
export function companyFlat(company: Record<string, unknown>): Flat {
  const flat: Flat = {};
  for (const field of ORGANISATION_FIELDS) {
    const value = company[field.column];
    if (field.kind === 'iban') flat[field.path] = maskIban(typeof value === 'string' ? value : null);
    else if (value instanceof Date) flat[field.path] = field.kind === 'day' ? dateStringFromDate(value) : value.toISOString();
    else flat[field.path] = typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  }
  return flat;
}

/**
 * Was an der Organisation zu schreiben ist, wenn die Einheiten `units` aus `theirs` übernommen werden. Die volle IBAN
 * kommt aus dem Dokument der Instanz (`rawIban`); fehlt sie dort, bleibt die gespeicherte unberührt.
 */
export function companyChanges(theirs: Flat, units: readonly string[], rawIban: string | null): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const field of ORGANISATION_FIELDS) {
    if (!units.includes(unitOf(field))) continue;
    const value = theirs[field.path] ?? null;
    if (field.kind === 'iban') {
      if (rawIban !== null) data[field.column] = normalizeIban(rawIban);
    } else if (field.kind === 'datetime') data[field.column] = value === null ? null : new Date(value);
    else if (field.kind === 'day') data[field.column] = value === null ? null : toDate(value);
    else data[field.column] = value as (PaymentMethod | string | null);
  }
  return data;
}
