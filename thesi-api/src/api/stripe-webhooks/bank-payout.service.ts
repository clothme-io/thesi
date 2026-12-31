import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import Stripe from 'stripe';
import { DrizzleAsyncProvider } from 'src/dbConfig/drizzle/drizzle.provider';

@Injectable()
export class BankPayoutService {
  constructor(
    @Inject(DrizzleAsyncProvider) private db: NodePgDatabase,
    private config: ConfigService,
  ) {}

  protected async platform() {
    const key = this.config.get<string>('STRIPE_SECRET_KEY')?.trim();
    const platform = this.config.get<string>('THESI_STRIPE_ACCOUNT_ID');
    const excluded = this.config.get<string>('CLOTHME_STRIPE_ACCOUNT_ID');
    if (
      !key ||
      !/^(sk|rk)_test_/.test(key) ||
      !platform ||
      !excluded ||
      platform === excluded ||
      platform !== this.config.get('STRIPE_PLATFORM_ACCOUNT_ID')
    )
      throw new ServiceUnavailableException(
        'Verify Thesi sandbox configuration',
      );
    const stripe = new Stripe(key, { timeout: 10000, maxNetworkRetries: 1 });
    if ((await stripe.accounts.retrieve(null)).id !== platform)
      throw new ServiceUnavailableException('Wrong Stripe sandbox');
    return stripe;
  }

  async record(event: Stripe.Event) {
    const account = event.account;
    if (
      event.livemode ||
      !account ||
      !/^acct_[a-zA-Z0-9]+$/.test(account) ||
      account === this.config.get('CLOTHME_STRIPE_ACCOUNT_ID') ||
      account === this.config.get('THESI_STRIPE_ACCOUNT_ID')
    )
      throw new Error('Invalid connected account');
    if (event.data.object.object !== 'payout')
      throw new Error('Unexpected Stripe object');
    const id = event.data.object.id;
    if (!/^po_[a-zA-Z0-9]+$/.test(id)) throw new Error('Invalid payout');
    const owners = await this.db.execute(
      sql`SELECT id FROM public.thesi_users WHERE role='creator' AND stripe_connect_account_id=${account} LIMIT 2`,
    );
    if (!owners.rows.length) return 'unlinked_account';
    if (owners.rows.length !== 1) throw new Error('Ambiguous creator');
    const creator = owners.rows[0].id;
    const stripe = await this.platform();
    // Retrieve the latest state even for late or out-of-order deliveries.
    const options = { stripeAccount: account };
    const payout = await stripe.payouts.retrieve(id, {}, options);
    if (payout.livemode || payout.id !== id) throw new Error('Wrong payout');
    if (payout.type !== 'bank_account') return 'non_bank_payout';
    const members = new Map<string, number>();
    // Manual withdrawals have no deterministic per-transfer allocation.
    if (payout.automatic && payout.reconciliation_status === 'completed') {
      for await (const t of stripe.balanceTransactions.list(
        { payout: id, limit: 100, expand: ['data.source'] },
        options,
      )) {
        if (
          t.type !== 'payment' ||
          t.amount <= 0 ||
          t.currency !== payout.currency
        )
          continue;
        const charge = t.source as Stripe.Charge;
        if (!charge || typeof charge === 'string')
          throw new Error('Missing payment expansion');
        const ref = charge.source_transfer;
        const transfer = typeof ref === 'string' ? ref : ref?.id;
        if (transfer) members.set(transfer, t.amount);
      }
    } else if (
      event.type === 'payout.reconciliation_completed' &&
      payout.automatic
    ) {
      throw new Error('Payout reconciliation pending');
    }
    await this.db.transaction(async (tx) => {
      const saved =
        await tx.execute(sql`INSERT INTO thesi.creator_bank_payout AS b
        (account_id,payout_id,creator_id,automatic,amount_cents,currency,status,created_at,arrival_date,event_time)
        VALUES (${account},${id},${creator},${payout.automatic},${payout.amount},${payout.currency},${payout.status},to_timestamp(${payout.created}),
          (to_timestamp(${payout.arrival_date}) AT TIME ZONE 'UTC')::date,${event.created})
        ON CONFLICT(account_id,payout_id) DO UPDATE SET status=excluded.status,arrival_date=excluded.arrival_date,event_time=excluded.event_time
        WHERE b.creator_id=excluded.creator_id AND b.event_time<=excluded.event_time
          AND (b.status NOT IN ('failed','canceled') OR b.status=excluded.status)
          AND (b.status<>'paid' OR excluded.status IN ('paid','failed','canceled'))
          AND (b.status<>'in_transit' OR excluded.status<>'pending') RETURNING payout_id`);
      if (!saved.rows.length) return;
      if (members.size)
        await tx.execute(sql`INSERT INTO thesi.creator_bank_transfer(account_id,payout_id,transfer_id,amount_cents)
        SELECT ${account},${id},k,v::bigint FROM jsonb_each_text(${JSON.stringify(Object.fromEntries(members))}::jsonb) AS x(k,v)
        ON CONFLICT DO NOTHING`);
    });
    return 'bank_payout_synced';
  }
}
