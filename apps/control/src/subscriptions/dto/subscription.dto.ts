import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { PaymentInterval, SubscriptionPhase } from '.prisma/control-client';
import { IsCalendarDate } from '../../common/validators/is-calendar-date';
import { PaymentIntervals } from '../../companies/dto/company.dto';
import { SUBSCRIPTION_PHASES } from '../subscription.status';

/** Abo anlegen. Ohne `appSlug` gilt die Standard-App (UI 2.0: App-Auswahl). */
export class SubscriptionCreateDto {
  @IsOptional() @IsString() @MaxLength(80) @Matches(/^[a-z0-9][a-z0-9-]*$/) appSlug?: string;
  @IsOptional()
  @IsIn(SUBSCRIPTION_PHASES as string[], { message: 'Unbekannte Phase.' })
  phase?: SubscriptionPhase;
}

/**
 * Abo ändern: Phase, Preisstufe, Zahlungsrhythmus, Beginn und Ende der Testphase.
 *
 * `customAmount` steht hier ABSICHTLICH NICHT: Der abweichende Betrag läuft über
 * `PATCH …/subscriptions/:id/payment-details` hinter dem zweiten Faktor, wie die
 * übrigen Zahlungsdaten ([W4]). `null` leert ein Feld.
 */
export class SubscriptionUpdateDto {
  @IsOptional()
  @IsIn(SUBSCRIPTION_PHASES as string[], { message: 'Unbekannte Phase.' })
  phase?: SubscriptionPhase;
  @IsOptional() @IsString() @MaxLength(60) priceTier?: string | null;
  @IsOptional() @IsIn(PaymentIntervals as string[]) paymentInterval?: PaymentInterval | null;
  @IsOptional() @IsCalendarDate() startedAt?: string | null;
  @IsOptional() @IsCalendarDate() trialEndsAt?: string | null;
}

/** Abweichender Betrag eines Abos; `null` entfernt ihn. Der Nachweis (`currentPassword`/`totpCode`) liest der Guard. */
export class SubscriptionAmountDto {
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Der Betrag darf höchstens zwei Nachkommastellen haben.' },
  )
  // Kostenfrei ist die Phase Beitragsbefreit, kein Betrag von 0.
  @Min(0.01, { message: 'Der Betrag muss größer als 0 sein; kostenfrei ist die Phase Beitragsbefreit.' })
  @Max(99_999_999)
  customAmount?: number | null;

  @IsOptional() @IsString() @MaxLength(1024) currentPassword?: string;
  @IsOptional() @IsString() @MaxLength(6) totpCode?: string;
}

/** Testphase von Hand verlängern: neues Ende und Begründung (Pflicht, wie eine Notiz höchstens 4000 Zeichen). */
export class TrialExtensionDto {
  @IsCalendarDate() trialEndsAt!: string;

  @IsString()
  @IsNotEmpty({ message: 'Bitte eine Begründung angeben.' })
  @Matches(/\S/, { message: 'Bitte eine Begründung angeben.' })
  @MaxLength(4000)
  note!: string;

  /** Die Kundin per Mail über das neue Ende informieren (an die Kontaktadresse der Organisation). Ohne Angabe: nein. */
  @IsOptional() @IsBoolean() notifyCustomer?: boolean;
}
