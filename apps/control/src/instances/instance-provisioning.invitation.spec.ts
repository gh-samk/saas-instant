import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { CryptoService } from '../crypto/crypto.service';
import { ProviderMock, mockProvisioner, registryOf } from '../test-support/provider-mock';
import { InstanceContractService } from './instance-contract.service';
import { InstanceProvisioningService } from './instance-provisioning.service';

/** Automatische Einladung, sobald eine Instanz aktiv wird — für Admin-Anlage und Selbstregistrierung. */
function setup(subscription: { registrationKind: string | null; confirmedAt: Date | null }, adopted = [1]) {
  const updateMany = jest.fn();
  for (const count of adopted) updateMany.mockResolvedValueOnce({ count });
  const prisma = {
    instance: {
      updateMany,
      findUnique: jest.fn().mockResolvedValue({ subscriptionId: 's1', subscription }),
    },
  };
  const send = jest.fn().mockResolvedValue({ sent: true, email: 'a@example.com' });
  const service = new InstanceProvisioningService(
    prisma as never,
    { log: jest.fn().mockResolvedValue(undefined) } as never,
    new InstanceContractService({ get: () => undefined } as unknown as ConfigService),
    registryOf(mockProvisioner(new ProviderMock())),
    async () => undefined,
    async () => true,
    new CryptoService({ get: () => 'test-schluessel-mindestens-32-zeichen-lang-x' } as never),
    { send } as never,
  );
  const recheck = () => service.checkReachability('i1', 'muster', { name: 'sam', userId: null });
  return { send, recheck };
}

describe('Einladung beim Aktivwerden', () => {
  it('Admin-Anlage (ohne registrationKind): die Einladung geht automatisch hinaus', async () => {
    const { send, recheck } = setup({ registrationKind: null, confirmedAt: null });
    await recheck();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('s1', { name: 'instanz-aufbau', userId: null }, { ip: null, userAgent: null });
  });

  it('Registrierung ohne bestätigte Adresse: keine Einladung', async () => {
    const { send, recheck } = setup({ registrationKind: 'trial', confirmedAt: null });
    await recheck();
    expect(send).not.toHaveBeenCalled();
  });

  it('Registrierung mit bestätigter Adresse: Einladung wie bisher', async () => {
    const { send, recheck } = setup({ registrationKind: 'trial', confirmedAt: new Date() });
    await recheck();
    expect(send).toHaveBeenCalledWith('s1', { name: 'registration', userId: null }, { ip: null, userAgent: null });
  });

  it('keine Ansprechadresse: kein Versand, der Aufbau bleibt heil', async () => {
    const { send, recheck } = setup({ registrationKind: null, confirmedAt: null });
    send.mockResolvedValue({ sent: false, email: '', reason: 'no_address' });
    await expect(recheck()).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('wirft der Versand, bleibt der Aufbau heil und der Fehler steht nur im Log', async () => {
    const { send, recheck } = setup({ registrationKind: null, confirmedAt: null });
    send.mockRejectedValue(new Error('SMTP weg'));
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(recheck()).resolves.toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('SMTP weg'));
    log.mockRestore();
  });

  it('meldet zweimal fertig (Aufbau und „Erneut prüfen"): es geht nur eine Mail hinaus', async () => {
    const { send, recheck } = setup({ registrationKind: null, confirmedAt: null }, [1, 0]);
    await recheck();
    await recheck();
    expect(send).toHaveBeenCalledTimes(1);
  });
});
