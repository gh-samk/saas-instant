/**
 * NORMALISIERUNG DER ADRESSE: Ohne sie wären „Anna@Example.com", „anna@example.com" und
 * „ anna@example.com " drei Adressen.
 *
 * BEWUSST NUR Rand-Leerzeichen und Kleinschreibung. Keine Punkte im lokalen
 * Teil entfernen, keine „+…"-Zusätze abschneiden: Das sind bei Gmail und nur
 * bei Gmail dieselbe Adresse; als allgemeine Regel angewandt legte es fremde
 * Postfächer zusammen. Der lokale Teil gehört dem empfangenden Server.
 */
export function normalizeAddress(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Grobe Plausibilitätsprüfung. Die eigentliche Validierung macht
 * `class-validator` am DTO; das hier ist die zweite Linie für alles, was
 * nicht über ein DTO hereinkommt (CLI, Import, Test).
 */
export function isPlausibleAddress(raw: string): boolean {
  const address = normalizeAddress(raw);
  if (address.length < 6 || address.length > 254) return false;
  return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(address);
}
