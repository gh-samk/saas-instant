import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import type { MailLogStatus } from '../mail-log.service';

/** Filter des Mail-Protokolls. `status`: gesendet, wartet oder fehlgeschlagen. */
export class MailLogQueryDto {
  @IsOptional()
  @IsIn(['sent', 'pending', 'failed'], { message: 'status: sent, pending oder failed.' })
  status?: MailLogStatus;

  @IsOptional()
  @IsUUID(undefined, { message: 'Ungültige App.' })
  appId?: string;

  @IsOptional()
  @IsUUID(undefined, { message: 'Ungültige Organisation.' })
  companyId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  perPage?: number;
}
