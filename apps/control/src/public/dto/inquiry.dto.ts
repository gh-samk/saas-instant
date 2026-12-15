import {
  Equals,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

/** Demo-Zugang anfragen, die Testphase anfragen oder zahlend buchen. */
export const INQUIRY_KINDS = ['demo', 'trial', 'paid'] as const;
export type InquiryKind = (typeof INQUIRY_KINDS)[number];

/**
 * Eine Anfrage über das öffentliche Formular der Webseite.
 *
 * Die Feldnamen `art`, `groesse`, `nachricht` und `webseite` sind ABSICHTLICH
 * die aus `apps/api/src/anfrage/dto/anfrage.dto.ts`: Die Webseite schickt
 * genau diese Felder, und der Umzug soll sie nicht umbenennen müssen. Die
 * Unterscheidung Demo/Testphase heißt deshalb `inquiryKind` — `art` war schon
 * vergeben (die Art der Organisation).
 *
 * `webseite` ist der HONEYPOT: ein für Menschen unsichtbares Feld. Ist es
 * ausgefüllt, war es ein Bot.
 */
export class PublicInquiryDto {
  /**
   * Der Newsletter ist entfernt. Die Webseiten-Formulare senden die Felder noch mit; sie werden angenommen und nicht
   * ausgewertet (ohne Dekorator lehnte `forbidNonWhitelisted` die Anfrage mit 400 ab). Entfällt, sobald die Formulare
   * angepasst sind.
   */
  @IsOptional() newsletter?: unknown;
  @IsOptional() newsletterWording?: unknown;

  @IsIn(INQUIRY_KINDS as readonly string[], {
    message: 'inquiryKind muss „demo", „trial" oder „paid" sein.',
  })
  inquiryKind!: InquiryKind;

  @IsEmail({}, { message: 'Bitte eine gültige E-Mail-Adresse angeben.' })
  @MaxLength(200)
  email!: string;

  /**
   * Bei einer Testphase- oder Buchungsanfrage Pflicht, bei einer Demo-Anfrage freiwillig — aber
   * WENN mitgeschickt, dann in jedem Fall geprüft.
   *
   * Bewusst über `@ValidateIf` und NICHT über `@IsOptional`: beide Dekoratoren
   * schreiben dieselbe Bedingungsliste, und `class-validator` verlangt, dass
   * ALLE Bedingungen zutreffen. Zusammen hieße das „prüfe nur, wenn Testphase UND
   * ein Wert da ist" — ein fehlender Name bei einer Testphase-Anfrage rutschte
   * dann stillschweigend durch.
   */
  @ValidateIf(
    (dto: PublicInquiryDto) =>
      dto.inquiryKind !== 'demo' || dto.name !== undefined,
  )
  @IsString()
  @IsNotEmpty({ message: 'Ansprechperson ist erforderlich.' })
  @MaxLength(120)
  name?: string;

  @ValidateIf(
    (dto: PublicInquiryDto) =>
      dto.inquiryKind !== 'demo' || dto.company !== undefined,
  )
  @IsString()
  @IsNotEmpty({ message: 'Organisation ist erforderlich.' })
  @MaxLength(200)
  company?: string;

  @IsOptional() @IsString() @MaxLength(60) phone?: string;

  /** Art der Organisation (z. B. „Solawi"), nicht die Art der Anfrage. */
  @IsOptional() @IsString() @MaxLength(120) kind?: string;

  @IsOptional() @IsString() @MaxLength(120) size?: string;

  @IsOptional() @IsString() @MaxLength(2000) message?: string;

  /**
   * Der gewünschte Zahlungsrhythmus — monatlich, halbjährlich oder jährlich.
   *
   * NUR EIN WUNSCH, KEIN VERTRAG. Er wird an der Organisation vermerkt und
   * ist der Ausgangspunkt fürs Gespräch; verbindlich wird er mit dem
   * Vertragsschluss.
   *
   * DIE ZAHLUNGSART STEHT NICHT IM FORMULAR und die IBAN erst recht nicht:
   * Ein SEPA-Mandat braucht eine Unterschrift, und Bankdaten über ein
   * öffentliches Anfrageformular entgegenzunehmen, bevor überhaupt ein
   * Vertrag besteht, wäre in beide Richtungen falsch. Aus dem Rhythmus folgt
   * die Art ohnehin: monatlich heisst Lastschrift.
   */
  @IsOptional()
  @IsIn(['monthly', 'half_yearly', 'yearly'], {
    message:
      'zahlungsweise muss „monatlich", „halbjaehrlich" oder „jaehrlich" sein.',
  })
  paymentInterval?: 'monthly' | 'half_yearly' | 'yearly';

  /**
   * ===================================================================
   * DIE ZUSTIMMUNG ZU DEN AGB – Pflicht bei der Testphase-Anfrage
   * ===================================================================
   *
   * Die Testphase ist der Weg in einen Vertrag, und der richtet sich nach
   * den AGB (§ 3 der AGB). Das Häkchen im Formular ist nur Komfort;
   * VERLANGT wird die Zustimmung hier. Bei einer Demo-Anfrage nicht – der
   * Demo-Zugang ist ausdrücklich ohne Vertragsbindung (§ 3 Abs. 3).
   *
   * NACHWEIS: der Satz, wie er neben dem Häkchen
   * stand – er enthält auch die Bestätigung, als Organisation anzufragen,
   * weil die AGB Verbraucher ausschließen –, und der Stand der AGB, auf den
   * er sich bezog. Beides landet im unveränderlichen Audit-Eintrag.
   *
   * `@ValidateIf` statt `@IsOptional` aus demselben Grund wie bei `name`.
   */
  @ValidateIf(
    (dto: PublicInquiryDto) => dto.inquiryKind !== 'demo' || dto.terms !== undefined,
  )
  @Equals(true, { message: 'Für eine Testphase- oder Buchungsanfrage bitte den AGB zustimmen.' })
  terms?: boolean;

  @ValidateIf(
    (dto: PublicInquiryDto) =>
      dto.inquiryKind !== 'demo' || dto.termsWording !== undefined,
  )
  @IsString()
  @IsNotEmpty({ message: 'Zur AGB-Zustimmung gehört ihr Wortlaut.' })
  @MinLength(30, { message: 'Der Wortlaut der AGB-Zustimmung ist zu kurz, um zu tragen.' })
  @MaxLength(500)
  termsWording?: string;

  @ValidateIf(
    (dto: PublicInquiryDto) => dto.inquiryKind !== 'demo' || dto.termsVersion !== undefined,
  )
  @Matches(/^\d{2}\.\d{2}\.\d{4}$/, {
    message: 'agbStand muss ein Datum im Format TT.MM.JJJJ sein.',
  })
  termsVersion?: string;

  /** Honeypot. Ausgefüllt = Bot. */
  @IsOptional() @IsString() @MaxLength(200) website?: string;
}
