import { IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { SUBJECT_MAX, TEXT_MAX } from '../../mail/app-mail-templates';

/**
 * Eine Mitteilung je App: Betreff und Text der Betreiberin. Wer sie bekommt, bestimmt allein die Abo-Tabelle
 * (bestätigte Kontaktadressen der Organisationen mit laufendem oder pausiertem Abo der App), nie der Aufrufer.
 */
export class NoticeDto {
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9-]*$/, { message: 'Die App-Kennung ist ungültig.' })
  @MaxLength(60)
  appSlug!: string;

  /** Eine Zeile: Zeilenumbrüche im Betreff würden Kopfzeilen einschleusen. */
  @IsString()
  @IsNotEmpty({ message: 'Der Betreff darf nicht leer sein.' })
  @MaxLength(SUBJECT_MAX)
  @Matches(/^[^\r\n]*$/, { message: 'Der Betreff darf nur eine Zeile sein.' })
  subject!: string;

  @IsString()
  @IsNotEmpty({ message: 'Der Text darf nicht leer sein.' })
  @MaxLength(TEXT_MAX)
  text!: string;
}

/** Die Nachweisfelder liest der `SecondFactorGuard` aus dem rohen Body; die globale Prüfung lehnt sie sonst als unbekannt ab. */
export class NoticeSendDto extends NoticeDto {
  /** Das Token der Vorschau: bindet das Absenden an genau diesen Inhalt und liefert den Versandschlüssel (eine Vorschau, ein Versand). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  previewToken!: string;

  @IsOptional() @IsString() currentPassword?: string;
  @IsOptional() @IsString() totpCode?: string;
}
