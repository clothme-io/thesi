import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { StripeService } from '../../shared/stripe/stripe.service';
import { RewardPayoutService } from './reward-payout.service';

describe('Thesi payment isolation', () => {
  const secret = 'whsec_local_fixture';
  const config = new ConfigService({
    STRIPE_SECRET_KEY: 'sk_test_local_fixture',
    STRIPE_WEBHOOK_SECRET: secret,
    THESI_STRIPE_ACCOUNT_ID: 'acct_thesiFixture',
    STRIPE_PLATFORM_ACCOUNT_ID: 'acct_thesiFixture',
    CLOTHME_STRIPE_ACCOUNT_ID: 'acct_otherFixture',
    THESI_REWARD_PAYOUTS_ENABLED: true,
  });
  it('rejects another platform before reading rewards', async () => {
    class WrongPlatform extends RewardPayoutService {
      protected client() {
        return {
          accounts: { retrieve: async () => ({ id: 'acct_otherFixture' }) },
        } as unknown as Stripe;
      }
    }
    const service = new WrongPlatform(
      null as never,
      config,
      null as never,
      null as never,
    );
    await expect(service.onApplicationBootstrap()).rejects.toThrow(
      'Verify the Thesi payment account',
    );
  });
  it('rejects modified or unsigned events even in test mode', () => {
    const billing = new StripeService(config);
    const payload = JSON.stringify({
      id: 'evt_local',
      type: 'payment_intent.succeeded',
    });
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret,
    });
    expect(
      billing.constructWebhookEvent(Buffer.from(payload), signature).id,
    ).toEqual('evt_local');
    expect(() =>
      billing.constructWebhookEvent(Buffer.from(payload + ' '), signature),
    ).toThrow();
    expect(() =>
      billing.constructWebhookEvent(Buffer.from(payload), undefined),
    ).toThrow();
  });
});
