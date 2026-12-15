import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

/** Einstellungen einer App: Demo an/aus, Dauer neuer Testphasen, automatische Updates. Fehlende Felder bleiben, wie sie sind. */
export class AppSettingsUpdateDto {
  @IsOptional() @IsBoolean() demoEnabled?: boolean;

  /** Instanzen dieser App nachts automatisch auf die neueste Version bringen. */
  @IsOptional() @IsBoolean() autoUpdate?: boolean;

  @IsOptional()
  @IsInt({ message: 'Die Testphase wird in ganzen Tagen angegeben.' })
  @Min(1, { message: 'Die Testphase dauert mindestens einen Tag.' })
  @Max(365, { message: 'Die Testphase dauert höchstens 365 Tage.' })
  trialDays?: number;
}

/** Angepasster Text einer Kundenmail. Platzhalter und Pflichtangaben prüft `checkAppMail`, die Längen auch. */
export class AppMailTemplateDto {
  @IsString({ message: 'Bitte einen Betreff angeben.' }) subject!: string;

  @IsString({ message: 'Bitte einen Text angeben.' }) text!: string;
}

/** „Vertrag prüfen": Adresse, Zugangs-Token und Signaturschlüssel einer Probe-Instanz. Nichts davon wird gespeichert. */
export class ContractCheckDto {
  @IsString({ message: 'Bitte die Adresse der Probe-Instanz angeben.' }) @MaxLength(300) url!: string;

  @IsString({ message: 'Bitte das Token der Probe-Instanz angeben.' }) @MinLength(8) @MaxLength(200) token!: string;

  @IsString({ message: 'Bitte den Signaturschlüssel der Probe-Instanz angeben.' }) @MinLength(8) @MaxLength(200) signingKey!: string;
}
