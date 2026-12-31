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
  it('saves delayed transfer confirmation and retrieves the same intent on retry', async () => {
    const db = {
      execute: jest.fn().mockResolvedValue({ rows: [{ state: 'pending' }] }),
    };
    const service = new RewardPayoutService(
      db as never,
      config,
      null as never,
      null as never,
    );
    const op = {
      id: 'reward',
      state: 'pending',
      created_at: new Date(),
      amount_cents: 150,
      customer_id: 'cus_test',
      method_id: 'pm_test',
      destination: 'acct_creator',
    };
    const charge = {
      id: 'ch_test',
      payment_intent: 'pi_test',
      amount: 150,
      currency: 'usd',
      paid: true,
      captured: true,
      transfer: null,
    };
    const intent = {
      id: 'pi_test',
      metadata: { type: 'thesi_reward', rewardId: op.id },
      amount: 150,
      currency: 'usd',
      amount_received: 150,
      status: 'succeeded',
      customer: op.customer_id,
      payment_method: op.method_id,
      transfer_data: { destination: op.destination },
      latest_charge: charge,
    };
    const paymentIntents = {
      create: jest.fn().mockResolvedValue(intent),
      retrieve: jest
        .fn()
        .mockResolvedValue({
          ...intent,
          latest_charge: { ...charge, transfer: 'tr_test' },
        }),
    };
    const stripe = { paymentIntents } as unknown as Stripe;
    await expect(service['process'](op as never, stripe)).resolves.toEqual({
      state: 'pending',
    });
    expect(paymentIntents.create.mock.calls[0][0].capture_method).toBe(
      'automatic',
    );
    await expect(
      service['process']({ ...op, intent_id: intent.id } as never, stripe),
    ).resolves.toEqual({ state: 'transferred' });
    expect(paymentIntents.create).toHaveBeenCalledTimes(1);
    expect(paymentIntents.retrieve).toHaveBeenCalledWith(intent.id, {
      expand: ['latest_charge'],
    });
    paymentIntents.create.mockRejectedValueOnce(
      new Stripe.errors.StripeInvalidRequestError({
        code: 'idempotency_key_in_use',
        message: 'Concurrent request',
      }),
    );
    await expect(service['process'](op as never, stripe)).resolves.toEqual({
      state: 'pending',
    });
  });
});
