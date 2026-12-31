import assert from 'node:assert/strict';
import path from 'node:path';

// Run via test-merchant-login-http.mjs --lifecycle with the three local APIs built.
export function setup({
  root,
  t,
  require,
  pg,
  db,
  cfg,
  jwt,
  products,
  commerce,
  th,
  id,
}) {
  const api = (dir, name = dir, kind = 'service') =>
    t('api/' + dir + '/' + name + '.' + kind);
  const { CampaignFundingService } = api('campaign-funding'),
    funding = new CampaignFundingService(
      db,
      cfg,
      {
        resolveCampaignFundingChargeContext: async () => ({
          stripeConfigured: true,
          customerId: 'cus_test',
          paymentMethodId: 'pm_test',
        }),
      },
      {
        getCreatorPayoutReadiness: async () => ({
          ready: true,
          accountId: 'acct_test',
        }),
      },
      {
        execute: async (op) => ({
          id: 'fixture_' + op.id,
          chargeId: 'ch_' + op.id,
        }),
      },
    );
  const invites = new (t(
    'api/invites/postgres-invites.repository',
  ).PostgresInvitesRepository)(db);
  const tracking = new (api('creator-tracking').CreatorTrackingService)(
    db,
    cfg,
    products,
  );
  const social = new (api('social').SocialService)(
    new (t('api/social/social.repository').PostgresSocialRepository)(db),
    cfg,
    jwt,
  );
  const earnings = new (api('commission-earnings').CommissionEarningsService)(
    db,
    cfg,
  );
  // Keep provider traffic in memory. The real service still handles authorization and persistence.
  const { RewardPayoutService } = api('commission-earnings', 'reward-payout');
  cfg.set('THESI_REWARD_PAYOUTS_ENABLED', true);
  cfg.set('THESI_STRIPE_ACCOUNT_ID', 'acct_thesiQA');
  cfg.set('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_thesiQA');
  cfg.set('CLOTHME_STRIPE_ACCOUNT_ID', 'acct_otherQA');
  const rewards = new RewardPayoutService(
    db,
    cfg,
    funding.billing,
    funding.connect,
  );
  const charges = new Map();
  rewards.client = () => ({
    accounts: { retrieve: async () => ({ id: 'acct_thesiQA' }) },
    paymentIntents: {
      create: async (args, { idempotencyKey }) => {
        assert.equal(args.transfer_data.destination, 'acct_test');
        assert.equal(args.customer, 'cus_test');
        if (!charges.has(idempotencyKey)) {
          const suffix = charges.size + 1;
          charges.set(idempotencyKey, {
            ...args,
            id: 'pi_' + suffix,
            status: 'succeeded',
            amount_received: args.amount,
            latest_charge: {
              id: 'ch_' + suffix,
              payment_intent: 'pi_' + suffix,
              amount: args.amount,
              currency: args.currency,
              paid: true,
              captured: true,
              amount_refunded: 0,
              disputed: false,
              transfer: 'tr_' + suffix,
            },
          });
        }
        return charges.get(idempotencyKey);
      },
    },
  });
  const files = new Map();
  const storage = {
    upload: async (file, key) => {
      files.set(key, file.buffer);
      return { provider: 'local', key };
    },
    read: async (ref) => files.get(ref.key),
  };
  const directory = new (api('creators').CreatorsService)(
    new (t(
      'api/creators/postgres-creators-directory.repository',
    ).PostgresCreatorsDirectoryRepository)(db),
  );
  const settings = new (api('settings').SettingsService)(
    new (t(
      'api/settings/postgres-settings.repository',
    ).PostgresSettingsRepository)(db),
  );
  const reviews = new (api(
    'campaigns',
    'campaign-content-review',
  ).CampaignContentReviewService)(
    new (t(
      'api/campaigns/campaign-content-review.repository',
    ).PostgresCampaignContentReviewRepository)(db),
    storage,
    { createNotificationForUser: async () => {} },
  );
  const C = (n) => api(n, n, 'controller'),
    ct = C('creator-tracking'),
    ce = C('commission-earnings');
  const controllers = [
    C('creators').CreatorsController,
    C('settings').SettingsController,
    ct.CreatorTrackingController,
    ct.CreatorAttributionController,
    ce.CommissionEarningsController,
    ce.CommissionEarningsInternalController,
    C('campaign-funding').CampaignFundingController,
    C('social').SocialController,
    C('invites').InvitesController,
    api('campaigns', 'campaign-content-review', 'controller')
      .CampaignContentReviewController,
  ];
  const providers = [
    ct.AttributionServiceGuard,
    ce.EarningsIngestionGuard,
    ce.EarningsOperationsGuard,
    ...[
      rewards,
      settings,
      directory,
      funding,
      tracking,
      earnings,
      social,
      reviews,
      new (api('invites').InvitesService)(invites),
    ].map((useValue) => ({ provide: useValue.constructor, useValue })),
  ];
  return {
    controllers,
    providers,
    funding,
    invites,
    async verify({ first, second, owner, brandB }) {
      const { workspaceContext } = t('api/brand-workspaces/workspace-context');
      const ownerId = second.user.id,
        w = second.workspaceId,
        asOwner = (fn) =>
          workspaceContext.run(
            {
              workspaceId: w,
              actorUserId: ownerId,
              ownerUserId: ownerId,
              role: 'owner',
            },
            fn,
          );
      const q = async (s, p = []) => (await pg.query(s, p)).rows;
      const user = {
        id: 'qa-creator',
        role: 'creator',
        fullName: 'Alex QA',
        email: 'creator@example.test',
        onboardingCompleted: true,
        onboardingStep: 'completed',
      };
      await q(
        "INSERT INTO public.thesi_users(id,email,password_hash,full_name,role,onboarding_completed,onboarding_step) VALUES ($1,$2,'fixture',$3,'creator',true,'completed')",
        [user.id, user.email, user.fullName],
      );
      const creator = {
        user,
        accessToken: jwt.sign(
          { sub: user.id, email: user.email, role: user.role },
          { expiresIn: '1h' },
        ),
        refreshToken: 'local',
      };
      const [d] = await q(
        "select * from thesi.campaign where name='New agreement with current terms'",
      );
      const pay = d.payment;
      Object.assign(pay.hybrid.affiliate, {
        fundingFlowVersion: 1,
        payoutHandler: 'thesi',
        rules: {
          ...t('api/campaigns/commission-rules').DEFAULT_COMMISSION_RULES,
          reviewDays: 0,
        },
        fundingSource: 'brand',
      });
      pay.hybrid.base = {
        enabled: true,
        amountCents: 4000,
        currency: 'USD',
        trigger: 'content_accepted',
      };
      const campaign = async (name, type, payment) =>
        (
          await q(
            "INSERT INTO thesi.campaign(owner_user_id,workspace_id,name,campaign_type,status,start_date,end_date,payment,creator_capacity) VALUES($1,$2,$3,$4,'draft',CURRENT_DATE-1,CURRENT_DATE+30,$5,2) RETURNING *",
            [ownerId, w, name, type, payment],
          )
        )[0];
      const c = await campaign('Spring collection', 'product', pay);
      await asOwner(() => funding.deposit(ownerId, c.id, 8000));
      const install = await campaign('App installs', 'growth', {
        model: 'app_install',
        hybrid: {
          affiliate: {
            enabled: true,
            commissionType: 'fixed_amount_per_install',
            installApp: 'customer',
            payoutHandler: 'thesi',
            fundingSource: 'brand',
            fundingFlowVersion: 1,
            conversions: [{ event: 'verified_account', amountCents: 150 }],
            currency: 'USD',
            terms: 'Verified accounts',
            attributionWindowDays: 30,
          },
        },
      });
      await asOwner(async () => {
        for (const row of [c, install]) {
          await q("update thesi.campaign set status='active' where id=$1", [
            row.id,
          ]);
          const input = {
            campaignId: row.id,
            brandUserId: ownerId,
            campaignName: row.name,
            brandName: 'Demo Denim',
            creatorUserId: user.id,
            creatorEmail: user.email,
            creatorName: user.fullName,
            external: false,
          };
          const invite = await invites.upsertAcceptedCampaignInvite(input);
          await invites.createAcceptanceSnapshot({
            ...input,
            source: 'campaign_invite',
            sourceId: invite.id,
          });
        }
      });
      const buffer = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      const { item } = await reviews.upload(
        user.id,
        'creator',
        c.id,
        {
          buffer,
          mimetype: 'image/png',
          originalname: 'sample.png',
          size: buffer.length,
        },
        { title: 'Review QA content' },
      );
      await reviews.submit(user.id, 'creator', c.id, item.id);
      const [{ id: obligationId }] = await q(
        'select id from thesi.campaign_base_obligation where campaign_id=$1',
        [c.id],
      );
      const release = () =>
        asOwner(() =>
          funding.acceptWork(
            ownerId,
            c.id,
            obligationId,
            'Local QA review complete',
          ),
        );
      await assert.rejects(release, /Approve a submitted draft/);
      let views = 122;
      social.fetchOwnedContent = async () => ({
        provider: 'youtube',
        mediaId: 'demo1234567',
        url: 'https://www.youtube.com/watch?v=demo1234567',
        title: 'QA Spring video',
        views: ++views,
        likes: 18,
        comments: 3,
      });
      const { item: post } = await social.attachCampaignContent(
        user.id,
        'creator',
        c.id,
        'https://www.youtube.com/watch?v=demo1234567',
      );
      const posts = (s) =>
        th(
          'social/campaigns/' + c.id + '/content',
          undefined,
          s.accessToken,
          s === first ? 403 : 200,
          { 'X-Thesi-Workspace-Id': s.workspaceId },
        );
      await posts(first);
      assert.match(JSON.stringify(await posts(second)), /QA Spring video/);
      for (const session of [first, second]) {
        const data = await th(
          'social/campaigns/' + c.id + '/content/' + post.id + '/refresh',
          {},
          session.accessToken,
          session === first ? 403 : 201,
          { 'X-Thesi-Workspace-Id': session.workspaceId },
        );
        if (session === second) assert.equal(data.item.views, 124);
      }
      const app = (n) =>
        require(
          path.resolve(
            root,
            process.env.THESI_QA_CUSTOMER_DIST ?? '../customer-api/dist',
            'modules/commerce/application/' + n,
          ),
        );
      const gateway = new (app(
        'creator-attribution.gateway',
      ).ThesiAttributionGateway)(cfg);
      const locks = new (app(
        '../infrastructure/checkout-retry-coordinator',
      ).CheckoutRetryCoordinator)(commerce);
      const customer = new (app(
        'creator-attribution.service',
      ).CreatorAttributionService)(commerce, gateway, locks);
      const accountId = id(101),
        personId = id(102),
        orderId = id(100);
      for (const n of [40, 50, null]) {
        const campaignId = n ? c.id : install.id,
          productId = n ? id(n) : undefined;
        const { url } = await th(
          'creator-tracking/links',
          { campaignId, productId },
          creator.accessToken,
        );
        const link = new URL(url);
        assert.equal(link.origin, 'https://abr.ge');
        const deep = new URL(link.searchParams.get('deeplink_url'));
        const code = n ? deep.searchParams.get('c') : deep.pathname.slice(1);
        assert.match(code, /^[a-zA-Z0-9_-]{43}$/);
        const target = n
          ? 'product/' + productId + '?c=' + code
          : 'creator-campaign/' + code;
        assert.equal(deep.href, 'clothme://' + target);
        assert.equal(
          link.searchParams.get('fallback_desktop'),
          'https://clothme.io/' + target,
        );
        const receipt = await customer.claim({
          accountId,
          personId,
          type: n ? 'product' : 'creator-campaign',
          code,
        });
        assert.equal(receipt.campaignId, campaignId);
        assert.equal(receipt.productId, productId);
      }
      for (let i = 0; i < 2; i++)
        await customer.recordInstallConversion(
          accountId,
          personId,
          'verified_account',
        );
      assert.deepEqual(
        await q(
          'SELECT accrued_cents::int FROM thesi.commission_install_event',
        ),
        [{ accrued_cents: 150 }],
      );
      await commerce.query(
        `INSERT INTO commerce."order"(id,account_id,person_id,status,currency,subtotal_cents,total_cents,placed_at) VALUES($1,$2,$3,'paid','USD',16400,16400,now())`,
        [orderId, accountId, personId],
      );
      for (const [n, v, price] of [
        [40, 42, 9900],
        [50, 52, 3000],
        [40, 43, 3500],
      ])
        await commerce.query(
          `INSERT INTO commerce.order_line(id,order_id,account_id,person_id,product_id,vendor_id,brand_id,variant_id,quantity,unit_amount_cents,line_total_cents,currency) VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$9,'USD')`,
          [
            id(200 + v),
            orderId,
            accountId,
            personId,
            id(n),
            owner.id,
            brandB.id,
            id(v),
            price,
          ],
        );
      await customer.applyToOrder(orderId, accountId, personId);
      for (let i = 0; i < 2; i++)
        await customer.enqueueAndDeliverPaidOrder(orderId, accountId);
      assert.deepEqual(
        await q(
          'SELECT order_line_id,accrued_cents::int FROM thesi.commission_earning_event ORDER BY order_line_id',
        ),
        [
          { order_line_id: id(242), accrued_cents: 990 },
          { order_line_id: id(252), accrued_cents: 300 },
        ],
      );
      console.log(
        'PASS creator links, workspace isolation, two eligible sizes, excluded size, sale and conversion replay',
      );
      await asOwner(() => reviews.approve(ownerId, 'brand', c.id, item.id));
      await release();
      await release();
      await funding.tick();
      const balance = await asOwner(() => funding.status(ownerId, c.id));
      assert.equal(balance.releasedCents, 4000);
      assert.equal(balance.heldCents, 4000);
      assert.equal(
        balance.operations.filter((op) => op.kind === 'release').length,
        1,
      );
      console.log(
        'PASS content approval, duplicate release prevention and funded balance',
      );
      const [conversion] = await q(
        'SELECT event_id FROM thesi.commission_install_event',
      );
      const payReward = {
        kind: 'install',
        sourceId: conversion.event_id,
        eventId: conversion.event_id,
        amountCents: 150,
      };
      const approve = (session, body, status) =>
        th(
          'commission-earnings/approve',
          body,
          session.accessToken,
          status,
          session.workspaceId
            ? { 'X-Thesi-Workspace-Id': session.workspaceId }
            : {},
        );
      await approve(creator, payReward, 403);
      await approve(first, payReward, 403);
      await approve(second, { ...payReward, amountCents: 900 }, 409);
      const [sale] = await q(
        'SELECT * FROM thesi.commission_earning_event WHERE accrued_cents=990',
      );
      const saleApproval = {
        kind: 'sale',
        sourceId: sale.order_line_id,
        eventId: sale.event_id,
        amountCents: 990,
      };
      await approve(second, saleApproval, 400);
      assert.equal(charges.size, 0);
      // A later verified revision comes from the trusted ingestion API, never the browser.
      await commerce.query(
        `INSERT INTO commerce.payment(order_id,account_id,provider_payment_id,status,amount_cents,currency)
      VALUES($1,$2,'pi_fixture','captured',16400,'USD')`,
        [orderId, accountId],
      );
      const webhook = new (app(
        'handle-stripe-webhook.use-case',
      ).HandleStripeWebhookUseCase)(
        {
          findByProviderPaymentId: async () => ({
            orderId,
            accountId,
            amountCents: 16400,
            status: 'captured',
            provider: 'stripe',
          }),
        },
        {
          findById: async () => ({
            id: orderId,
            status: 'paid',
            totalCents: 16400,
            currency: 'USD',
          }),
        },
        { findByOrder: async () => null },
        cfg,
        { execute: async () => {} },
        undefined,
        customer,
        undefined,
        commerce,
        undefined,
        locks,
      );
      const capture = {
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_fixture',
            amount_received: 16400,
            currency: 'usd',
            latest_charge: 'ch_fixture',
          },
        },
      };
      await webhook.processEvent(capture);
      await webhook.processEvent(capture);
      const [verified] = await q(
        'SELECT event_id AS "eventId" FROM thesi.commission_earning_event WHERE revision=2 AND accrued_cents=990',
      );
      assert.ok(verified);
      assert.equal(
        (await q('SELECT * FROM thesi.commission_earning_event')).length,
        4,
      );
      await approve(second, saleApproval, 409);
      if (!process.argv.includes('--interactive-rewards')) {
        const results = await Promise.all([
          approve(second, payReward, 201),
          approve(second, payReward, 201),
        ]);
        assert.ok(results.every((r) => r.state === 'transferred'));
        assert.equal(charges.size, 1);
        const report = await th(
          'commission-earnings',
          undefined,
          creator.accessToken,
          200,
        );
        assert.equal(report.installTotals[0].transferredCents, '150');
        assert.equal(report.installTotals[0].underReviewCents, '0');
        await rewards.reconcile({
          type: 'charge.refunded',
          data: { object: { id: 'ch_1' } },
        });
        assert.equal((await approve(second, payReward, 201)).state, 'review');
        assert.equal(charges.size, 1);
        assert.equal(
          (
            await approve(
              second,
              { ...saleApproval, eventId: verified.eventId },
              201,
            )
          ).state,
          'transferred',
        );
        assert.equal(charges.size, 2);
        const paidReport = await th(
          'commission-earnings',
          undefined,
          creator.accessToken,
          200,
        );
        assert.equal(paidReport.totals[0].transferredCents, '990');
        await webhook.processEvent({
          type: 'charge.refunded',
          data: {
            object: {
              id: 'ch_fixture',
              payment_intent: 'pi_fixture',
              amount_refunded: 1000,
              currency: 'usd',
            },
          },
        });
        assert.equal(
          (
            await q("select state from thesi.reward_payout where kind='sale'")
          )[0].state,
          'review',
        );
        console.log(
          'PASS Thesi reward isolation, concurrent approval, creator report and refund hold',
        );
      }
      return creator;
    },
  };
}
