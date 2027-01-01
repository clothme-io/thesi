import { CampaignFundingService } from './campaign-funding.service';
import { workspaceContext } from '../brand-workspaces/workspace-context';

describe('campaign deposit eligibility', () => {
  it('routes incomplete new drafts to Thesi and preserves funded routing', async () => {
    const service = new CampaignFundingService(
      { execute: async () => ({ rows: [{ id: 'locked' }] }) } as any,
      { get: () => true } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const draft = {
      payment: { model: 'app_install', hybrid: { affiliate: {} } },
    } as any;
    await service.configureDraft(draft);
    expect(draft.payment.hybrid.affiliate.payoutHandler).toBe('thesi');
    const saved = {
      ...draft.payment.hybrid.affiliate,
      payoutHandler: 'clothme',
      fundingTerms: 'Original terms',
    };
    await service.configureDraft(draft, {
      id: 'funded',
      payment: { model: 'app_install', hybrid: { affiliate: saved } },
    });
    expect(draft.payment.hybrid.affiliate).toEqual(saved);
  });

  it.each([
    ['app_install', 'fixed_amount_per_install', true],
    ['commission', 'fixed_amount_per_install', true],
    ['product_commission', 'fixed_amount_per_sale', false],
    ['commission', 'percentage_of_sale', false],
  ] as const)(
    '%s / %s checks product selection before billing',
    async (model, commissionType, install) => {
      const campaign = {
        status: 'draft',
        creator_capacity: 1,
        workspace_id: 'workspace',
        payment: {
          model,
          hybrid: {
            affiliate: { fundingFlowVersion: 1, commissionType },
            base: {
              enabled: true,
              amountCents: 200,
              currency: 'USD',
              trigger: 'content_accepted',
            },
          },
        },
      };
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ rows: [campaign] })
        .mockResolvedValueOnce({ rows: [] });
      const resolveCampaignFundingChargeContext = jest
        .fn()
        .mockResolvedValue(null);
      const service = new CampaignFundingService(
        { execute } as any,
        { get: () => true } as any,
        { resolveCampaignFundingChargeContext } as any,
        {} as any,
        {} as any,
      );
      const request = workspaceContext.run(
        { workspaceId: 'workspace', actorUserId: 'brand', role: 'owner' },
        () => service.deposit('brand', 'campaign', 200),
      );
      await expect(request).rejects.toThrow(
        install ? /default payment method/ : /promoted product/,
      );
      expect(resolveCampaignFundingChargeContext).toHaveBeenCalledTimes(
        install ? 1 : 0,
      );
    },
  );
});
