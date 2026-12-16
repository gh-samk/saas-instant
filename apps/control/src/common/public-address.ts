/**
 * Adresse der Verwaltung beim Start prüfen (nur NODE_ENV=production).
 *
 * Die Coolify-Vorlage lässt `CONTROL_APP_URL` und `CONTROL_RP_ID` leer, damit keine echte
 * Adresse im Repository steht. Leer oder falsch hieße: Links, CORS und Passkeys zeigen ins
 * Leere, ohne dass es beim Start auffällt. Darum bricht der Start hier laut ab.
 *
 * `http://` ist nur erlaubt, wenn `COOKIE_SECURE=0` die Anmeldung über http bewusst
 * freigibt (Installation per `install.sh` im lokalen Netz).
 */
export function assertPublicAddress(
  env: { nodeEnv?: string; appUrl?: string; rpId?: string; cookieSecure?: string },
): void {
  if (env.nodeEnv !== 'production') return;
  const appUrlRaw = (env.appUrl ?? '').trim();
  const rpId = (env.rpId ?? '').trim();
  const fail = (why: string): never => {
    throw new Error(`${why} Siehe docs/operations/coolify-setup.md (CONTROL_APP_URL, CONTROL_RP_ID).`);
  };

  let url: URL | null = null;
  try {
    url = new URL(appUrlRaw);
  } catch {
    url = null;
  }
  const httpAllowed = (env.cookieSecure ?? '1').trim() === '0';
  const schemeOk = url !== null && (url.protocol === 'https:' || (httpAllowed && url.protocol === 'http:'));
  if (url === null || !schemeOk || url.hostname === '') {
    fail(`CONTROL_APP_URL muss in Produktion eine gültige https://-Adresse sein, war "${appUrlRaw}".`);
  }
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(rpId)) {
    fail(`CONTROL_RP_ID muss ein nackter Hostname ohne Schema, Port und Pfad sein, war "${rpId}".`);
  }
  const host = (url as URL).hostname.toLowerCase();
  const rp = rpId.toLowerCase();
  if (host !== rp && !host.endsWith(`.${rp}`)) {
    fail(`CONTROL_RP_ID "${rpId}" passt nicht zum Host "${host}" von CONTROL_APP_URL.`);
  }
}
