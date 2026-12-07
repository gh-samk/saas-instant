import { IsBoolean, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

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
