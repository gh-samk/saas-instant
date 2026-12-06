import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  CompanyCreateDto,
  CompanyUpdateDto,
} from './company.dto';
import { SubscriptionUpdateDto } from '../../subscriptions/dto/subscription.dto';

/** Prüft wie die globale ValidationPipe: fremde Felder sind verboten. */
function check<T extends object>(
  classValue: new () => T,
  raw: Record<string, unknown>,
) {
  const dto = plainToInstance(classValue, raw, {
    enableImplicitConversion: false,
  });
  return validateSync(dto as object, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
}

describe('OrganisationAnlegenDto', () => {
  it('verlangt einen Namen', () => {
    const error = check(CompanyCreateDto, {});
    expect(error.map((f) => f.property)).toContain('name');
  });

  it('nimmt Status-, Preis- und Startfelder nicht mehr an — sie gehören zum Abo', () => {
    for (const field of ['status', 'priceTier', 'paymentInterval', 'instanceStartDate', 'customAmount']) {
      const error = check(CompanyCreateDto, { name: 'Solawi', [field]: 'x' });
      expect(error.map((f) => f.property)).toContain(field);
    }
  });

  it('nimmt den früheren PILOTBESCHLUSS nicht mehr entgegen', () => {
    const error = check(CompanyCreateDto, {
      name: 'Solawi',
      pilotDecisionDate: '2026-03-12',
    });
    expect(error).not.toHaveLength(0);
  });
});

describe('OrganisationBearbeitenDto', () => {
  it('lässt den Status NICHT als Feld-Update durch', () => {
    // Sonst ließe sich die Notiz- und Nachweispflicht des Statuswechsels
    // schlicht umgehen.
    const error = check(CompanyUpdateDto, { status: 'paying' });
    expect(error).not.toHaveLength(0);
  });

  it('lässt die Ansprechpartnerin NICHT als Feld-Update durch', () => {
    const error = check(CompanyUpdateDto, {
      contactName: 'Tim Roth',
    });
    expect(error).not.toHaveLength(0);
  });

  it('erlaubt das Leeren eines Feldes', () => {
    expect(check(CompanyUpdateDto, { city: null })).toHaveLength(0);
  });

  it('lässt einen leeren Namen nicht zu', () => {
    const error = check(CompanyUpdateDto, { name: '' });
    expect(error.map((f) => f.property)).toContain('name');
  });
});

describe('SubscriptionUpdateDto', () => {
  it('kennt nur die sechs Phasen des Datenmodells', () => {
    for (const phase of ['inquiry', 'demo', 'trial', 'paying', 'exempt', 'ended']) {
      expect(check(SubscriptionUpdateDto, { phase })).toHaveLength(0);
    }
    for (const phase of ['pilot_approved', 'pilot_running', 'review_pending', 'dormant', 'erfunden']) {
      expect(check(SubscriptionUpdateDto, { phase })).not.toHaveLength(0);
    }
  });

  it('nimmt Tagesdaten an und weist Zeitstempel und unmögliche Daten ab', () => {
    expect(check(SubscriptionUpdateDto, { startedAt: '2026-03-12' })).toHaveLength(0);
    for (const startedAt of ['2026-03-12T00:00:00.000Z', '2026-02-30']) {
      expect(check(SubscriptionUpdateDto, { startedAt }).map((f) => f.property)).toContain(
        'startedAt',
      );
    }
  });

  it('lässt den abweichenden Betrag nicht durch — er liegt hinter dem zweiten Faktor', () => {
    expect(check(SubscriptionUpdateDto, { customAmount: 10 })).not.toHaveLength(0);
  });
});

describe('E-Rechnung: Käuferart, USt-IdNr., Leitweg-ID, elektronische Adresse', () => {
  it('nimmt alle fünf Felder beim Anlegen und Ändern an', () => {
    const fields = {
      buyerType: 'authority',
      vatId: 'DE811111111',
      buyerReference: '991-12345-67',
      electronicAddress: '991-12345-67',
      electronicAddressScheme: '0204',
    };
    expect(check(CompanyCreateDto, { name: 'Stadt Weimar', ...fields })).toHaveLength(0);
    expect(check(CompanyUpdateDto, fields)).toHaveLength(0);
  });

  it.each(['business', 'authority', 'consumer'])('erlaubt buyerType %s', (buyerType) => {
    expect(check(CompanyUpdateDto, { buyerType })).toHaveLength(0);
  });

  it('weist eine unbekannte Käuferart, ein unbekanntes Schema und eine krumme USt-IdNr. ab', () => {
    expect(check(CompanyUpdateDto, { buyerType: 'verein' }).map((f) => f.property)).toContain('buyerType');
    expect(
      check(CompanyUpdateDto, { electronicAddressScheme: 'XX' }).map((f) => f.property),
    ).toContain('electronicAddressScheme');
    expect(check(CompanyUpdateDto, { vatId: '12345' }).map((f) => f.property)).toContain('vatId');
    expect(check(CompanyUpdateDto, { vatId: 'de 811' }).map((f) => f.property)).toContain('vatId');
  });

  it('begrenzt die Leitweg-ID auf 46 Zeichen', () => {
    expect(check(CompanyUpdateDto, { buyerReference: 'x'.repeat(46) })).toHaveLength(0);
    expect(
      check(CompanyUpdateDto, { buyerReference: 'x'.repeat(47) }).map((f) => f.property),
    ).toContain('buyerReference');
  });
});
