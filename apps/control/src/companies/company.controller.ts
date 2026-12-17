import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { SubscriptionPhase } from '.prisma/control-client';
import type { Request } from 'express';
import type { SessionUser } from '../auth/session.service';
import { sourceFrom } from '../common/inquiry-source';
import { LoggedInUser } from '../common/decorators/logged-in-user.decorator';
import { SessionGuard } from '../common/guards/session.guard';
import type {
  CompanyResponse,
  CompanyShort,
} from './company.response';
import { CompanyService, type Actor } from './company.service';
import type { InquiriesResponse } from './company.response';
import {
  ContactPersonChangeDto,
  CompanyCreateDto,
  CompanyUpdateDto,
  CompanyListDto,
} from './dto/company.dto';

/**
 * Organisationen der Verwaltung.
 *
 * SCHUTZ: `SessionGuard` auf Klassenebene, dazu der global registrierte
 * `CsrfGuard` für alle schreibenden Routen und `SameSite=Strict` am
 * Sitzungs-Cookie.
 *
 * BEWUSST OHNE `SecondFactorGuard` — anders als am `ZugangController`. Der
 * Unterschied ist nicht Bequemlichkeit, sondern Gegenstand: am
 * `ZugangController` hängen die Routen, die den ZUGANG SELBST ändern (Passkey
 * anlegen, Faktor entfernen, Passwort setzen). Wer sie mit einem erbeuteten
 * Cookie erreicht, übernimmt das Konto dauerhaft — deshalb dort der erneute
 * Nachweis. Organisationsdaten zu ändern ist innerhalb der Sitzung folgenlos
 * für den Zugang, vollständig im Audit-Log nachvollziehbar (R6) und über die
 * Notizen sichtbar. Verlangte man hier alle zwei Stunden wieder das Passwort,
 * wäre die tägliche Arbeit unmöglich — und die Betreiberin gewöhnte sich an,
 * ihr Passwort auf Zuruf einzutippen. Das ist das schlechtere Ergebnis.
 *
 * `controller-schutz.spec.ts` zählt alle Controller auf und lässt keinen ohne
 * Entscheidung durch.
 */
@Controller('companies')
@UseGuards(SessionGuard)
export class CompanyController {
  constructor(
    private readonly companies: CompanyService,
  ) {}

  @Get()
  async list(@Query() filter: CompanyListDto): Promise<{
    companies: CompanyShort[];
    total: number;
    page: number;
    perPage: number;
    countPerStatus: Record<SubscriptionPhase, number>;
  }> {
    return this.companies.list(filter);
  }

  @Post()
  @HttpCode(201)
  async create(
    @LoggedInUser() user: SessionUser,
    @Body() dto: CompanyCreateDto,
    @Req() req: Request,
  ): Promise<CompanyResponse> {
    return this.companies.create(dto, asActor(user), sourceFrom(req));
  }

  @Get(':id')
  async detail(@Param('id') id: string): Promise<CompanyResponse> {
    return this.companies.detail(id);
  }

  /** Was die Organisation über die Webseite angefragt hat und was passierte. */
  @Get(':id/inquiries')
  async inquiries(@Param('id') id: string): Promise<InquiriesResponse> {
    return this.companies.inquiries(id);
  }

  @Patch(':id')
  async update(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: CompanyUpdateDto,
    @Req() req: Request,
  ): Promise<CompanyResponse> {
    return this.companies.update(
      id,
      dto,
      asActor(user),
      sourceFrom(req),
    );
  }

  /** Ersetzt die Ansprechpartnerin und schreibt die Wechselnotiz. */
  @Post(':id/contact-person')
  @HttpCode(200)
  async contactPersonChange(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: ContactPersonChangeDto,
    @Req() req: Request,
  ): Promise<CompanyResponse> {
    return this.companies.contactPersonChange(
      id,
      dto,
      asActor(user),
      sourceFrom(req),
    );
  }
}

/** Der Akteur kommt aus der Sitzung, niemals aus dem Body. */
export function asActor(user: SessionUser): Actor {
  return { userId: user.id, name: user.username };
}
