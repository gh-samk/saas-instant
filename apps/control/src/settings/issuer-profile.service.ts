import { createHash } from 'node:crypto';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ICON_MAX_PX,
  ICON_MIN_PX,
  ICON_RATIO,
  IMAGE_MAX_PIXELS,
  emptyIssuerProfile,
  validateAccentColor,
  validateIssuerProfile,
  LEGAL_FORMS,
  type IssuerIssue,
  type IssuerProfile,
  type LegalForm,
} from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { SessionUser } from '../auth/session.service';
import { BusinessError } from '../common/errors/business-error';
import type { InquirySource } from '../common/inquiry-source';
import {
  IssuerConfigService,
  type IssuerProfileSource,
} from '../invoices/document/issuer.config';
import {
  currentFromProfile,
  profileFromIssuer,
  type CurrentIssuer,
} from '../invoices/document/issuer-mapping';
import { ManifestService } from '../manifest/manifest.service';
import { PrismaService } from '../prisma/prisma.service';
import { imageSize, isComplete } from './image-size';

export const LOGO_MAX_BYTES = 512 * 1024;
const ID = 'singleton';

export type LogoMime = 'image/png' | 'image/jpeg';

/** Die vier Markenbilder; der Name ist zugleich das Spaltenpräfix in `IssuerProfile`. */
export const IMAGE_KINDS = ['logo', 'logoDark', 'icon', 'iconDark'] as const;
export type ImageKind = (typeof IMAGE_KINDS)[number];

/** Adress-Teil in den Routen; `logo` ist das heutige, unveränderte Logo. */
export const IMAGE_SLUGS: Record<string, ImageKind> = {
  logo: 'logo',
  'logo-dark': 'logoDark',
  icon: 'icon',
  'icon-dark': 'iconDark',
};

// Icon-Grenzen (32–4096 px, Seitenverhältnis 0,9–1,1) und 16 Megapixel stehen in `@saas-instant/shared`.
const isIcon = (kind: ImageKind): boolean => kind === 'icon' || kind === 'iconDark';

/** Die Akzentfarbe ist unbrauchbar (Format oder Kontrast), mit Grund. */
export class AccentColorInvalidError extends BusinessError {
  constructor(reason: 'format' | 'contrast', contrastOnWhite?: number) {
    super(
      'accent_color_invalid',
      reason === 'format'
        ? 'Die Akzentfarbe muss im Format #rrggbb angegeben werden.'
        : 'Die Akzentfarbe hat auf weißem Papier zu wenig Kontrast (mindestens 4,5:1).',
      HttpStatus.UNPROCESSABLE_ENTITY,
      { reason, ...(contrastOnWhite !== undefined ? { contrastOnWhite } : {}) },
    );
  }
}

/** Das Bild ist kein zulässiges PNG/JPEG, zu groß oder (Icon) nicht quadratisch. */
export class LogoInvalidError extends BusinessError {
  constructor(reason: 'type' | 'too_large' | 'empty' | 'mismatch' | 'unreadable' | 'not_square' | 'too_small' | 'dimensions') {
    const messages = {
      type: 'Das Logo muss ein PNG oder JPEG sein.',
      too_large: `Das Logo darf höchstens ${LOGO_MAX_BYTES / 1024} KB groß sein.`,
      empty: 'Es wurde keine Bilddatei übermittelt.',
      mismatch: 'Der Dateityp stimmt nicht mit dem Inhalt der Datei überein.',
      unreadable: 'Die Bilddatei ist beschädigt oder nicht lesbar.',
      not_square: 'Das Icon muss quadratisch sein (Seitenverhältnis etwa 1:1).',
      too_small: `Das Icon muss mindestens ${ICON_MIN_PX} × ${ICON_MIN_PX} Pixel groß sein.`,
      dimensions: `Die Bildmaße sind zu groß: höchstens 16 Megapixel, bei Icons höchstens ${ICON_MAX_PX} × ${ICON_MAX_PX} Pixel.`,
    } as const;
    super(
      'logo_invalid',
      messages[reason],
      reason === 'too_large'
        ? HttpStatus.PAYLOAD_TOO_LARGE
        : reason === 'not_square' || reason === 'too_small' || reason === 'dimensions'
          ? HttpStatus.UNPROCESSABLE_ENTITY
          : HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      { reason },
    );
  }
}

