import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ManifestService } from '../manifest/manifest.service';
import { CoolifyHttpClient } from './coolify.client';
import { CoolifyConfigService } from './coolify.config';
import { CoolifyNotConfiguredClient } from './coolify-not-configured.client';
import { WAIT, realWait, type Wait } from '../provisioning/provisioner';
import { ProvisionerRegistry } from '../provisioning/provisioner-registry';
import { CoolifyProvisioner } from './coolify.provisioner';
import { COOLIFY_CLIENT, type CoolifyClient } from './coolify.types';

/**
 * Stellt genau EINEN `CoolifyClient` bereit und baut daraus den `Provisioner`,
 * eingetragen in der `ProvisionerRegistry` (nur diese wird exportiert).
 *
 * Welchen, entscheidet allein die Umgebung: mit `COOLIFY_TOKEN` den echten,
 * ohne ihn den, der jeden Aufruf mit einem fachlichen Fehler beantwortet. Es
 * gibt bewusst keinen dritten Fall und keine Attrappe in diesem Modul — die
 * Attrappe liegt unter `src/test-support/` und ist damit vom
 * Auslieferungsartefakt ausgeschlossen ([K3], `build-content.spec.ts`).
 */
@Global()
@Module({
  providers: [
    {
      provide: COOLIFY_CLIENT,
      inject: [ConfigService, { token: ManifestService, optional: true }],
      useFactory: (config: ConfigService, manifest?: ManifestService): CoolifyClient => {
        const coolifyConfig = new CoolifyConfigService(config, manifest).read();
        return coolifyConfig === null
          ? new CoolifyNotConfiguredClient()
          : new CoolifyHttpClient(coolifyConfig);
      },
    },
    { provide: WAIT, useValue: realWait },
    // DIE EINZIGE STELLE, AN DER DIE VERWALTUNG DEN ANBIETER KENNT. Die
    // Instanzdienste injizieren `ProvisionerRegistry` und nichts darunter;
    // ein weiterer Anbieter wird hier als weiterer Eintrag ergänzt.
    {
      provide: ProvisionerRegistry,
      inject: [COOLIFY_CLIENT, WAIT],
      useFactory: (client: CoolifyClient, wait: Wait) =>
        new ProvisionerRegistry([
          {
            name: 'coolify',
            provisioner: new CoolifyProvisioner(client, wait),
            configured: !(client instanceof CoolifyNotConfiguredClient),
          },
        ]),
    },
  ],
  exports: [ProvisionerRegistry],
})
export class CoolifyModule {}
