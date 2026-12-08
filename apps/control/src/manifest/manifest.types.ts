import type { AppSettingsManifest } from './sections/app';
import type { AdminBillingManifest, AppBillingManifest } from './sections/billing';
import type { AppMailManifest, MailManifest } from './sections/mail';
import type { ProductManifest } from './sections/product';
import type { AdminProvisioningManifest, ProvisioningManifest } from './sections/provisioning';
import type { UiManifest } from './sections/ui';

/** Das Verwaltungs-Manifest (`admin.yaml`): gilt für die ganze Verwaltung, alle Apps und Kunden. */
export interface AdminManifest {
  /** Mail-Grundeinstellungen; `senderName` ist der Absendername der Verwaltung selbst. */
  mail: MailManifest;
  billing: AdminBillingManifest;
  provisioning: AdminProvisioningManifest;
  ui: UiManifest;
}

/** Ein App-Manifest (`apps/<slug>.yaml`). */
export interface AppManifest {
  product: ProductManifest;
  /** Absendername und Markenwerte der App im Mailrahmen. */
  mail: AppMailManifest;
  billing: AppBillingManifest;
  provisioning: ProvisioningManifest;
  app: AppSettingsManifest;
}

export class ManifestError extends Error {
  constructor(
    public readonly source: string,
    public readonly error: string[],
  ) {
    super(`Ungültiges Manifest (${source}):\n - ${error.join('\n - ')}`);
    this.name = 'ManifestError';
  }
}