/** Ermittelt den Typ aus den ersten Bytes — nie aus dem Dateinamen. */
export function sniffLogo(data: Buffer): LogoMime | null {
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

export interface LogoMeta {
  hasLogo: boolean;
  mime: LogoMime | null;
  sha256: string | null;
  sizeBytes: number | null;
}

export interface StoredIssuer {
  profile: IssuerProfile;
  accentColor: string | null;
  logo: LogoMeta;
  logoDark: LogoMeta;
  icon: LogoMeta;
  iconDark: LogoMeta;
  updatedAt: string | null;
}

export interface IssuerResponse extends StoredIssuer {
  accentOnDark: string | null;
  /** Fehlende bzw. fehlerhafte Pflichtangaben für die gewählte Rechtsform. */
  missing: IssuerIssue[];
}

/** Ein gespeichertes JSON zu einem vollständigen Profil ergänzen (Vorwärtskompatibilität). */
export function normalizeProfile(raw: unknown): IssuerProfile {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const form = (
    typeof obj['legalForm'] === 'string' && obj['legalForm'] in LEGAL_FORMS
      ? obj['legalForm']
      : 'einzelunternehmen'
  ) as LegalForm;
  const base = emptyIssuerProfile(form);
  const gp = (
    obj['generalPartner'] && typeof obj['generalPartner'] === 'object'
      ? obj['generalPartner']
      : {}
  ) as Record<string, unknown>;
  // Nur bekannte Felder übernehmen: Altfelder im gespeicherten JSON werden ignoriert.
  const known = (src: Record<string, unknown>, shape: object): Record<string, unknown> =>
    Object.fromEntries(Object.entries(src).filter(([k]) => k in shape));
  return {
    ...base,
    ...(known(obj, base) as Partial<IssuerProfile>),
    legalForm: form,
    generalPartner: { ...base.generalPartner, ...known(gp, base.generalPartner) },
  };
}

/**
 * Firmendaten (Rechnungsaussteller) — eine Zeile, `id = 'singleton'`.
 *
 * Beim ersten Zugriff ohne Zeile wird das Profil einmalig aus Manifest und
 * Umgebung befüllt (`IssuerConfigService.read`); danach gilt nur noch die
 * Datenbank.
 */
@Injectable()
export class IssuerProfileService implements IssuerProfileSource {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    @Optional() private readonly manifest?: ManifestService,
  ) {}

  private async ensureRow(): Promise<void> {
    const exists = await this.prisma.issuerProfile.findUnique({
      where: { id: ID },
      select: { id: true },
    });
    if (exists) return;
    const startup = new IssuerConfigService(this.config, this.manifest).read();
    const profile = profileFromIssuer(startup);
    try {
      await this.prisma.issuerProfile.create({
        data: { id: ID, data: profile as unknown as object },
      });
    } catch (e) {
      // Eine zweite Instanz war schneller: dann gilt deren Zeile.
      if ((e as { code?: string }).code !== 'P2002') throw e;
    }
  }

  async get(): Promise<StoredIssuer> {
    await this.ensureRow();
    const row = await this.prisma.issuerProfile.findUniqueOrThrow({
      where: { id: ID },
      select: {
        data: true,
        accentColor: true,
        logoMime: true,
        logoSha256: true,
        logoDarkMime: true,
        logoDarkSha256: true,
        iconMime: true,
        iconSha256: true,
        iconDarkMime: true,
        iconDarkSha256: true,
        updatedAt: true,
      },
    });
    const sizes = (
      await this.prisma.$queryRaw<
        { logo: number | null; logoDark: number | null; icon: number | null; iconDark: number | null }[]
      >`SELECT octet_length("logo")::int AS "logo", octet_length("logoDark")::int AS "logoDark", octet_length("icon")::int AS "icon", octet_length("iconDark")::int AS "iconDark" FROM "IssuerProfile" WHERE id = ${ID}`
    )[0];
    const meta = (kind: ImageKind): LogoMeta => {
      const sha256 = row[`${kind}Sha256`];
      return {
        hasLogo: sha256 !== null,
        mime: (row[`${kind}Mime`] as LogoMime | null) ?? null,
        sha256,
        sizeBytes: sha256 ? (sizes?.[kind] ?? null) : null,
      };
    };
    return {
      profile: normalizeProfile(row.data),
      accentColor: row.accentColor,
      logo: meta('logo'),
      logoDark: meta('logoDark'),
      icon: meta('icon'),
      iconDark: meta('iconDark'),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async getResponse(): Promise<IssuerResponse> {
    return this.toResponse(await this.get());
  }

  private toResponse(s: StoredIssuer): IssuerResponse {
    return {
      ...s,
      accentOnDark:
        s.accentColor !== null
          ? (validateAccentColor(s.accentColor).accentOnDark ?? null)
          : null,
      missing: validateIssuerProfile(s.profile),
    };
  }

  /** Aussteller, Profil, Logo (als data:-URI) und Farbe — für Festschreiben und Dokumente. */
  async currentIssuer(): Promise<CurrentIssuer> {
    await this.ensureRow();
    // Nur das helle Logo: logoDark/icon/iconDark (je bis 512 KB) brauchen Dokumente nicht.
    const row = await this.prisma.issuerProfile.findUniqueOrThrow({
      where: { id: ID },
      select: { data: true, accentColor: true, logo: true, logoMime: true },
    });
    const logo =
      row.logo && row.logoMime
        ? `data:${row.logoMime};base64,${Buffer.from(row.logo).toString('base64')}`
        : null;
    return currentFromProfile(normalizeProfile(row.data), row.accentColor, logo);
  }

  /** Nur was die öffentliche Konfiguration braucht; legt nichts an. */
  async branding(): Promise<{
    accentColor: string | null;
    accentOnDark: string | null;
    hasLogo: boolean;
    hasLogoDark: boolean;
    hasIcon: boolean;
    hasIconDark: boolean;
  }> {
    const row = await this.prisma.issuerProfile.findUnique({
      where: { id: ID },
      select: {
        accentColor: true,
        logoSha256: true,
        logoDarkSha256: true,
        iconSha256: true,
        iconDarkSha256: true,
      },
    });
    const accent = row?.accentColor ?? null;
    const check = accent !== null ? validateAccentColor(accent) : null;
    return {
      accentColor: check?.valid ? accent : null,
      accentOnDark: check?.valid ? (check.accentOnDark ?? null) : null,
      hasLogo: (row?.logoSha256 ?? null) !== null,
      hasLogoDark: (row?.logoDarkSha256 ?? null) !== null,
      hasIcon: (row?.iconSha256 ?? null) !== null,
      hasIconDark: (row?.iconDarkSha256 ?? null) !== null,
    };
  }

  /** Entwurf speichern: auch unvollständig. Akzentfarbe wird streng geprüft. */
  async update(
    profile: IssuerProfile,
    accentColor: string | null,
    user: Pick<SessionUser, 'id' | 'username'>,
    source: InquirySource,
  ): Promise<IssuerResponse> {
    let accent: string | null = null;
    if (accentColor !== null && accentColor !== '') {
      const check = validateAccentColor(accentColor);
      if (!check.valid) {
        throw new AccentColorInvalidError(
          check.error ?? 'format',
          check.contrastOnWhite,
        );
      }
      accent = accentColor.toLowerCase();
    }
    await this.ensureRow();
    const before = await this.get();
    const after = normalizeProfile(profile);
    await this.prisma.$transaction(async (tx) => {
      await tx.issuerProfile.update({
        where: { id: ID },
        data: {
          data: after as unknown as object,
          accentColor: accent,
          updatedBy: user.id,
        },
      });
      await this.audit.log(
        {
          userId: user.id,
          actor: user.username,
          action: AUDIT_ACTION.issuerUpdated,
          objectType: 'IssuerProfile',
          objectId: ID,
          beforeValue: this.summary(before.profile, before.accentColor),
          afterValue: this.summary(after, accent),
          ip: source.ip,
          userAgent: source.userAgent,
        },
        tx,
      );
    });
    return this.getResponse();
  }

  /** Nur Rechtsform und Namen der geänderten Felder — nie die Inhalte. */
  private summary(
    p: IssuerProfile,
    accent: string | null,
  ): Record<string, unknown> {
    const flat = (v: unknown): string => JSON.stringify(v);
    const empty = emptyIssuerProfile(p.legalForm);
    const filled = Object.keys(p).filter(
      (k) => flat(p[k as keyof IssuerProfile]) !== flat(empty[k as keyof IssuerProfile]),
    );
    return { legalForm: p.legalForm, filledFields: filled, accentColor: accent };
  }

  async setLogo(
    data: Buffer,
    declaredMime: string | undefined,
    user: Pick<SessionUser, 'id' | 'username'>,
    source: InquirySource,
    kind: ImageKind = 'logo',
  ): Promise<IssuerResponse> {
    if (data.length === 0) throw new LogoInvalidError('empty');
    if (data.length > LOGO_MAX_BYTES) throw new LogoInvalidError('too_large');
    const mime = sniffLogo(data);
    if (mime === null) throw new LogoInvalidError('type');
    if (declaredMime !== undefined && declaredMime.split(';')[0]!.trim() !== mime) {
      throw new LogoInvalidError('mismatch');
    }
    const size = imageSize(data, mime);
    if (size && size.width * size.height > IMAGE_MAX_PIXELS) throw new LogoInvalidError('dimensions');
    if (isIcon(kind)) {
      // Nur Icons: Bestandslogos und deren Tests kennen keine vollständigen Dateien, daher keine Vollständigkeitsprüfung beim Logo.
      if (!isComplete(data, mime)) throw new LogoInvalidError('unreadable');
      if (!size || size.width === 0 || size.height === 0) throw new LogoInvalidError('unreadable');
      if (Math.max(size.width, size.height) > ICON_MAX_PX) throw new LogoInvalidError('dimensions');
      const ratio = size.width / size.height;
      if (ratio < ICON_RATIO.min || ratio > ICON_RATIO.max) throw new LogoInvalidError('not_square');
      if (Math.min(size.width, size.height) < ICON_MIN_PX) throw new LogoInvalidError('too_small');
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    await this.ensureRow();
    await this.prisma.$transaction(async (tx) => {
      await tx.issuerProfile.update({
        where: { id: ID },
        data: { [kind]: data, [`${kind}Mime`]: mime, [`${kind}Sha256`]: sha256, updatedBy: user.id },
      });
      await this.audit.log(
        {
          userId: user.id,
          actor: user.username,
          action: AUDIT_ACTION.issuerUpdated,
          objectType: 'IssuerProfile',
          objectId: ID,
          afterValue: { [kind]: 'set', mime, sha256, sizeBytes: data.length },
          ip: source.ip,
          userAgent: source.userAgent,
        },
        tx,
      );
    });
    return this.getResponse();
  }

  async deleteLogo(
    user: Pick<SessionUser, 'id' | 'username'>,
    source: InquirySource,
    kind: ImageKind = 'logo',
  ): Promise<IssuerResponse> {
    await this.ensureRow();
    await this.prisma.$transaction(async (tx) => {
      await tx.issuerProfile.update({
        where: { id: ID },
        data: { [kind]: null, [`${kind}Mime`]: null, [`${kind}Sha256`]: null, updatedBy: user.id },
      });
      await this.audit.log(
        {
          userId: user.id,
          actor: user.username,
          action: AUDIT_ACTION.issuerUpdated,
          objectType: 'IssuerProfile',
          objectId: ID,
          afterValue: { [kind]: 'removed' },
          ip: source.ip,
          userAgent: source.userAgent,
        },
        tx,
      );
    });
    return this.getResponse();
  }

  /** Die Bild-Bytes für die öffentliche Auslieferung. */
  async logoFile(
    kind: ImageKind = 'logo',
  ): Promise<{ data: Buffer; mime: LogoMime; sha256: string } | null> {
    const row = await this.prisma.issuerProfile.findUnique({
      where: { id: ID },
      select: { [kind]: true, [`${kind}Mime`]: true, [`${kind}Sha256`]: true },
    });
    const data = row?.[kind] as Uint8Array | null | undefined;
    const mime = row?.[`${kind}Mime`] as string | null | undefined;
    const sha256 = row?.[`${kind}Sha256`] as string | null | undefined;
    if (!data || !mime || !sha256) return null;
    return { data: Buffer.from(data), mime: mime as LogoMime, sha256 };
  }
}
