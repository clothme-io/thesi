import {verifiedSale} from './reward-payout.service';
import {commissionEligibleAt,DEFAULT_COMMISSION_RULES} from '../campaigns/commission-rules';
import { promotedProducts } from '../campaigns/promoted-products';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql, type SQL } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { isDeepStrictEqual } from 'node:util';
import { DrizzleAsyncProvider } from 'src/dbConfig/drizzle/drizzle.provider';
import * as schema from 'src/dbConfig/drizzle/schema';
import {
  assertCommissionPayment,
  isProductCommissionPayment,
} from '../campaigns/commission-payment';
import { workspaceContext } from '../brand-workspaces/workspace-context';
import { CommissionEventDto } from './commission-event.dto';
import { commissionResult } from './commission-math';
@Injectable()
export class CommissionEarningsService implements OnApplicationBootstrap {
  constructor(
    @Inject(DrizzleAsyncProvider)
    private readonly db: NodePgDatabase<typeof schema>,
    private readonly config: ConfigService,
  ) {}
  private enabled() {
    if (this.config.get('COMMISSION_EARNINGS_ENABLED') !== true)
      throw new ServiceUnavailableException(
        'Commission reporting is unavailable',
      );
  }
  async onApplicationBootstrap() {
    if (this.config.get('COMMISSION_EARNINGS_ENABLED') !== true) return;
    const r = await this.db.execute(
      sql`SELECT to_regclass('thesi.commission_earning_event') IS NOT NULL AS ready`,
    );
    if (!r.rows[0]?.ready)
      throw new Error(
        'Commission earnings require Thesi V37 before activation',
      );
  }
  async ingest(event: CommissionEventDto) {
    this.enabled();
    event = JSON.parse(JSON.stringify(event)) as CommissionEventDto;
    return this.db.transaction(async (tx) => {
      // Serializes all receipts for the same external order line, including first insertion.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${event.orderLineId}, 0))`,
      );
      const prior = (
        await tx.execute(
          sql`SELECT * FROM thesi.commission_earning_event WHERE order_line_id=${event.orderLineId}::uuid ORDER BY revision DESC LIMIT 1`,
        )
      ).rows[0] as any;
      const duplicate = (
        await tx.execute(
          sql`SELECT source FROM thesi.commission_earning_event WHERE event_id=${event.eventId}::uuid OR (order_line_id=${event.orderLineId}::uuid AND revision=${event.revision})`,
        )
      ).rows;
      if (duplicate.length) {
        if (
          duplicate.length !== 1 ||
          !isDeepStrictEqual(duplicate[0].source, event)
        )
          throw new ConflictException(
            'Event identity was reused with different facts',
          );
        return { accepted: true, duplicate: true };
      }
      if (event.revision !== (prior?.revision ?? 0) + 1)
        throw new ConflictException(
          'Deliver the preceding order-line revision first',
        );
      if (
        prior &&
        (
          [
            'receiptId',
            'orderId',
            'productId',
            'variantId',
            'brandId',
            'vendorId',
            'currency',
            'purchasedAt',
            'netSaleCents',
          ] as const
        ).some((k) => prior.source[k] !== event[k])
      )
        throw new ConflictException(
          'Original sale identity and value cannot change',
        );
      if ((event.refundedNetCents ?? 0) < (prior?.source.refundedNetCents ?? 0))
        throw new ConflictException(
          'Successful merchandise refunds cannot decrease',
        );
      if ((event.refundedPlatformFeeCents ?? 0) < (prior?.source.refundedPlatformFeeCents ?? 0)) throw new ConflictException('Successful platform fee refunds cannot decrease');
      if (prior?.source.fullyRefunded && !event.fullyRefunded)
        throw new ConflictException('A fully refunded sale cannot be restored');
      // Historical receipt: expiry/revocation today must not erase a purchase already attributed at checkout.
      const r = (
        await tx.execute(sql`SELECT COALESCE(to_jsonb(l)->>'product_id',s.payment_snapshot#>>'{promotedProduct,productId}') AS product_id,s.payment_snapshot AS payment,s.creator_user_id,s.campaign_id,g.clicked_at,g.expires_at,g.claimed_at
        FROM thesi.creator_click_grant g JOIN thesi.creator_tracking_link l ON l.id=g.tracking_link_id
        JOIN thesi.campaign_acceptance_snapshot s ON s.id=l.acceptance_snapshot_id
        WHERE g.id=${event.receiptId}::uuid AND g.claimed_at IS NOT NULL`)
      ).rows[0] as any;
      if (!r)
        throw new NotFoundException('Accepted attribution receipt not found');
      const p = promotedProducts(r.payment).find(p=>p.productId===r.product_id);
      const time = Date.parse(event.purchasedAt);
      if (
        !p ||
        p.productId !== event.productId ||
        (!!r.payment.promotedProducts&&!p.variants?.some(v=>v.id===event.variantId)) ||
        p.brandId !== event.brandId ||
        p.vendorId !== event.vendorId ||
        !Number.isFinite(time) ||
        time < new Date(r.claimed_at).getTime() ||
        time >= new Date(r.expires_at).getTime()
      )
        throw new ForbiddenException(
          'Sale does not match its attribution receipt',
        );
      if (!isProductCommissionPayment(r.payment))
        throw new ForbiddenException('No accepted commission terms');
      assertCommissionPayment(r.payment);
      const affiliate = r.payment.hybrid.affiliate;
      const result = commissionResult(
        event,
        affiliate.commissionType,
        affiliate.commissionPercent,
        affiliate.fixedAmountCents,
      );
      await tx.execute(sql`INSERT INTO thesi.commission_earning_event(event_id,order_line_id,revision,receipt_id,creator_user_id,workspace_id,campaign_id,vendor_id,brand_id,source,currency,accrued_cents,adjustment_cents,state,reasons)
        VALUES(${event.eventId}::uuid,${event.orderLineId}::uuid,${event.revision},${event.receiptId}::uuid,${r.creator_user_id},${p.workspaceId}::uuid,${r.campaign_id}::uuid,${p.vendorId}::uuid,${p.brandId}::uuid,${JSON.stringify(event)}::jsonb,${event.currency},${result.accruedCents},${result.accruedCents - Number(prior?.accrued_cents ?? 0)},${result.state},${JSON.stringify(result.reasons)}::jsonb)`);
      if(prior && (await tx.execute(sql`SELECT to_regclass('thesi.reward_payout') IS NOT NULL AS ready`)).rows[0]?.ready){
        await tx.execute(sql`UPDATE thesi.reward_payout SET state='review',updated_at=now() WHERE kind='sale' AND source_id=${event.orderLineId}::uuid`);
      }
      return { accepted: true, duplicate: false };
    });
  }
  async mine(user: { sub: string; role: string }) {
    this.enabled();
    if (user.role === 'creator')
      return this.report(
        sql`e.creator_user_id=${user.sub}`,
        this.db,
        sql`false`,
        sql`o.creator_user_id=${user.sub}`,
        sql`i.creator_user_id=${user.sub}`,
        user.sub,
      );
    const w = workspaceContext.getStore();
    if (
      user.role !== 'brand' ||
      !w ||
      w.actorUserId !== user.sub ||
      !['owner','member','viewer'].includes(w.role)
    )
      throw new ForbiddenException('Select a brand workspace you own');
    return this.report(
      sql`e.workspace_id=${w.workspaceId}::uuid`,
      this.db,
      sql`f.workspace_id=${w.workspaceId}::uuid`,
      sql`f.workspace_id=${w.workspaceId}::uuid`,
      sql`i.workspace_id=${w.workspaceId}::uuid`,
    );
  }
  async merchant(vendorId: string, brandId: string) {
    this.enabled();
    return this.db.transaction(async (tx) => {
      const link = (
        await tx.execute(
          sql`SELECT workspace_id FROM thesi.merchant_brand_link WHERE vendor_id=${vendorId}::uuid AND merchant_brand_id=${brandId}::uuid AND revoked_at IS NULL FOR SHARE`,
        )
      ).rows[0];
      if (!link) throw new ForbiddenException('Merchant brand is not linked');
      return this.report(
        sql`e.workspace_id=${link.workspace_id}::uuid AND e.vendor_id=${vendorId}::uuid AND e.brand_id=${brandId}::uuid`,
        tx,
        sql`f.workspace_id=${link.workspace_id}::uuid`,
        sql`f.workspace_id=${link.workspace_id}::uuid`,
        sql`false`,
      );
    });
  }
  async operations() {
    this.enabled();
    return this.report(sql`true`, this.db, sql`true`, sql`true`, sql`true`);
  }
  private async report(
    scope: SQL,
    db: Pick<NodePgDatabase<typeof schema>, 'execute'> = this.db,
    baseFundScope: SQL = sql`false`,
    baseObligationScope: SQL = sql`false`,
    installScope: SQL = sql`false`,
    creatorId?: string,
  ) {
    // Aggregate the entire scope; the line list is a bounded recent preview, never the basis of totals.
    const rewards=this.config.get('THESI_REWARD_PAYOUTS_ENABLED')===true;
    const ledger=rewards || (await db.execute(sql`SELECT to_regclass('thesi.reward_payout') IS NOT NULL AS ready`)).rows[0]?.ready;
    const payout=(kind:'sale'|'install',id:SQL)=>ledger?sql`(SELECT p.state FROM thesi.reward_payout p WHERE p.kind=${kind} AND p.source_id=${id})`:sql`NULL::text`;
    const bankReady=(await db.execute(sql`SELECT to_regclass('thesi.creator_bank_payout') IS NOT NULL AS ready`)).rows[0]?.ready;
    const bankPayouts=creatorId && bankReady ? (await db.execute(sql`
      SELECT amount_cents::text AS "amountCents", currency, status, automatic,
        arrival_date::text AS "arrivalDate", created_at AS "createdAt"
      FROM thesi.creator_bank_payout WHERE creator_id=${creatorId}
      ORDER BY created_at DESC,payout_id DESC LIMIT 50`)).rows : undefined;
    // Show only the matching reward's status to a brand, never the creator's batch amount.
    const bankStatus=(kind:'sale'|'install',id:SQL,creator:SQL)=>ledger && bankReady ? sql`(
      SELECT b.status FROM thesi.reward_payout p
      JOIN thesi.creator_bank_transfer m ON m.transfer_id=p.transfer_id AND m.account_id=p.destination AND m.amount_cents=p.amount_cents
      JOIN thesi.creator_bank_payout b USING(account_id,payout_id)
      WHERE p.kind=${kind} AND p.source_id=${id} AND p.state='transferred' AND b.automatic
        AND b.currency='usd' AND p.creator_id=b.creator_id AND b.creator_id=${creator}
      ORDER BY b.created_at DESC,b.event_time DESC LIMIT 1)` : sql`NULL::text`;
    const cte=sql`WITH latest AS (SELECT DISTINCT ON(e.order_line_id) e.*, ${payout('sale',sql`e.order_line_id`)} AS payout_state FROM thesi.commission_earning_event e WHERE ${scope} ORDER BY e.order_line_id,e.revision DESC)`;
    const installs=sql`WITH scoped_installs AS (SELECT i.*, (SELECT s.payment_snapshot#>>'{hybrid,affiliate,payoutHandler}' FROM thesi.campaign_acceptance_snapshot s WHERE s.id=i.acceptance_snapshot_id) AS handler,${payout('install',sql`i.event_id`)} AS payout_state FROM thesi.commission_install_event i WHERE ${installScope})`;
    const hasSettlement = (
      await db.execute(
        sql`SELECT to_regclass('thesi.commission_settlement_request') IS NOT NULL AS ready`,
      )
    ).rows[0]?.ready;
    const hasFunding = (
      await db.execute(
        sql`SELECT to_regclass('thesi.campaign_base_fund') IS NOT NULL AS ready`,
      )
    ).rows[0]?.ready;
    const hasInstallEvents = (
      await db.execute(
        sql`SELECT to_regclass('thesi.commission_install_event') IS NOT NULL AS ready`,
      )
    ).rows[0]?.ready;
    const totals = (
      await db.execute(sql`${cte} SELECT currency,count(*)::int AS "attributedLines",count(*) FILTER(WHERE state='reversed')::int AS "reversedLines",
      coalesce(sum(accrued_cents) FILTER(WHERE payout_state='transferred'),0)::text AS "transferredCents", coalesce(sum(accrued_cents) FILTER(WHERE state='under_review' AND payout_state IS NULL),0)::text AS "underReviewCents",
      coalesce(sum(accrued_cents) FILTER(WHERE state='held' OR payout_state IN ('review','pending')),0)::text AS "heldCents", count(*) FILTER(WHERE state='held' OR payout_state IN ('review','pending'))::int AS "heldLines"
      FROM latest GROUP BY currency ORDER BY currency`)
    ).rows;
    const settlementTotals = hasSettlement
      ? (
          await db.execute(sql`${cte}, latest_request AS (
            SELECT DISTINCT ON(order_line_id) order_line_id,result
            FROM thesi.commission_settlement_request
            WHERE state='confirmed' AND result IS NOT NULL
            ORDER BY order_line_id,confirmed_at DESC NULLS LAST,created_at DESC
          )
          SELECT l.currency,
            coalesce(sum(coalesce((r.result#>>'{totals,creatorPaid}')::bigint,0)),0)::text AS "confirmedCommissionPaidCents",
            coalesce(sum(coalesce((r.result#>>'{totals,creatorRecovered}')::bigint,0)),0)::text AS "confirmedCommissionRecoveredCents",
            coalesce(sum(coalesce((r.result#>>'{totals,creatorPaid}')::bigint,0)-coalesce((r.result#>>'{totals,creatorRecovered}')::bigint,0)),0)::text AS "confirmedCommissionNetPaidCents",
            coalesce(sum(coalesce((r.result#>>'{totals,refundOffset}')::bigint,0)),0)::text AS "confirmedRefundOffsetCents",
            coalesce(sum(coalesce((r.result#>>'{totals,vendorReturned}')::bigint,0)-coalesce((r.result#>>'{totals,vendorRecovered}')::bigint,0)),0)::text AS "confirmedVendorReturnedCents"
          FROM latest l LEFT JOIN latest_request r ON r.order_line_id=l.order_line_id
          GROUP BY l.currency ORDER BY l.currency`)
        ).rows
      : [];
    const baseTotals = hasFunding
      ? (
          await db.execute(sql`WITH fund_scope AS (
            SELECT f.* FROM thesi.campaign_base_fund f WHERE ${baseFundScope}
          ), obligation_scope AS (
            SELECT o.* FROM thesi.campaign_base_obligation o
            JOIN thesi.campaign_base_fund f ON f.campaign_id=o.campaign_id
            WHERE ${baseObligationScope}
          )
          SELECT 'USD' AS currency,
            coalesce((SELECT sum(deposit_cents) FROM fund_scope),0)::text AS "plannedDepositCents",
            coalesce((SELECT sum(fe.amount_cents) FROM thesi.campaign_fund_entry fe JOIN fund_scope f ON f.campaign_id=fe.campaign_id WHERE fe.kind='deposit'),0)::text AS "depositedCents",
            coalesce((SELECT sum(fe.amount_cents) FROM thesi.campaign_fund_entry fe JOIN fund_scope f ON f.campaign_id=fe.campaign_id WHERE fe.kind='refund_unused'),0)::text AS "unusedRefundedCents",
            coalesce((SELECT count(*) FROM obligation_scope),0)::int AS "baseObligations",
            coalesce((SELECT sum(amount_cents) FROM obligation_scope),0)::text AS "baseObligationCents",
            coalesce((SELECT sum(fe.amount_cents) FROM thesi.campaign_fund_entry fe JOIN thesi.campaign_fund_operation op ON op.id=fe.operation_id JOIN obligation_scope o ON o.id=op.obligation_id WHERE fe.kind='release'),0)::text AS "releasedBaseCents",
            coalesce((SELECT sum(fe.amount_cents) FROM thesi.campaign_fund_entry fe JOIN thesi.campaign_fund_operation op ON op.id=fe.operation_id JOIN obligation_scope o ON o.id=op.obligation_id WHERE fe.kind='refund_cancelled'),0)::text AS "cancelledBaseRefundCents"`)
        ).rows
      : [];
    const lines = (
      await db.execute(
        sql`${cte} SELECT event_id AS "eventId",source, (SELECT s.payment_snapshot#>'{hybrid,affiliate}' FROM thesi.creator_click_grant g JOIN thesi.creator_tracking_link l ON l.id=g.tracking_link_id JOIN thesi.campaign_acceptance_snapshot s ON s.id=l.acceptance_snapshot_id WHERE g.id=latest.receipt_id) AS affiliate,payout_state AS "payoutState",${bankStatus('sale',sql`latest.order_line_id`,sql`latest.creator_user_id`)} AS "bankStatus",(SELECT full_name FROM public.thesi_users u WHERE u.id=latest.creator_user_id) AS "creatorName",(SELECT name FROM thesi.campaign c WHERE c.id=latest.campaign_id) AS "campaignName",order_line_id AS "orderLineId",campaign_id AS "campaignId",currency,accrued_cents::text AS "accruedCents",state,reasons,received_at AS "updatedAt" FROM latest ORDER BY received_at DESC,order_line_id LIMIT 100`,
      )
    ).rows;
    const installTotals = hasInstallEvents
      ? (
          await db.execute(sql`
            ${installs} SELECT currency,
              count(*)::int AS "installEvents",
              coalesce(sum(accrued_cents) FILTER (WHERE payout_state='transferred'),0)::text AS "transferredCents", coalesce(sum(accrued_cents) FILTER (WHERE state='under_review' AND payout_state IS NULL),0)::text AS "underReviewCents",
              coalesce(sum(accrued_cents) FILTER (WHERE state='held' OR payout_state IN ('review','pending')),0)::text AS "heldCents",
              count(*) FILTER (WHERE state='held' OR payout_state IN ('review','pending'))::int AS "heldEvents",
              count(*) FILTER (WHERE state='reversed')::int AS "reversedEvents"
            FROM scoped_installs i
            GROUP BY currency
            ORDER BY currency`)
        ).rows
      : [];
    const installLines = hasInstallEvents
      ? (
          await db.execute(sql`
            ${installs} SELECT CASE WHEN handler IS DISTINCT FROM 'thesi' AND ${rewards} THEN 'Existing payment arrangement' END AS blocked,event_id AS "eventId",payout_state AS "payoutState",${bankStatus('install',sql`i.event_id`,sql`i.creator_user_id`)} AS "bankStatus",(SELECT full_name FROM public.thesi_users u WHERE u.id=i.creator_user_id) AS "creatorName",(SELECT name FROM thesi.campaign c WHERE c.id=i.campaign_id) AS "campaignName",campaign_id AS "campaignId",creator_user_id AS "creatorUserId",
              to_jsonb(i)->>'conversion_event' AS "conversionEvent",
              currency,accrued_cents::text AS "accruedCents",state,reasons,received_at AS "updatedAt"
            FROM scoped_installs i
            ORDER BY received_at DESC,event_id
            LIMIT 100`)
        ).rows
      : [];
    return {
      bankPayouts,
      rewardTestMode:rewards || !!bankPayouts?.length,
      canApproveRewards: rewards && workspaceContext.getStore()?.role==='owner',
      totals,
      installTotals,
      settlementTotals,
      baseTotals,
      lines:lines.map(({source,affiliate,...line})=>{
        if(!rewards || line.payoutState || line.state!=='under_review')return line;
        const facts=source as CommissionEventDto;
        const termsInfo=affiliate as {payoutHandler?:string;rules?:typeof DEFAULT_COMMISSION_RULES}|null;
        if(termsInfo?.payoutHandler!=='thesi')return {...line,blocked:'Existing payment arrangement'};
        const terms=(termsInfo.rules??DEFAULT_COMMISSION_RULES) as typeof DEFAULT_COMMISSION_RULES;
        const eligible=commissionEligibleAt(facts.purchasedAt,terms);
        const blocked=!verifiedSale(facts)?'Awaiting verified payment evidence':Number(line.accruedCents)<terms.minimumPayoutCents?'Below payout minimum':Date.parse(eligible)>Date.now()?'Review ends '+eligible.slice(0,10):null;
        return {...line,blocked};
      }),
      installLines,
      limit: 100,
      settlement: hasSettlement ? 'confirmed_totals_available' : 'not_enabled',
      notice:
        'Commission estimates, install rewards, confirmed settlement movement and base content payments are separate. Held amounts need reconciliation before payout decisions.',
    };
  }
}
