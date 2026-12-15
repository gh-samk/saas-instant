import { BusinessError } from '../../common/errors/business-error';
import { appNameFrom } from './issuer-mapping';

const LAYOUT = {
  legalForm: 'gmbh',
  blocks: { companyLines: [], contactLines: [], bankLines: [], legalLines: [] },
  legalAddition: '',
};

describe('App-Name aus dem Beleg-Schnappschuss', () => {
  it('liest den eingefrorenen Namen', () => {
    expect(appNameFrom({ ...LAYOUT, appName: 'Termind' })).toBe('Termind');
  });

  it('wirft, wenn der Name im Schnappschuss fehlt, statt auf die App zurückzugreifen', () => {
    expect(() => appNameFrom(LAYOUT)).toThrow(BusinessError);
    expect(() => appNameFrom(null)).toThrow(BusinessError);
  });
});
