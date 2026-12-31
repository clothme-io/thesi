# Stripe payments rollout

Status: test-key wiring is in place. Campaign funding and commission settlement stay **off**. Paste Stripe **test** keys, then verify brand cards and creator Connect. Do not add live `sk_live_` keys in the same step as turning money flags on.

## Recommended platform

Use only the dedicated Thesi Stripe sandbox. Do not copy ClothME keys, customers, cards or connected accounts. Set THESI_STRIPE_ACCOUNT_ID and STRIPE_PLATFORM_ACCOUNT_ID to the same Thesi sandbox ID. Set CLOTHME_STRIPE_ACCOUNT_ID only as an exclusion check. Startup verifies the authenticated platform before enabling rewards.

- Brands pay the Thesi platform account.
- Creators onboard with Stripe Express connected accounts.
- Thesi owns the campaign funding, commission, refund and settlement ledgers.
- Stripe handles payment collection, Connect verification, transfers, payouts and tax-reporting support.

Thesi does not charge a recurring Brand Pro subscription. Brand cards are used for approved campaign base deposits. The former local plan-invoice action was removed because it could mark an invoice paid without a Stripe charge. Existing invoice records remain available for historical review; campaign funding status is shown on each campaign.

Campaign base deposits use separate charges and transfers. For eligible sales and installs the workspace owner confirms each reward, charging the brand’s saved Thesi card with a destination charge. Commerce supplies sale evidence only. The creator receives the full reward on Connect and Thesi bears processing fees. A transfer does not confirm bank receipt. Review failed, disputed, refunded, reversed or changed payments before taking any further action. No automatic clawback is performed.

## Keys to add

Use **test mode** (`sk_test_`, `pk_test_`). Do not put live keys here yet.
Verify that the test secret key resolves to the configured `STRIPE_PLATFORM_ACCOUNT_ID` in Stripe before enabling funding. A live dashboard account ID and a sandbox account ID may differ; do not replace one with the other based on the dashboard URL alone.

### Local

`thesi-api/.env`:

```sh
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PLATFORM_ACCOUNT_ID=acct_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
```

The web app receives the publishable key from the API's card setup and deposit authentication responses. Keep `NEXT_PUBLIC_CREATOR_PAYOUTS_ENABLED=true` only in environments where Connect is ready.

Local webhook forwarding:

```sh
stripe listen --forward-to localhost:5010/v1/stripe/webhooks
```

Paste the printed `whsec_...` into `STRIPE_WEBHOOK_SECRET`. Restart the API after changing env.

### Cluster / CI

| Place | Keys |
|---|---|
| `thesi-api-secrets` (SOPS) | `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PLATFORM_ACCOUNT_ID` |
| Stripe Dashboard endpoint | `https://dv.get-thesi.com/v1/stripe/webhooks` with a dedicated Thesi signing secret |

For Connect onboarding in dev, set API `THESI_WEB_URL=https://dv-app.get-thesi.com`. The return and refresh links must target the **web** origin; `dv.get-thesi.com` is the API origin and returns 404 for `/app/settings`.

`CAMPAIGN_FUNDING_ENABLED` and `COMMISSION_SETTLEMENT_ENABLED` stay `false`. Creator payouts UI is on (`NEXT_PUBLIC_CREATOR_PAYOUTS_ENABLED=true`); Connect still no-ops until `STRIPE_SECRET_KEY` is set on the API.

Keep the legacy Commerce settlement, combined balance and auto-settlement flags off. Install clothme-db V51 and the Customer API payment evidence changes via GitHub before testing sale rewards. Use a dedicated Stripe CLI profile for Thesi when forwarding sandbox events.

The API rejects card setup if its secret and publishable keys have different test/live modes. Existing `cus_local_` customer IDs are replaced on first use after Stripe is configured; IDs from a different Stripe mode are replaced when Stripe reports that customer missing.

Do not enable creator payout setup in the web app before the API has a real Stripe secret key, webhook secret and platform account id.

## Webhook endpoint

Create a Stripe **account** (not Connect) test-mode webhook endpoint at:

```text
POST /v1/stripe/webhooks
```

Subscribe at minimum to:

