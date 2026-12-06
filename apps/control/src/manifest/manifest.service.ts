import { Injectable, Logger } from '@nestjs/common';
import type { AppIcon } from './icon';
import { loadManifestDir, MANIFEST_DIR_PRESET, type LoadedApp } from './manifest.loader';
import type { AdminManifest, AppManifest } from './manifest.types';
import type { MailManifest } from './sections/mail';
import { isBound, PRODUCT_PRESET, type ProductManifest } from './sections/product';
import type { ProvisioningManifest } from './sections/provisioning';
import { PROVISIONING_PRESET } from './sections/provisioning';
import type { UiManifest } from './sections/ui';

/**
 * Hält die Manifeste: EIN Verwaltungs-Manifest und je App ein App-Manifest.
 * Geladen wird EINMAL beim Erzeugen aus MANIFEST_DIR; ein ungültiges Manifest
 * lässt den Start scheitern, ein fehlendes Verzeichnis führt zu neutralen
 * Vorgaben ohne App + Warnung.
 *
 * Die Kurzzugriffe `product`, `mail`, `provisioning` und `defaultApp` gelten
 * für Stellen OHNE App-Kontext und liefern die App, die dort gemeint ist.
 * Wo ein Abo oder eine Instanz vorliegt, gilt deren App (`app(slug)`); die
 * Kurzzugriffe bleiben nur für Stellen ohne App-Auswahl (UI 2.0: App-Auswahl).
 */
@Injectable()
export class ManifestService {
  private readonly logger = new Logger(ManifestService.name);
  private readonly loaded: LoadedApp[];
  readonly admin: AdminManifest;
  readonly loadedFrom: string | null;

  constructor() {
    const dir = process.env['MANIFEST_DIR'] || MANIFEST_DIR_PRESET;
    const result = loadManifestDir(dir);
    this.admin = result.admin;
    this.loaded = result.apps;
    this.loadedFrom = result.loadedFrom;
    if (result.loadedFrom === null) {
      this.logger.warn(
        `Manifest-Verzeichnis "${dir}" nicht gefunden - neutrale Vorgaben aktiv, keine App. ` +
          'Pfad per MANIFEST_DIR setzen (Vorlage: manifest.example/).',
      );
    } else {
      this.logger.log(`Manifeste geladen aus "${dir}": ${result.apps.length} App(s).`);
    }
  }

  /** Alle App-Manifeste, nach Slug sortiert. */
  get apps(): AppManifest[] {
    return this.loaded.map((a) => a.manifest);
  }
  app(slug: string): AppManifest | undefined {
    return this.loaded.find((a) => a.manifest.product.slug === slug)?.manifest;
  }
  /** Das Icon der App (`product.icon`), schon geprüft; `undefined` ohne Icon. */
  icon(slug: string): AppIcon | undefined {
    return this.loaded.find((a) => a.manifest.product.slug === slug)?.icon ?? undefined;
  }
  /** Adresse, unter der die Oberfläche das Icon lädt; `null`, solange die App keins hat. */
  iconUrl(slug: string): string | null {
    return this.icon(slug) === undefined ? null : `/api/apps/${encodeURIComponent(slug)}/icon`;
  }
  /** Dateitext des App-Manifests (für die Spiegelung in `App.manifestText`). */
  appText(slug: string): string | undefined {
    return this.loaded.find((a) => a.manifest.product.slug === slug)?.text;
  }

  /**
   * Die App, die ohne App-Kontext gemeint ist: die einzige, bei mehreren die
   * erste nach Slug (UI 2.0: App-Auswahl).
   */
  get defaultApp(): AppManifest | undefined {
    return this.apps[0];
  }

  get ui(): UiManifest {
    return this.admin.ui;
  }
  /** Produktname und Slug der Standard-App; ohne App die neutrale Vorgabe. */
  get product(): ProductManifest {
    return this.defaultApp?.product ?? PRODUCT_PRESET;
  }
  /** Mail-Einstellungen der Verwaltung mit dem Absendernamen der Standard-App. */
  get mail(): MailManifest {
    const senderName = this.defaultApp?.mail.senderName ?? this.admin.mail.senderName;
    return { ...this.admin.mail, senderName };
  }
  get provisioning(): ProvisioningManifest {
    return this.defaultApp?.provisioning ?? PROVISIONING_PRESET;
  }

  /** True, sobald die Verwaltung einen eigenen Namen trägt (`ui.productName`). */
  get bound(): boolean {
    return isBound(this.admin.ui.productName);
  }
  /** Anzeigename der Verwaltung: `ui.productName`, sonst die neutrale Vorgabe. */
  get displayName(): string {
    return this.bound ? this.admin.ui.productName! : PRODUCT_PRESET.name;
  }
}
