import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  IsUUID,
  ValidateIf,
} from 'class-validator';
import { IsCalendarDate } from '../../common/validators/is-calendar-date';
import { IsPastDay } from '../../common/validators/is-past-day';
import { SUBDOMAIN_MAX } from '../subdomain';

/** Die gewünschte Subdomain — im Vorschau- wie im Anlege-Schritt. */
export class SubdomainDto {
  @IsString()
  @IsNotEmpty({ message: 'Die Subdomain fehlt.' })
  @MaxLength(SUBDOMAIN_MAX, {
    message: `Die Subdomain darf höchstens ${SUBDOMAIN_MAX} Zeichen haben.`,
  })
  subdomain!: string;

  /** Nur beim Anlegen: Release-Tag, auf dem die Instanz entsteht (Vorgabe: die neueste Version der App). */
  @IsOptional()
  @IsString()
  @Matches(/^v\d+\.\d+\.\d+$/, { message: 'Die Version muss die Form vX.Y.Z haben.' })
  version?: string;
}

/** Abfrage der Verfügbarkeit. */
export class SubdomainQueryDto {
  @IsString()
  @IsNotEmpty({ message: 'Die Subdomain fehlt.' })
  @MaxLength(SUBDOMAIN_MAX)
  value!: string;

  /** App der Abo-Auflösung (Slug); ohne Angabe gilt das einzige Abo der Organisation. */
  @IsOptional()
  @IsString()
  app?: string;
}

/**
 * Eine gelungene Sicherung, gemeldet vom externen Sicherungswerkzeug.
 *
 * Bewusst eng: Subdomain, Tag, Grösse. Nichts über den Inhalt, nichts über
 * den Speicherort — das CRM soll aus dieser Meldung nicht lernen, wo die
 * Sicherungen liegen.
 */
export class BackupReportDto {
  /**
   * Pflicht für Instanz-Sicherungen (Vorgabe, wenn `kind` fehlt). Bei
   * `control` und `invoices` gibt es keine Instanz.
   */
  @ValidateIf(
    (o: BackupReportDto) => o.kind === undefined || o.kind === 'instance' || o.kind === 'purged',
  )
  @IsString()
  @IsNotEmpty({ message: 'Die Subdomain fehlt.' })
  @MaxLength(SUBDOMAIN_MAX)
  subdomain?: string;

  /**
   * Art der Meldung; fehlt sie, ist es eine Instanz-Sicherung (abwärtskompatibel).
   * `purged`: der Agent hat `instances/<subdomain>/` im Ziel gelöscht.
   */
  @IsOptional()
  @IsIn(['instance', 'control', 'invoices', 'purged'])
  kind?: 'instance' | 'control' | 'invoices' | 'purged';

  /** Schlüssel des Objekts im Sicherungsziel — kein Geheimnis. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(/^(?!.*\.\.)[A-Za-z0-9._\-/=+]+$/, {
    message: 'Der Objektschlüssel enthält unzulässige Zeichen.',
  })
  objectKey?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-fA-F]{64}$/, { message: 'Die Prüfsumme muss SHA-256 in Hex sein.' })
  sha256?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-fA-F]{64}$/, { message: 'Die Prüfsumme der Uploads muss SHA-256 in Hex sein.' })
  uploadsSha256?: string;

  /**
   * Der Tag der Sicherung. NICHT IN DER ZUKUNFT ([K3]).
   *
   * Ohne Obergrenze schaltet eine einzige Meldung mit `9999-12-31` die Aufgabe
   * „Sicherung überfällig" für diese Instanz dauerhaft ab — unumkehrbar, weil
   * es für `Sicherung` bewusst keinen Löschpfad gibt.
   */
  @IsCalendarDate()
  @IsPastDay()
  date!: string;

  @IsInt({ message: 'Die Grösse muss eine ganze Zahl in Byte sein.' })
  @Min(0)
  // 10 TB. Eine Zahl darüber ist ein Tippfehler oder eine falsche Einheit,
  // kein Backup — und `Number.MAX_SAFE_INTEGER` wäre keine Schranke.
  @Max(10_995_116_277_760)
  sizeBytes!: number;
}

/**
 * Filter der Instanzliste. `deleted`: `exclude` (Vorgabe) blendet gelöschte Instanzen aus, `include` zeigt sie mit,
 * `only` zeigt nur die gelöschten. `companyId` begrenzt auf eine Organisation (Liste beim Kunden).
 */
export class InstanceListQueryDto {
  @IsOptional()
  @IsIn(['exclude', 'include', 'only'], { message: 'deleted: exclude, include oder only.' })
  deleted?: 'exclude' | 'include' | 'only';

  @IsOptional()
  @IsUUID(undefined, { message: 'Ungültige Organisation.' })
  companyId?: string;
}
