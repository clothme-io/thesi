import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IsUUID, IsIn, IsInt, Min, Max } from 'class-validator';
import { sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import Stripe from 'stripe';
import { DrizzleAsyncProvider } from 'src/dbConfig/drizzle/drizzle.provider';
import { workspaceContext } from '../brand-workspaces/workspace-context';
import { BillingService } from '../billing/billing.service';
import { ConnectService } from '../connect/connect.service';
import {
  commissionEligibleAt,
  DEFAULT_COMMISSION_RULES,
} from '../campaigns/commission-rules';
import type { CommissionEventDto } from './commission-event.dto';

export class RewardApproval {
  @IsIn(['sale', 'install']) kind!: 'sale' | 'install';
  @IsUUID() sourceId!: string;
  @IsUUID() eventId!: string;
  @IsInt() @Min(50) @Max(99999999) amountCents!: number;
}
type Operation = {
  id: string;
  kind: string;
  source_id: string;
  event_id: string;
  creator_id: string;
  amount_cents: number;
  destination: string;
  platform_id: string;
  customer_id: string;
  method_id: string;
  intent_id: string | null;
  state: string;
  created_at: Date;
};

export function verifiedSale(source: CommissionEventDto) {
  const p = source.paymentEvidence;
  return (
    !!p &&
    p.source === 'stripe' &&
    p.capturedCents >= source.netSaleCents &&
    p.capturedCents > 0 &&
    p.creditCapturedCents === 0 &&
    p.refundedCents === 0 &&
    !source.fullyRefunded &&
    !source.refundedNetCents &&
    p.chargeIds.some((id) => /^ch_[a-zA-Z0-9]+$/.test(id)) &&
    p.paymentIntentIds.some((id) => /^pi_[a-zA-Z0-9]+$/.test(id))
  );
}

@Injectable()
export class RewardPayoutService {
  constructor(
    @Inject(DrizzleAsyncProvider) private db: NodePgDatabase,
    private config: ConfigService,
    private billing: BillingService,
    private connect: ConnectService,
  ) {}
  async onApplicationBootstrap() {
    if (this.config.get('THESI_REWARD_PAYOUTS_ENABLED') !== true) return;
    await this.platform();
    await this.db.execute(sql`SELECT id FROM thesi.reward_payout LIMIT 0`);
  }
  protected client() {
    return new Stripe(this.config.getOrThrow<string>('STRIPE_SECRET_KEY'), {
      timeout: 12000,
      maxNetworkRetries: 0,
    });
  }
  private async platform() {
    if (
      this.config.get('THESI_REWARD_PAYOUTS_ENABLED') !== true ||
      this.config.get('COMMISSION_SETTLEMENT_ENABLED') === true
    )
      throw new ServiceUnavailableException('Reward payments are disabled');
    const stripe = this.client();
    const account = await stripe.accounts.retrieve(null);
    if (
      account.id !== this.config.getOrThrow('THESI_STRIPE_ACCOUNT_ID') ||
      account.id !== this.config.getOrThrow('STRIPE_PLATFORM_ACCOUNT_ID') ||
      account.id === this.config.getOrThrow('CLOTHME_STRIPE_ACCOUNT_ID')
    )
      throw new ConflictException('Verify the Thesi payment account');
    return { stripe, platformId: account.id };
  }
  async approve(user: { sub: string; role: string }, input: RewardApproval) {
    const w = workspaceContext.getStore();
    if (
      user.role !== 'brand' ||
      !w ||
      w.role !== 'owner' ||
      w.actorUserId !== user.sub ||
      w.ownerUserId !== user.sub
    )
      throw new ForbiddenException('Only the brand owner can approve rewards');
    const { stripe, platformId } = await this.platform();
    if (
      !Number.isSafeInteger(input.amountCents) ||
      input.amountCents < 50 ||
      input.amountCents > 99999999
    )
      throw new BadRequestException('Invalid reward');
    const sale = input.kind === 'sale';
    const op = await this.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.sourceId.toLowerCase()},0))`,
      );
      const existing = (
        await tx.execute(
          sql`SELECT * FROM thesi.reward_payout WHERE kind=${input.kind} AND source_id=${input.sourceId}::uuid AND workspace_id=${w.workspaceId}::uuid`,
        )
      ).rows[0] as Operation | undefined;
      if (existing) {
        if (
          existing.event_id !== input.eventId ||
          existing.amount_cents !== input.amountCents ||
          existing.platform_id !== platformId
        )
          throw new ConflictException(
            'Review the existing payment before continuing',
          );
        return existing;
      }
      const rows = await tx.execute(
        sale
          ? sql`SELECT e.*,s.payment_snapshot#>>'{hybrid,affiliate,payoutHandler}' handler,s.payment_snapshot#>'{hybrid,affiliate,rules}' rules FROM thesi.commission_earning_event e
 JOIN thesi.creator_click_grant g ON g.id=e.receipt_id JOIN thesi.creator_tracking_link l ON l.id=g.tracking_link_id JOIN thesi.campaign_acceptance_snapshot s ON s.id=l.acceptance_snapshot_id
 WHERE e.workspace_id=${w.workspaceId}::uuid AND e.order_line_id=${input.sourceId}::uuid ORDER BY revision DESC LIMIT 1`
          : sql`SELECT i.*, s.payment_snapshot#>>'{hybrid,affiliate,payoutHandler}' handler FROM thesi.commission_install_event i JOIN thesi.campaign_acceptance_snapshot s ON s.id=i.acceptance_snapshot_id WHERE i.workspace_id=${w.workspaceId}::uuid AND event_id=${input.sourceId}::uuid`,
      );
      const row = rows.rows[0];
      if (!row || row.creator_user_id === user.sub)
        throw new ForbiddenException('Reward unavailable');
      if (row.handler !== 'thesi')
        throw new ConflictException(
          'This agreement uses a different payment arrangement',
        );
      if (
        row.event_id !== input.eventId ||
        row.currency !== 'USD' ||
        Number(row.accrued_cents) !== input.amountCents ||
        row.state !== 'under_review'
      )
        throw new ConflictException(
          'Refresh earnings and review the current reward',
        );
      if (sale) {
        const source = row.source as CommissionEventDto,
          rules = row.rules ?? DEFAULT_COMMISSION_RULES;
        if (
          !verifiedSale(source) ||
          Date.parse(
            commissionEligibleAt(
              source.purchasedAt,
              rules as typeof DEFAULT_COMMISSION_RULES,
            ),
          ) > Date.now() ||
          input.amountCents <
            (rules as typeof DEFAULT_COMMISSION_RULES).minimumPayoutCents
        )
          throw new BadRequestException(
            'Check payment evidence, review period and minimum payout',
          );
        const previous = await tx.execute(
          sql`SELECT 1 FROM thesi.commission_settlement_request WHERE order_line_id=${input.sourceId}::uuid LIMIT 1`,
        );
        if (previous.rows.length)
          throw new ConflictException(
            'This sale already has a settlement request',
          );
      }
      const creator = await this.connect.getCreatorPayoutReadiness(
        String(row.creator_user_id),
      );
      if (
        !creator.ready ||
        !creator.accountId ||
        creator.accountId === platformId ||
        creator.accountId === this.config.get('CLOTHME_STRIPE_ACCOUNT_ID')
      )
        throw new BadRequestException('Creator payout setup is incomplete');
      const card = await this.billing.resolveCampaignFundingChargeContext(
        user.sub,
        w.workspaceId,
      );
      if (!card?.stripeConfigured || !card.paymentMethodId)
        throw new BadRequestException('Add a payment method in Thesi first');
      const result =
        await tx.execute(sql`INSERT INTO thesi.reward_payout(kind,source_id,event_id,workspace_id,creator_id,approved_by,amount_cents,platform_id,destination,customer_id,method_id)
 VALUES(${input.kind},${input.sourceId}::uuid,${row.event_id}::uuid,${w.workspaceId}::uuid,${row.creator_user_id},${user.sub},${input.amountCents},${platformId},${creator.accountId},${card.customerId},${card.paymentMethodId}) RETURNING *`);
      return result.rows[0] as Operation;
    });
    return this.process(op, stripe);
  }
  // Persist the immutable request before Stripe. Retry only with identical parameters.
  private async process(op: Operation, stripe: Stripe) {
    if (op.state !== 'pending') return { state: op.state };
    if (
      !op.intent_id &&
      Date.now() - new Date(op.created_at).getTime() >= 23 * 3600000
    )
      return this.review(op);
    let pi: Stripe.PaymentIntent;
    try {
      if (op.intent_id)
        pi = await stripe.paymentIntents.retrieve(op.intent_id, {
          expand: ['latest_charge'],
        });
      else
        pi = await stripe.paymentIntents.create(
          {
            amount: op.amount_cents,
            currency: 'usd',
            customer: op.customer_id,
            payment_method: op.method_id,
            payment_method_types: ['card'],
            // The ledger needs the destination transfer ID at confirmation.
            capture_method: 'automatic',
            confirm: true,
            off_session: true,
            transfer_data: { destination: op.destination },
            expand: ['latest_charge'],
            metadata: { type: 'thesi_reward', rewardId: op.id },
          },
          { idempotencyKey: 'thesi-reward:' + op.id },
        );
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeError &&
        error.code === 'idempotency_key_in_use'
      )
        return { state: 'pending' };
      if (error instanceof Stripe.errors.StripeCardError)
        return this.review(op);
      throw new ServiceUnavailableException(
        'Payment confirmation pending. Check the same reward again.',
      );
    }
    if (
      pi.livemode ||
      pi.metadata.rewardId !== op.id ||
      pi.amount !== op.amount_cents ||
      pi.currency !== 'usd' ||
      pi.customer !== op.customer_id ||
      pi.payment_method !== op.method_id ||
      pi.metadata.type !== 'thesi_reward' ||
      pi.transfer_data?.destination !== op.destination
    )
      return this.review(op);
    if (pi.status === 'processing') return this.pending(op, pi.id);
    if (pi.status !== 'succeeded') return this.review(op);
    const ch = pi.latest_charge;
    if (
      !ch ||
      typeof ch === 'string' ||
      ch.payment_intent !== pi.id ||
      ch.amount !== op.amount_cents ||
      ch.currency !== 'usd' ||
      !ch.paid ||
      !ch.captured ||
      ch.amount_refunded ||
      ch.disputed ||
      pi.amount_received !== op.amount_cents
    )
      return this.review(op);
    // Older async captures can succeed before Stripe attaches the transfer.
    if (!ch.transfer) return this.pending(op, pi.id);
    if (typeof ch.transfer !== 'string') return this.review(op);
    const updated = await this.db.execute(
      sql`UPDATE thesi.reward_payout SET intent_id=${pi.id},charge_id=${ch.id},transfer_id=${ch.transfer},state='transferred',updated_at=now() WHERE id=${op.id}::uuid AND state='pending' RETURNING state`,
    );
    if (!updated.rows.length)
      return {
        state: (
          await this.db.execute(
            sql`SELECT state FROM thesi.reward_payout WHERE id=${op.id}::uuid`,
          )
        ).rows[0].state,
      };
    return { state: 'transferred' };
  }
  private async pending(op: Operation, intent: string) {
    const result = await this.db.execute(
      sql`UPDATE thesi.reward_payout SET intent_id=${intent},updated_at=now() WHERE id=${op.id}::uuid AND state='pending' RETURNING state`,
    );
    if (result.rows.length) return { state: 'pending' };
    const current = await this.db.execute(
      sql`SELECT state FROM thesi.reward_payout WHERE id=${op.id}::uuid`,
    );
    return { state: current.rows[0].state };
  }
  private async review(op: Operation) {
    await this.db.execute(
      sql`UPDATE thesi.reward_payout SET state='review',updated_at=now() WHERE id=${op.id}::uuid AND state='pending'`,
    );
    return { state: 'review' };
  }
  async reconcile(event: Stripe.Event) {
    if (
      this.config.get('THESI_REWARD_PAYOUTS_ENABLED') !== true ||
      event.account ||
      event.livemode
    )
      return;
    if (
      event.type === 'payment_intent.succeeded' ||
      event.type === 'payment_intent.payment_failed'
    ) {
      const pi = event.data.object;
      if (pi.metadata.type !== 'thesi_reward' || !pi.metadata.rewardId) return;
      const { stripe, platformId } = await this.platform();
      const op = (
        await this.db.execute(
          sql`SELECT * FROM thesi.reward_payout WHERE id=${pi.metadata.rewardId}::uuid AND platform_id=${platformId}`,
        )
      ).rows[0] as Operation | undefined;
      if (op && (!op.intent_id || op.intent_id === pi.id))
        await this.process({ ...op, intent_id: pi.id }, stripe);
    } else if (
      event.type === 'charge.refunded' ||
      event.type === 'charge.dispute.created' ||
      event.type === 'transfer.reversed'
    ) {
      const obj = event.data.object;
      const ref = 'charge' in obj ? obj.charge : obj.id;
      const id = typeof ref === 'string' ? ref : ref.id;
      await this.db.execute(
        sql`UPDATE thesi.reward_payout SET state='review',updated_at=now() WHERE charge_id=${id} OR transfer_id=${id}`,
      );
    }
  }
}
