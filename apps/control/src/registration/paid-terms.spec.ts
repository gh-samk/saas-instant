import { termsProof } from './paid-terms';

describe('Fassungskennung der Bedingungen', () => {
  const AGB = { text: 'AGB', url: 'https://example.org/agb-2026' };
  const AVV = { text: 'AVV', url: 'https://example.org/avv-2026' };
  const IMPRESSUM = { text: 'Impressum', url: 'https://example.org/impressum' };

  it('ist stabil und hängt nur an Wortlaut und AGB/AVV-Verweisen', () => {
    expect(termsProof([AGB, AVV]).termsEdition).toMatch(/^[0-9a-f]{64}$/);
    expect(termsProof([AGB, AVV, IMPRESSUM]).termsEdition).toBe(termsProof([AGB, AVV]).termsEdition);
    expect(termsProof([AGB, AVV, IMPRESSUM]).termsLinks).toEqual([AGB, AVV]);
  });

  it('ändert sich, wenn sich ein Verweis ändert, und ist auch ohne Verweise vorhanden', () => {
    expect(termsProof([{ ...AGB, url: 'https://example.org/agb-2027' }, AVV]).termsEdition).not.toBe(termsProof([AGB, AVV]).termsEdition);
    expect(termsProof([]).termsEdition).not.toBe(termsProof([AGB]).termsEdition);
    expect(termsProof([]).accepted).toHaveLength(2);
  });
});
