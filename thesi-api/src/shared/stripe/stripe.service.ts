import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

export type StripeCustomerInput = {
  email?: string;
  name?: string;
  metadata?: Record<string, string>;
  address?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    postal_code?: string;
    country?: string;
  };
};

export type StripeCardPaymentMethod = {
  id: string;
  label: string;
  last4: string;
  expMonth: number;
  expYear: number;
};

export function isStripeMissingResource(error: unknown): boolean {
  return error instanceof Stripe.errors.StripeInvalidRequestError &&
    error.statusCode === 404 && error.code === 'resource_missing';
}

@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private readonly stripe: Stripe | null;

  async onModuleInit() {
    const pinned = this.configService.get<string>('THESI_STRIPE_ACCOUNT_ID');
    if (!pinned) return;
    if (!this.stripe || pinned === this.configService.get('CLOTHME_STRIPE_ACCOUNT_ID') ||
        pinned !== this.configService.get('STRIPE_PLATFORM_ACCOUNT_ID') ||
        (await this.stripe.accounts.retrieve(null)).id !== pinned) {
      throw new Error('Verify the dedicated Thesi Stripe account before starting billing');
    }
  }

  constructor(private readonly configService: ConfigService) {
    const key = this.configService.get<string>('STRIPE_SECRET_KEY')?.trim();
    if (key) {
      this.stripe = new Stripe(key);
    } else {
      this.stripe = null;
      this.logger.warn(
        'STRIPE_SECRET_KEY is not set — billing will persist locally without Stripe sync',
      );
    }
  }

  isConfigured(): boolean {
    return this.stripe !== null;
  }

  getPublishableKey(): string | null {
    const secretKey = this.configService.get<string>('STRIPE_SECRET_KEY')?.trim();
    const publishableKey = this.configService.get<string>('STRIPE_PUBLISHABLE_KEY')?.trim();
    const mode = secretKey?.match(/^(?:sk|rk)_(test|live)_/)?.[1];
    return mode && publishableKey?.startsWith(`pk_${mode}_`)
      ? publishableKey
      : null;
  }

  async createCustomer(input: StripeCustomerInput): Promise<string> {
    if (!this.stripe) {
      const fakeId = `cus_local_${Date.now()}`;
      this.logger.log(`[STRIPE] createCustomer → ${fakeId}`);
      return fakeId;
    }
    const customer = await this.stripe.customers.create({
      email: input.email || undefined,
      name: input.name || undefined,
      metadata: input.metadata,
      address: input.address,
    });
    return customer.id;
  }

  async updateCustomer(
    customerId: string,
    input: StripeCustomerInput,
  ): Promise<boolean> {
    if (!this.stripe) {
      this.logger.log(
        `[STRIPE] updateCustomer ${customerId} ${JSON.stringify(input)}`,
      );
      return true;
    }
    if (customerId.startsWith('cus_local_')) {
      return false;
    }
    try {
      await this.stripe.customers.update(customerId, {
        email: input.email || undefined,
        name: input.name || undefined,
        metadata: input.metadata,
        address: input.address,
      });
    } catch (error) {
      // A customer saved under a test key cannot be used after switching to live mode.
      if (isStripeMissingResource(error)) {
        return false;
      }
      throw error;
    }
    return true;
  }

  async listCardPaymentMethods(
    customerId: string,
  ): Promise<StripeCardPaymentMethod[]> {
    if (!this.stripe || customerId.startsWith('cus_local_')) {
      return [];
    }
    const methods = await this.stripe.paymentMethods.list({
      customer: customerId,
      type: 'card',
    });
    return methods.data.map((method) => ({
      id: method.id,
      label: this.cardLabel(method.card?.brand),
      last4: method.card?.last4 ?? '0000',
      expMonth: method.card?.exp_month ?? 1,
      expYear: method.card?.exp_year ?? 2099,
    }));
  }

  async setDefaultPaymentMethod(
    customerId: string,
    paymentMethodId: string,
  ): Promise<void> {
    if (!this.stripe || customerId.startsWith('cus_local_')) {
      this.logger.log(
        `[STRIPE] setDefaultPaymentMethod ${customerId} → ${paymentMethodId}`,
      );
      return;
    }
    await this.stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });
  }

  async createSetupIntent(customerId: string): Promise<{
    clientSecret: string | null;
    setupIntentId: string;
  }> {
    if (!this.stripe || customerId.startsWith('cus_local_')) {
      const setupIntentId = `seti_local_${Date.now()}`;
      this.logger.log(`[STRIPE] createSetupIntent ${customerId} → ${setupIntentId}`);
      return { clientSecret: null, setupIntentId };
    }
    const intent = await this.stripe.setupIntents.create({
      customer: customerId,
      payment_method_types: ['card'],
      usage: 'off_session',
    });
    return {
      clientSecret: intent.client_secret,
      setupIntentId: intent.id,
    };
  }

  async listInvoices(customerId: string): Promise<
    Array<{
      id: string;
      number: string;
      description: string;
      amountCents: number;
      status: 'paid' | 'pending' | 'failed';
      invoiceDate: string;
      pdfUrl: string | null;
    }>
  > {
    if (!this.stripe || customerId.startsWith('cus_local_')) {
      return [];
    }

    const invoices = await this.stripe.invoices.list({
      customer: customerId,
      limit: 50,
    });

    return invoices.data.map((invoice) => {
      const status = this.mapInvoiceStatus(invoice.status);
      const cents =
        invoice.amount_paid ||
        invoice.amount_due ||
        invoice.total ||
        0;
      return {
        id: invoice.id,
        number:
          invoice.number ||
          `STRIPE-${invoice.id.replace(/^in_/, '').slice(0, 8).toUpperCase()}`,
        description:
          invoice.description ||
          invoice.lines.data[0]?.description ||
          'Stripe invoice',
        amountCents: Math.abs(cents),
        status,
        invoiceDate: new Date(
          (invoice.created || 0) * 1000,
        )
          .toISOString()
          .slice(0, 10),
        pdfUrl: invoice.invoice_pdf ?? null,
      };
    });
  }

  async createExpressAccount(input: {
    email?: string;
    creatorUserId: string;
  }): Promise<string> {
    if (!this.stripe) {
      const fakeId = `acct_local_${Date.now()}`;
      this.logger.log(`[STRIPE] createExpressAccount → ${fakeId}`);
      return fakeId;
    }
    const account = await this.stripe.accounts.create({
      type: 'express',
      email: input.email || undefined,
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      metadata: {
        creatorUserId: input.creatorUserId,
        channel: 'thesi-creator',
      },
    });
    return account.id;
  }

  async createAccountLink(input: {
    accountId: string;
    refreshUrl: string;
    returnUrl: string;
  }): Promise<{ url: string; expiresAt: number }> {
    if (!this.stripe || input.accountId.startsWith('acct_local_')) {
      this.logger.log(
        `[STRIPE] createAccountLink ${input.accountId} (local stub)`,
      );
      return {
        url: input.returnUrl,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    }
    const link = await this.stripe.accountLinks.create({
      account: input.accountId,
      refresh_url: input.refreshUrl,
      return_url: input.returnUrl,
      type: 'account_onboarding',
    });
    return { url: link.url, expiresAt: link.expires_at };
  }

  async retrieveConnectAccount(accountId: string): Promise<{
    accountId: string;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    detailsSubmitted: boolean;
  }> {
    if (!this.stripe || accountId.startsWith('acct_local_')) {
      return {
        accountId,
        chargesEnabled: false,
        payoutsEnabled: false,
        detailsSubmitted: false,
      };
    }
    const account = await this.stripe.accounts.retrieve(accountId);
    return {
      accountId: account.id,
      chargesEnabled: Boolean(account.charges_enabled),
      payoutsEnabled: Boolean(account.payouts_enabled),
      detailsSubmitted: Boolean(account.details_submitted),
    };
  }

  async createLoginLink(accountId: string): Promise<{ url: string }> {
    if (!this.stripe || accountId.startsWith('acct_local_')) {
      this.logger.log(`[STRIPE] createLoginLink ${accountId} (local stub)`);
      return { url: '' };
    }
    const link = await this.stripe.accounts.createLoginLink(accountId);
    return { url: link.url };
  }

  async createTransfer(input: {
    amountCents: number;
    currency?: string;
    destinationAccountId: string;
    idempotencyKey: string;
    sourceTransaction?: string | null;
    transferGroup?: string;
    metadata?: Record<string, string>;
  }): Promise<{ transferId: string }> {
    if (input.amountCents <= 0) {
      throw new Error('Transfer amount must be positive');
    }

    if (
      !this.stripe ||
      input.destinationAccountId.startsWith('acct_local_')
    ) {
      const transferId = `tr_local_${Date.now()}`;
      this.logger.log(
        `[STRIPE] createTransfer ${input.amountCents} → ${input.destinationAccountId} ${transferId}`,
      );
      return { transferId };
    }

    const transfer = await this.stripe.transfers.create(
      {
        amount: input.amountCents,
        currency: (input.currency || 'usd').toLowerCase(),
        destination: input.destinationAccountId,
        source_transaction: input.sourceTransaction || undefined,
        transfer_group: input.transferGroup,
        metadata: input.metadata,
      },
      { idempotencyKey: input.idempotencyKey },
    );
    return { transferId: transfer.id };
  }

  isWebhookConfigured(): boolean {
    const secret = this.configService
      .get<string>('STRIPE_WEBHOOK_SECRET')
      ?.trim();
    return Boolean(this.stripe && secret);
  }

  constructConnectEvent(raw: Buffer | undefined, signature: string | undefined): Stripe.Event {
    const secret=this.configService.get<string>('STRIPE_CONNECT_WEBHOOK_SECRET')?.trim();
    if (!secret || !raw?.length || !signature || secret===this.configService.get<string>('STRIPE_WEBHOOK_SECRET')?.trim())
      throw new Error('Missing Connect webhook configuration or signature');
    const event=Stripe.webhooks.constructEvent(raw,signature,secret);
    if (!event.account || event.livemode || !event.type.startsWith('payout.')) throw new Error('Unexpected Connect event');
    return event;
  }

  /**
   * Verify a Stripe webhook signature when configured.
   * Without Stripe configured, parse unsigned payloads for local fixtures only.
   */
  constructWebhookEvent(
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Stripe.Event {
    if (!rawBody?.length) {
      throw new Error('Webhook body is required');
    }

    const secret = this.configService
      .get<string>('STRIPE_WEBHOOK_SECRET')
      ?.trim();

    if (this.stripe || secret) {
      if (!secret) {
        throw new Error('STRIPE_WEBHOOK_SECRET is required when Stripe is configured');
      }
      if (!signature) {
        throw new Error('Stripe-Signature header is required');
      }
      return Stripe.webhooks.constructEvent(rawBody, signature, secret);
    }

    if (this.configService.get<string>('NODE_ENV') === 'production') {
      throw new Error('Unsigned Stripe webhooks are disabled in production');
    }
    this.logger.warn(
      '[STRIPE] webhook secret unset — accepting unsigned local payload',
    );
    const parsed = JSON.parse(rawBody.toString('utf8')) as Stripe.Event;
    if (!parsed?.id || !parsed?.type) {
      throw new Error('Invalid Stripe event payload');
    }
    return parsed;
  }

  async chargeOffSession(input: {
    customerId: string;
    paymentMethodId: string;
    amountCents: number;
    currency?: string;
    description: string;
    idempotencyKey: string;
    metadata?: Record<string, string>;
  }): Promise<{
    paymentIntentId: string;
    status: 'succeeded' | 'processing';
    chargeId: string | null;
  }> {
    if (input.amountCents <= 0) {
      return {
        paymentIntentId: `pi_zero_${Date.now()}`,
        status: 'succeeded',
        chargeId: null,
      };
    }

    if (
      !this.stripe ||
      input.customerId.startsWith('cus_local_') ||
      input.paymentMethodId.startsWith('pm_local_')
    ) {
      const paymentIntentId = `pi_local_${Date.now()}`;
      this.logger.log(
        `[STRIPE] chargeOffSession ${input.customerId} ${input.amountCents} → ${paymentIntentId}`,
      );
      return { paymentIntentId, status: 'succeeded', chargeId: null };
    }

    const intent = await this.stripe.paymentIntents.create(
      {
        amount: input.amountCents,
        currency: (input.currency || 'usd').toLowerCase(),
        customer: input.customerId,
        payment_method: input.paymentMethodId,
        off_session: true,
        confirm: true,
        description: input.description,
        metadata: input.metadata,
      },
      { idempotencyKey: input.idempotencyKey },
    );

    if (intent.status !== 'succeeded' && intent.status !== 'processing') {
      throw new Error(
        `PaymentIntent status ${intent.status} — platform fee not collected`,
      );
    }

    return {
      paymentIntentId: intent.id,
      status: intent.status === 'succeeded' ? 'succeeded' : 'processing',
      chargeId: this.paymentIntentChargeId(intent),
    };
  }

  async getPaymentIntentChargeId(
    paymentIntentId: string,
  ): Promise<string | null> {
    if (!this.stripe || paymentIntentId.startsWith('pi_local_')) {
      return null;
    }
    const intent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
    return this.paymentIntentChargeId(intent);
  }

  private paymentIntentChargeId(intent: Stripe.PaymentIntent): string | null {
    const charge = intent.latest_charge;
    if (!charge) return null;
    return typeof charge === 'string' ? charge : charge.id;
  }

  private mapInvoiceStatus(
    status: string | null,
  ): 'paid' | 'pending' | 'failed' {
    if (status === 'paid') return 'paid';
    if (status === 'uncollectible' || status === 'void') return 'failed';
    return 'pending';
  }

  private cardLabel(brand?: string | null): string {
    if (!brand) return 'Card';
    return brand.charAt(0).toUpperCase() + brand.slice(1);
  }
}
