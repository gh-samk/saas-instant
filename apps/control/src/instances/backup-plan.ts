import { composeProjectFor, type BackupManifest } from '../manifest/sections/provisioning';
import type { AgentInstance } from '../backup-settings/backup-agent.types';

/**
 * Beschreibung einer Instanz für den Sicherungs-Agent — aus dem Manifest
 * (`provisioning.backup`) und der Instanz-Zeile. KEINE Geheimnisse.
 * `null`, wenn der Compose-Projektname nicht bestimmbar ist.
 */
export function agentInstanceFor(
  manifest: BackupManifest,
  instance: { subdomain: string; providerRef: string | null },
): AgentInstance | null {
  const composeProject = composeProjectFor(manifest.composeProjectPattern, {
    subdomain: instance.subdomain,
    applicationId: instance.providerRef,
  });
  if (composeProject === null) return null;
  return {
    subdomain: instance.subdomain,
    composeProject,
    ...(manifest.dbName !== null && manifest.dbUser !== null
      ? { dbService: manifest.dbServiceName, dbName: manifest.dbName, dbUser: manifest.dbUser }
      : {}),
    ...(manifest.sqliteService !== null && manifest.sqlitePath !== null
      ? { sqliteService: manifest.sqliteService, sqlitePath: manifest.sqlitePath }
      : {}),
    ...(manifest.uploadsService !== null && manifest.uploadsPath !== null
      ? { uploadsService: manifest.uploadsService, uploadsPath: manifest.uploadsPath }
      : {}),
  };
}
