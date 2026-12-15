import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { ProbeAddressInvalidError } from './organisation.errors';

/**
 * Welche Adressen eine von Menschen genannte Ziel-URL (Probe-Instanz bei „Vertrag prüfen") NIE treffen darf: interne
 * Netze, Loopback, Link-Local (damit auch die Metadaten-Adresse 169.254.169.254), CGNAT (100.64.0.0/10, darin
 * 100.100.100.200), IPv6-ULA (fc00::/7, darin fd00:ec2::254) und Reserviertes. Geprüft wird auf der AUFGELÖSTEN Adresse.
 */
const forbidden = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) forbidden.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]] as const) {
  forbidden.addSubnet(net, prefix, 'ipv6');
}

export function isForbiddenAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped ? mapped[1] : address;
  const family = isIP(ip);
  if (family === 0) return true;
  return forbidden.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Loopback ist nur außerhalb des Betriebs erlaubt (Entwicklung, Tests). */
export const loopbackAllowed = (): boolean => process.env['NODE_ENV'] !== 'production';

export type Resolve = (host: string) => Promise<string[]>;
export const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address);

/** Wirft `ProbeAddressInvalidError`, wenn die URL kein zulässiges Ziel ist. Gibt die geprüfte URL zurück. */
export async function assertAllowedTarget(raw: string, resolve: Resolve = resolveAll): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProbeAddressInvalidError();
  }
  const loopback = LOOPBACK.has(url.hostname) && loopbackAllowed();
  if (url.username !== '' || url.password !== '' || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new ProbeAddressInvalidError();
  }
  if (loopback) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new ProbeAddressInvalidError();
  let addresses: string[];
  try {
    addresses = isIP(host) !== 0 ? [host] : await resolve(host);
  } catch {
    throw new ProbeAddressInvalidError();
  }
  if (addresses.length === 0 || addresses.some(isForbiddenAddress)) throw new ProbeAddressInvalidError();
  return url;
}
