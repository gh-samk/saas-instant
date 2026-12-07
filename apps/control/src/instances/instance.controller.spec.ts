import { InstanceController } from './instance.controller';

describe('InstanceController.available', () => {
  it('prüft gegen das Abo der gewählten App, nicht gegen die Organisations-ID', async () => {
    const instances = { checkSubdomain: jest.fn().mockResolvedValue({ available: true }) };
    const subscriptions = { resolve: jest.fn().mockResolvedValue('abo-1') };
    const controller = new InstanceController(instances as never, {} as never, {} as never, {} as never, subscriptions as never);

    await expect(controller.available('org-1', { value: 'neu', app: 'zweite' })).resolves.toEqual({ available: true });

    expect(subscriptions.resolve).toHaveBeenCalledWith('org-1', 'zweite', false);
    expect(instances.checkSubdomain).toHaveBeenCalledWith('neu', 'abo-1');
  });

  it('prüft ohne Abo nur gegen die Verwaltung', async () => {
    const instances = { checkSubdomain: jest.fn().mockResolvedValue({ available: true }) };
    const subscriptions = { resolve: jest.fn().mockResolvedValue(null) };
    const controller = new InstanceController(instances as never, {} as never, {} as never, {} as never, subscriptions as never);
    await controller.available('org-1', { value: 'neu' });
    expect(instances.checkSubdomain).toHaveBeenCalledWith('neu', undefined);
  });
});
