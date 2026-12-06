import { HttpStatus, Injectable } from '@nestjs/common';
import type { AppMailKind } from '.prisma/control-client';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { SessionUser } from '../auth/session.service';
import { BusinessError } from '../common/errors/business-error';
import type { InquirySource } from '../common/inquiry-source';
import { APP_MAIL, APP_MAIL_KINDS, checkAppMail, isAppMailKind, subjectPlaceholders } from '../mail/app-mail-templates';
import { PrismaService } from '../prisma/prisma.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import type { AppMailTemplateDto } from './dto/app-settings.dto';

export interface AppMailTemplateResponse {
  kind: AppMailKind;
  /** Bezeichnung der Phase beziehungsweise des Anlasses. */
  label: string;
  subject: string;
  text: string;
  standardSubject: string;
  standardText: string;
  customized: boolean;
  placeholders: string[];
  subjectPlaceholders: string[];
  requiredPlaceholders: string[];
}

class AppMailKindUnknownError extends BusinessError {
  constructor(kind: string) {
    super('app_mail_kind_unknown', 'Diese Mailart gibt es nicht.', HttpStatus.NOT_FOUND, { kind });
  }
}

class AppMailInvalidError extends BusinessError {
  constructor(message: string) {
    super('app_mail_invalid', message, HttpStatus.BAD_REQUEST);
  }
}

/**
 * Die Kundenmail-Vorlagen je App: Anpassung speichern, auf den Standard zurücksetzen (löscht nur die Anpassung, keinen
 * Beleg) und auflisten. Änderung und Audit-Eintrag stehen in einer Transaktion.
 */
@Injectable()
export class AppMailTemplateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private shown(
    kind: AppMailKind,
    row: { subject: string; text: string } | undefined,
  ): AppMailTemplateResponse {
    const d = APP_MAIL[kind];
    return {
      kind,
      label: d.label,
      subject: row?.subject ?? d.subject,
      text: row?.text ?? d.text,
      standardSubject: d.subject,
      standardText: d.text,
      customized: row !== undefined,
      placeholders: [...d.placeholders],
      subjectPlaceholders: subjectPlaceholders(kind),
      requiredPlaceholders: [...d.required],
    };
  }

  private async app(slug: string): Promise<{ id: string }> {
    const app = await this.prisma.app.findFirst({ where: { slug, active: true }, select: { id: true } });
    if (app === null) throw new AppNotFoundError(slug);
    return app;
  }

  async list(slug: string): Promise<AppMailTemplateResponse[]> {
    const app = await this.app(slug);
    const rows = await this.prisma.appMailTemplate.findMany({ where: { appId: app.id } });
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    return APP_MAIL_KINDS.map((kind) => this.shown(kind, byKind.get(kind)));
  }

  async save(
    slug: string,
    kind: string,
    dto: AppMailTemplateDto,
    user: Pick<SessionUser, 'id' | 'username'>,
    source: InquirySource,
  ): Promise<AppMailTemplateResponse> {
    if (!isAppMailKind(kind)) throw new AppMailKindUnknownError(kind);
    const problem = checkAppMail(kind, dto.subject, dto.text);
    if (problem !== null) throw new AppMailInvalidError(problem);
    const app = await this.app(slug);
    return this.prisma.$transaction(async (tx) => {
      const where = { appId_kind: { appId: app.id, kind } };
      const before = await tx.appMailTemplate.findUnique({ where });
      const row = await tx.appMailTemplate.upsert({
        where,
        create: { appId: app.id, kind, subject: dto.subject, text: dto.text, updatedBy: user.username },
        update: { subject: dto.subject, text: dto.text, updatedBy: user.username },
      });
      await this.audit.log(
        {
          userId: user.id,
          actor: user.username,
          action: AUDIT_ACTION.appMailSaved,
          objectType: 'App',
          objectId: app.id,
          beforeValue: { app: slug, kind, subject: before?.subject ?? null, text: before?.text ?? null },
          afterValue: { app: slug, kind, subject: row.subject, text: row.text },
          ip: source.ip,
          userAgent: source.userAgent,
        },
        tx,
      );
      return this.shown(kind, row);
    });
  }

  async reset(
    slug: string,
    kind: string,
    user: Pick<SessionUser, 'id' | 'username'>,
    source: InquirySource,
  ): Promise<AppMailTemplateResponse> {
    if (!isAppMailKind(kind)) throw new AppMailKindUnknownError(kind);
    const app = await this.app(slug);
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.appMailTemplate.findUnique({ where: { appId_kind: { appId: app.id, kind } } });
      if (before !== null) {
        await tx.appMailTemplate.delete({ where: { id: before.id } });
        await this.audit.log(
          {
            userId: user.id,
            actor: user.username,
            action: AUDIT_ACTION.appMailReset,
            objectType: 'App',
            objectId: app.id,
            beforeValue: { app: slug, kind, subject: before.subject, text: before.text },
            afterValue: { app: slug, kind, customized: false },
            ip: source.ip,
            userAgent: source.userAgent,
          },
          tx,
        );
      }
      return this.shown(kind, undefined);
    });
  }
}
