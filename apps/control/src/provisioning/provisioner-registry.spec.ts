import type { Provisioner } from './provisioner';
import { ProvisionerRegistry, UnknownProviderError } from './provisioner-registry';

const fake = (name: string) => ({ name }) as unknown as Provisioner;

describe('ProvisionerRegistry', () => {
  const first = fake('erster');
  const second = fake('zweiter');
  const registry = new ProvisionerRegistry([
    { name: 'a', provisioner: first, configured: true },
    { name: 'b', provisioner: second, configured: false },
  ]);

  it('liefert den Provisioner je Anbietername', () => {
    expect(registry.get('a')).toBe(first);
    expect(registry.get('b')).toBe(second);
  });

  it('nimmt für neue Instanzen den ersten Eintrag', () => {
    expect(registry.defaultName()).toBe('a');
    expect(registry.names()).toEqual(['a', 'b']);
  });

  it('weiss je Anbieter, ob er eingerichtet ist', () => {
    expect(registry.isConfigured('a')).toBe(true);
    expect(registry.isConfigured('b')).toBe(false);
  });

  it('wirft bei unbekanntem Namen, statt still einen anderen Anbieter zu nehmen', () => {
    expect(() => registry.get('c')).toThrow(UnknownProviderError);
    expect(registry.isConfigured('c')).toBe(false);
  });

  it('verlangt mindestens einen Anbieter', () => {
    expect(() => new ProvisionerRegistry([])).toThrow();
  });
});
