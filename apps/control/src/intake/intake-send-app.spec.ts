import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import type { IntakeAccessService } from './intake-access.service';
import { MailAppUnknownError } from '../mail/mail.service';
import { IntakeManagementService, type IntakeSendService } from './intake-send.service';

function management(slugs: string[], endedSlugs: string[] = []) {
  const send = jest.fn(async () => ({ sent: true }));
  const prisma = {
    company: {
      findUnique: async () => ({ name: 'Verein', contactEmail: 'a@example.com', subscriptions: [...slugs.map((slug) => ({ phase: 'trial', slug })), ...endedSlugs.map((slug) => ({ phase: 'ended', slug }))].map(({ phase, slug }) => ({ paymentInterval: null, phase, app: { slug } })) }),
    },
  } as unknown as PrismaService;
  const service = new IntakeManagementService(prisma, {} as ConfigService, {} as IntakeAccessService, { send } as unknown as IntakeSendService);
  return { service, send };
}

describe('Aufnahmelink erneut senden: Marke der App', () => {
  const actor = { name: 'Personal', userId: null };

  it('gibt die App weiter, wenn die Organisation genau eine hat (auch bei mehreren Abos derselben App)', async () => {
    const { service, send } = management(['alpha', 'alpha']);
    await service.sendAgain('c1', actor);
    expect(send).toHaveBeenCalledWith('c1', 'Verein', 'a@example.com', actor, false, 'alpha');
  });

  it('zählt beendete Abos anderer Apps nicht mit', async () => {
    const { service, send } = management(['alpha'], ['beta']);
    await service.sendAgain('c1', actor);
    expect(send).toHaveBeenCalledWith('c1', 'Verein', 'a@example.com', actor, false, 'alpha');
  });

  it('sendet nichts, wenn die App nicht eindeutig ist: mehrere Apps ohne Angabe, keine, oder eine fremde', async () => {
    const cases = [
      [['alpha', 'beta'], undefined, /mehrere Apps \(alpha, beta\)/],
      [[], undefined, /kein laufendes Abo\./],
      [['alpha'], 'beta', /kein laufendes Abo dieser App/],
    ] as const;
    for (const [slugs, app, message] of cases) {
      const { service, send } = management([...slugs]);
      const error = await service.sendAgain('c1', actor, app).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MailAppUnknownError);
      expect(JSON.stringify((error as MailAppUnknownError).getResponse())).toMatch(message);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('nimmt bei mehreren Apps die gewählte', async () => {
    const { service, send } = management(['alpha', 'beta']);
    await service.sendAgain('c1', actor, 'beta');
    expect(send).toHaveBeenCalledWith('c1', 'Verein', 'a@example.com', actor, false, 'beta');
  });
});
