import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import type { IntakeAccessService } from './intake-access.service';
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

  it('lässt sie weg, wenn die Organisation mehrere Apps hat oder keine', async () => {
    for (const slugs of [['alpha', 'beta'], []]) {
      const { service, send } = management(slugs);
      await service.sendAgain('c1', actor);
      expect(send).toHaveBeenCalledWith('c1', 'Verein', 'a@example.com', actor, false, undefined);
    }
  });
});
