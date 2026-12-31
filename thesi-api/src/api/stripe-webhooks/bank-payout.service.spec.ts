import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { StripeService } from 'src/shared/stripe/stripe.service';
import { BankPayoutService } from './bank-payout.service';

const event = {
  account: 'acct_creator',
  type: 'payout.paid',
  created: 100,
  livemode: false,
  data: { object: { object: 'payout', id: 'po_test' } },
} as Stripe.Event;

function setup(automatic = true) {
  const execute = jest.fn().mockResolvedValue({ rows: [{ id: 'creator' }] });
  const db = { execute, transaction: jest.fn((cb) => cb({ execute })) };
  const retrieve = jest.fn().mockResolvedValue({
    id: 'po_test',
    type: 'bank_account',
    automatic,
    reconciliation_status: 'completed',
    status: 'paid',
    created: 90,
    arrival_date: 110,
    currency: 'usd',
    amount: 200,
    livemode: false,
  });
  const list = jest.fn(async function* () {
    for (const source_transfer of ['tr_first', { id: 'tr_second' }])
      yield {
        type: 'payment',
        amount: 100,
        currency: 'usd',
        source: { source_transfer },
      };
  });
  const service = new BankPayoutService(
    db as never,
    new ConfigService({ CLOTHME_STRIPE_ACCOUNT_ID: 'acct_excluded' }),
  );
  Object.assign(service, {
    platform: async () => ({
      payouts: { retrieve },
      balanceTransactions: { list },
    }),
  });
  return { service, execute, retrieve, list };
}

it('only reconciles automatic payouts in the linked account', async () => {
  const { service, execute, retrieve, list } = setup();
  await service.record(event);
  expect(retrieve).toHaveBeenCalledWith(
    'po_test',
    {},
    { stripeAccount: event.account },
  );
  expect(list).toHaveBeenCalledWith(
    expect.objectContaining({ payout: 'po_test' }),
    { stripeAccount: event.account },
  );
  expect(JSON.stringify(execute.mock.calls[2])).toMatch(/tr_first.*tr_second/);
});

it('records manual bank withdrawals without inferring matching rewards', async () => {
  const { service, list, execute } = setup(false);
  expect(await service.record(event)).toBe('bank_payout_synced');
  expect(list).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(2);
});

it('rejects live and excluded accounts and skips unknown creators before Stripe access', async () => {
  const { service, retrieve, execute } = setup();
  await expect(service.record({ ...event, livemode: true })).rejects.toThrow();
  await expect(
    service.record({ ...event, account: 'acct_excluded' }),
  ).rejects.toThrow();
  execute.mockResolvedValueOnce({ rows: [] });
  expect(await service.record(event)).toBe('unlinked_account');
  expect(retrieve).not.toHaveBeenCalled();
});

it('requires independent signatures even without an API key', () => {
  const service = new StripeService(
    new ConfigService({
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: 'platform',
      STRIPE_CONNECT_WEBHOOK_SECRET: 'connect',
    }),
  );
  const payload = JSON.stringify(event);
  const body = Buffer.from(payload);
  const sign = (secret: string) =>
    Stripe.webhooks.generateTestHeaderString({ payload, secret });
  expect(service.constructConnectEvent(body, sign('connect'))).toEqual(event);
  expect(() => service.constructConnectEvent(body, sign('platform'))).toThrow();
  expect(() => service.constructConnectEvent(body, undefined)).toThrow();
  expect(() => service.constructWebhookEvent(body, sign('connect'))).toThrow();
});
