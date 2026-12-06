import type { Provisioner } from './provisioner';

/** Für den Anbieternamen einer Instanz ist keiner eingetragen. */
export class UnknownProviderError extends Error {
  constructor(readonly provider: string) {
    super(`Unbekannter Anbieter „${provider}".`);
    this.name = 'UnknownProviderError';
  }
}

export interface ProviderEntry {
  name: string;
  provisioner: Provisioner;
  /** `false`, solange dem Anbieter die Zugangsdaten fehlen (jeder Aufruf scheitert dann fachlich). */
  configured: boolean;
}

/**
 * Liefert den `Provisioner` je Anbietername; gewählt wird je Instanz über
 * `instance.provider`. Der erste Eintrag ist der Anbieter für NEUE Instanzen
 * (er passt zur Vorgabe der Spalte `Instance.provider`).
 */
export class ProvisionerRegistry {
  private readonly byName = new Map<string, ProviderEntry>();

  constructor(entries: ProviderEntry[]) {
    if (entries.length === 0) throw new Error('Mindestens ein Anbieter muss eingetragen sein.');
    for (const entry of entries) this.byName.set(entry.name, entry);
  }

  /** Der Anbieter einer Instanz; wirft `UnknownProviderError` bei unbekanntem Namen. */
  get(name: string): Provisioner {
    return this.entry(name).provisioner;
  }

  /** Ein unbekannter Name gilt als nicht eingerichtet (kein Fehler: dient Prüfungen vor dem Anlegen). */
  isConfigured(name: string): boolean {
    return this.byName.get(name)?.configured ?? false;
  }

  /** Der Anbieter für neue Instanzen. */
  defaultName(): string {
    return this.names()[0];
  }

  names(): string[] {
    return [...this.byName.keys()];
  }

  private entry(name: string): ProviderEntry {
    const found = this.byName.get(name);
    if (found === undefined) throw new UnknownProviderError(name);
    return found;
  }
}