- `payment_intent.succeeded`
- `payment_intent.payment_failed`
- `charge.refunded`
- `charge.dispute.created`
- `transfer.created`
- `transfer.updated`
- `transfer.reversed`

## Sandbox bank payouts

Apply thesi V52 before enabling the Connect destination. Configure a separate connected-account destination at `https://dv.get-thesi.com/v1/stripe/webhooks/connect` for payout.created, payout.updated, payout.paid, payout.failed, payout.canceled and payout.reconciliation_completed. Store its signing secret in `STRIPE_CONNECT_WEBHOOK_SECRET`. Keep `STRIPE_WEBHOOK_SECRET` for platform events only.

Use a dedicated Thesi test key. Set THESI_STRIPE_ACCOUNT_ID and STRIPE_PLATFORM_ACCOUNT_ID to the same Thesi sandbox ID and CLOTHME_STRIPE_ACCOUNT_ID to the excluded account. Verify both destinations with signed deliveries after deploying dev. This handler rejects live payouts.

Creators see their latest 50 bank payouts. Only reconciled automatic payouts with an exact transfer match update individual reward display statuses. Manual payouts remain independent. Never retry a successful creator transfer in response to a bank failure.

`STRIPE_WEBHOOK_SECRET` is required whenever `STRIPE_SECRET_KEY` is configured. Unsigned webhook payloads are accepted only for local fixtures without a Stripe API key and are always rejected in production.

## Enablement order

1. Add Stripe test keys and webhook secret to dev.
2. Deploy API with `CAMPAIGN_FUNDING_ENABLED=false` and `COMMISSION_SETTLEMENT_ENABLED=false`.
3. Enable `NEXT_PUBLIC_CREATOR_PAYOUTS_ENABLED=true` in dev web.
4. Test creator Stripe Express onboarding from creator settings.
5. Add a brand Stripe payment method through brand billing settings.
6. Enable `CAMPAIGN_FUNDING_ENABLED=true` in dev.
7. Test a base-plus-commission campaign deposit, release and unused-slot refund.
8. Enable COMMISSION_EARNINGS_ENABLED and THESI_REWARD_PAYOUTS_ENABLED on the test API, then NEXT_PUBLIC_COMMISSION_EARNINGS_ENABLED and NEXT_PUBLIC_THESI_REWARD_PAYOUTS_ENABLED in the test web build.
9. Verify a sale and an install, duplicate approvals, creator balances, refunds and dispute holds. Live keys are blocked for this path.

## Required dev tests

Use Stripe test mode only.

- Creator starts onboarding, returns to Thesi and status changes from `not_started` to `pending` or `complete`.
- Creator cannot receive payouts until Stripe reports `details_submitted=true` and `payouts_enabled=true`.
- Brand adds a real test card payment method and sets it as default.
- Base deposit succeeds and records a provider payment intent and charge.
- Authentication-required or declined card leaves the deposit operation pending/retryable, not double-charged.
- Work acceptance creates one transfer from the captured deposit charge to the creator account.
- Completing a funded campaign refunds unused slots to the original payment intent.
- Webhook replay is idempotent.
- `transfer.reversed` or failed payment webhook marks the local operation failed/held.
- Commission settlement refuses to start if `SETTLEMENT_PLATFORM_ACCOUNT_ID` differs from `STRIPE_PLATFORM_ACCOUNT_ID`.

## Production gate

Production approval requires:

- Dev workflow URLs and deployed image tags.
- Stripe test-mode evidence for creator onboarding, brand funding, transfer, refund, failure and webhook replay.
- Current backup/restore evidence for affected databases.
- A rollback plan that disables flags in this order:
  1. `THESI_REWARD_PAYOUTS_ENABLED=false` and `NEXT_PUBLIC_THESI_REWARD_PAYOUTS_ENABLED=false`
  2. `COMMISSION_SETTLEMENT_COMBINED_BALANCE_ENABLED=false`
  3. `COMMISSION_SETTLEMENT_ENABLED=false`
  4. `CAMPAIGN_FUNDING_ENABLED=false`
  5. `NEXT_PUBLIC_CREATOR_PAYOUTS_ENABLED=false`

Do not turn on production money movement from the same change that first adds live Stripe keys.
