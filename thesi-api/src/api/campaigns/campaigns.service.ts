import { CampaignFundingService } from '../campaign-funding/campaign-funding.service';
import { CampaignPublicationNotifier } from './campaign-publication-notifier.service';
import { CampaignProductsService } from './campaign-products.service';
import {
  assertCommissionPayment,
  isAttributedCommissionPayment,
} from './commission-payment';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InboxService } from 'src/api/inbox/inbox.service';
import { BillingService } from 'src/api/billing/billing.service';
import { ConnectService } from 'src/api/connect/connect.service';
import {
  campaignPayoutCents,
  previewPlatformFee,
  type CampaignPaymentForFee,
} from 'src/shared/platform-fee/platform-fee.util';
import { sanitizeFileName } from 'src/shared/storage/file-helpers';
import {
  FILE_STORAGE,
  type FileStoragePort,
  type UploadableFile,
} from 'src/shared/storage/file-storage.port';
import { StripeService } from 'src/shared/stripe/stripe.service';
import { AnalyticsService } from 'src/shared/analytics/analytics.service';
import {
  MARKETPLACE_CAMPAIGN_SYNC,
  type MarketplaceCampaignSync,
} from '../marketplace/marketplace.repository';
import {
  INVITES_REPOSITORY,
  type InvitesRepository,
} from '../invites/invites.repository';
import { toFileMeta } from './campaign-file.mapper';
import {
  isPublishedCampaignStatus,
  sameMaterialTerms,
  termsFromCampaign,
  termsToCampaignPatch,
} from './campaign-revision';
import { normalizeCreativeDirection } from './creative-direction';
import type {
  CampaignPaymentDto,
  UpsertCampaignDto,
} from './dto/campaign.dto';
import {
  CAMPAIGN_REPOSITORY,
  type CampaignFileMeta,
  type CampaignPlatformFeeRecord,
  type CampaignRecord,
  type CampaignRepository,
  type CampaignRevisionListItem,
  type CampaignUser,
  type CreatorPayoutRecord,
} from './campaign.repository';

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_MIME_PREFIXES = [
  'image/',
  'application/pdf',
  'application/zip',
  'application/x-zip-compressed',
  'text/plain',
  'application/msword',
  'application/vnd.openxmlformats-officedocument',
];

@Injectable()
export class CampaignsService {
  constructor(
    @Inject(CAMPAIGN_REPOSITORY)
    private readonly campaigns: CampaignRepository,
    @Inject(FILE_STORAGE)
    private readonly storage: FileStoragePort,
    private readonly billing: BillingService,
    private readonly stripe: StripeService,
    private readonly connect: ConnectService,
    @Inject(INVITES_REPOSITORY)
    private readonly invites: InvitesRepository,
    @Optional()
    @Inject(MARKETPLACE_CAMPAIGN_SYNC)
    private readonly marketplaceSync?: MarketplaceCampaignSync,
    @Optional() private readonly products?: CampaignProductsService,
    @Optional() private readonly funding?: CampaignFundingService,
    @Optional() private readonly inbox?: InboxService,
    @Optional() private readonly analytics?: AnalyticsService,
    @Optional()
    private readonly publicationNotifier?: CampaignPublicationNotifier,
  ) {}

  async list(userId: string): Promise<{ campaigns: CampaignRecord[] }> {
    await this.requireBrand(userId);
    const campaigns = await this.campaigns.listByOwner(userId);
    return { campaigns };
  }

  async get(userId: string, campaignId: string): Promise<CampaignRecord> {
    await this.requireBrand(userId);
    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    return campaign;
  }

  async listRevisions(
    userId: string,
    campaignId: string,
  ): Promise<{ revisions: CampaignRevisionListItem[] }> {
    await this.requireBrand(userId);
    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    const revisions = await this.campaigns.listRevisionsForOwner(
      userId,
      campaignId,
    );
    return { revisions };
  }

  async restoreRevision(
    userId: string,
    campaignId: string,
    revisionId: string,
  ): Promise<CampaignRecord> {
    await this.requireBrand(userId);
    const existing = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!existing) {
      throw new NotFoundException('Campaign not found');
    }
    const revision = await this.campaigns.getRevisionForOwner(
      userId,
      campaignId,
      revisionId,
    );
    if (!revision) {
      throw new NotFoundException('Campaign version not found');
    }
    return this.update(userId, campaignId, {
      ...termsToCampaignPatch(revision.terms),
      status: existing.status,
      postToMarketplace: existing.postToMarketplace,
      ...(existing.creatorCapacity
        ? { creatorCapacity: existing.creatorCapacity }
        : {}),
    } as UpsertCampaignDto);
  }

  previewPlatformFee(payment: CampaignPaymentDto) {
    assertCommissionPayment(payment);
    return previewPlatformFee(payment as CampaignPaymentForFee);
  }

  async getPlatformFee(
    userId: string,
    campaignId: string,
  ): Promise<CampaignPlatformFeeRecord | null> {
    await this.requireBrand(userId);
    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    return this.campaigns.getPlatformFee(campaignId);
  }

  async create(
    userId: string,
    dto: UpsertCampaignDto,
  ): Promise<CampaignRecord> {
    await this.requireBrand(userId);
    this.assertPublishPathStatus(dto);
    this.assertPublishReady(dto);
    const input = this.normalizeCampaignInput(dto);
    await this.funding?.beforeSave(input);
    await this.products?.prepare(userId, input);
    if (isPublishedCampaignStatus(input.status)) {
      assertCommissionPayment(input.payment);
    }
    if (isPublishedCampaignStatus(input.status)) {
      this.assertDateRange(input);
    }
    const needsFee = this.requiresPlatformFee(input);
    const createDto = needsFee
      ? { ...input, status: 'draft' as const, postToMarketplace: false }
      : input;
    let campaign = await this.campaigns.create(userId, createDto);
    if (needsFee) {
      try {
        await this.collectPlatformFee(userId, campaign);
        campaign =
          (await this.campaigns.update(userId, campaign.id, input)) ??
          campaign;
      } catch (error) {
        throw error;
      }
    }
    await this.maybeRecordPublishedRevision(userId, campaign, {
      previousPublished: false,
    });
    const listing = await this.marketplaceSync?.syncFromCampaign(
      userId,
      campaign,
    );
    if (listing && isPublishedCampaignStatus(campaign.status)) {
      await this.publicationNotifier?.notifyCreatorsOfPublishedCampaign(
        campaign,
        listing,
      );
    }
    this.analytics?.track(
      isPublishedCampaignStatus(campaign.status)
        ? 'campaign_published'
        : 'campaign_created',
      userId,
      this.campaignAnalyticsProperties(campaign, { source: 'create' }),
    );
    return campaign;
  }

  async saveDraft(
    userId: string,
    dto: UpsertCampaignDto,
  ): Promise<CampaignRecord> {
    await this.requireBrand(userId);
    const input = this.normalizeCampaignInput({
      ...dto,
      status: 'draft',
      postToMarketplace: dto.postToMarketplace ?? false,
    });
    await this.funding?.configureDraft(input);
    if (input.merchantProductId || input.merchantProducts?.length) {
      await this.products?.prepare(userId, input);
    }
    const campaign = await this.campaigns.create(userId, input);
    this.analytics?.track(
      'campaign_draft_created',
      userId,
      this.campaignAnalyticsProperties(campaign, { source: 'draft_create' }),
    );
    return campaign;
  }

  async update(
    userId: string,
    campaignId: string,
    dto: UpsertCampaignDto,
  ): Promise<CampaignRecord> {
    await this.requireBrand(userId);
    const existing = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!existing) {
      throw new NotFoundException('Campaign not found');
    }
    this.assertPublishPathStatus(dto);
    this.assertPublishReady(dto, existing);
    const input = this.normalizeCampaignInput(dto, existing);
    if (input.payment.hybrid?.affiliate?.fundingFlowVersion === 1 && existing.payment.hybrid?.affiliate?.fundingFlowVersion !== 1 && (existing.status !== 'draft' || await this.campaigns.countAcceptedCreators(campaignId) > 0)) throw new BadRequestException('Existing published or accepted terms cannot switch funding flow. Create a new campaign.');
    // Older clients may omit routing when pausing a campaign. Keep its accepted terms.
    const prior = existing.payment.hybrid?.affiliate;
    const next = input.payment.hybrid?.affiliate;
    if (existing.status !== 'draft' && prior?.payoutHandler === 'thesi' &&
        next && !next.payoutHandler && isAttributedCommissionPayment(input.payment)) {
      next.payoutHandler = prior.payoutHandler;
      next.fundingFlowVersion = prior.fundingFlowVersion;
      next.fundingSource = prior.fundingSource;
      next.fundingTerms = prior.fundingTerms;
    }
    if(existing.status!=='draft' && existing.payment.hybrid?.affiliate?.payoutHandler!==input.payment.hybrid?.affiliate?.payoutHandler &&
      [existing.payment.hybrid?.affiliate?.payoutHandler,input.payment.hybrid?.affiliate?.payoutHandler].includes('thesi')){
      throw new BadRequestException('Duplicate this campaign to change its payment arrangement.');
    }
    if (existing.status === 'draft') await this.funding?.configureDraft(input, existing);
    const funded = await this.funding?.beforeSave(input,campaignId);
    await this.products?.prepare(userId, input, existing, !!funded);
    if (isPublishedCampaignStatus(input.status)) {
      assertCommissionPayment(input.payment);
    }
    if (isPublishedCampaignStatus(input.status)) {
      this.assertDateRange(input);
    }
    const acceptedCreatorCount = await this.campaigns.countAcceptedCreators(
      campaignId,
    );
    if (acceptedCreatorCount > 0) {
      this.assertCreatorCapacity(input, acceptedCreatorCount);
    }

    if (this.requiresPlatformFee(input)) {
      await this.collectPlatformFee(userId, {
        ...existing,
        payment: input.payment,
        name: input.name,
      });
    }

    const campaign = await this.campaigns.update(userId, campaignId, input);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    const wasPublished = isPublishedCampaignStatus(existing.status);
    await this.maybeRecordPublishedRevision(userId, campaign, {
      previousPublished: wasPublished,
    });
    const listing = await this.marketplaceSync?.syncFromCampaign(
      userId,
      campaign,
    );
    if (listing && !wasPublished && isPublishedCampaignStatus(campaign.status)) {
      await this.publicationNotifier?.notifyCreatorsOfPublishedCampaign(
        campaign,
        listing,
      );
    }
    this.analytics?.track(
      isPublishedCampaignStatus(campaign.status)
        ? existing.status === 'draft'
          ? 'campaign_published'
          : 'campaign_updated'
        : 'campaign_updated',
      userId,
      this.campaignAnalyticsProperties(campaign, {
        previous_status: existing.status,
        source: 'update',
      }),
    );
    return campaign;
  }

  async updateDraft(
    userId: string,
    campaignId: string,
    dto: UpsertCampaignDto,
  ): Promise<CampaignRecord> {
    await this.requireBrand(userId);
    const existing = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!existing) {
      throw new NotFoundException('Campaign not found');
    }
    if (existing.status !== 'draft') {
      throw new BadRequestException(
        'Published campaigns must use the publish update flow.',
      );
    }
    const input = this.normalizeCampaignInput(
      {
        ...dto,
        status: 'draft',
        postToMarketplace: dto.postToMarketplace ?? existing.postToMarketplace,
      },
      existing,
    );
    await this.funding?.configureDraft(input, existing);
    // Draft writes skip launch validation, but selected catalog data is server-owned.
    if (input.merchantProductId || input.merchantProducts?.length ||
        existing.payment.promotedProduct || existing.payment.promotedProducts?.length) {
      const locked = await this.funding?.hasDepositRecord(campaignId);
      await this.products?.prepare(userId, input, existing, !!locked);
    }
    const campaign = await this.campaigns.update(userId, campaignId, input);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    this.analytics?.track(
      'campaign_draft_updated',
      userId,
      this.campaignAnalyticsProperties(campaign, { source: 'draft_update' }),
    );
    return campaign;
  }

  async payPlatformFee(
    userId: string,
    campaignId: string,
  ): Promise<{
    campaign: CampaignRecord;
    fee: CampaignPlatformFeeRecord;
  }> {
    await this.requireBrand(userId);
    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    const fee = await this.collectPlatformFee(userId, campaign);
    return { campaign, fee };
  }

  async listCreatorPayouts(
    userId: string,
    campaignId: string,
  ): Promise<{ payouts: CreatorPayoutRecord[] }> {
    await this.requireBrand(userId);
    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    const payouts =
      await this.campaigns.listCreatorPayoutsForCampaign(campaignId);
    return { payouts };
  }

  async payCreator(
    userId: string,
    campaignId: string,
    input: { creatorUserId: string; amountCents?: number },
  ): Promise<CreatorPayoutRecord> {
    await this.requireBrand(userId);
    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }

    const creatorUserId = input.creatorUserId.trim();
    const existing = await this.campaigns.getCreatorPayout(
      campaignId,
      creatorUserId,
    );
    if (existing?.status === 'transferred') {
      return existing;
    }

    const invites = await this.invites.listCampaignInvites(userId, campaignId);
    const invite = invites.find(
      (item) => item.creatorId === creatorUserId && !item.external,
    );
    if (!invite) {
      throw new BadRequestException(
        'Invite this creator to the campaign before paying them',
      );
    }
    if (invite.status !== 'accepted') {
      throw new BadRequestException(
        'Creator must accept the campaign invite before they can be paid',
      );
    }
    if (invite.acceptedCommission) {
      throw new BadRequestException('Use the commission settlement flow for this creator.');
    }
    const amountCents = invite.acceptedPayoutCents;
    if (!amountCents || !Number.isSafeInteger(amountCents) || amountCents < 1) {
      throw new BadRequestException('No payable amount was found in the terms this creator accepted.');
    }
    if (input.amountCents != null && input.amountCents !== amountCents) {
      throw new ConflictException('Confirm the amount in the accepted campaign terms.');
    }
    if (existing && (existing.amountCents !== amountCents ||
        !['failed', 'charged'].includes(existing.status) ||
        (existing.status === 'charged') !== Boolean(existing.stripePaymentIntentId) ||
        Date.now() - Date.parse(existing.createdAt) >= 23 * 3600000)) {
      throw new ConflictException('Review the previous payment before retrying.');
    }
    const hasApprovedContent =
      await this.campaigns.hasApprovedContentSubmission(
        campaignId,
        creatorUserId,
      );
    if (!hasApprovedContent) {
      throw new BadRequestException(
        'Approve a submitted draft before paying this creator',
      );
    }

    const readiness =
      await this.connect.getCreatorPayoutReadiness(creatorUserId);
    if (!readiness.ready || !readiness.accountId) {
      throw new BadRequestException(
        readiness.reason ||
          'Creator must finish Stripe payout setup before receiving funds',
      );
    }

    if (existing && existing.stripeDestinationAccountId !== readiness.accountId) {
      throw new ConflictException('Review the changed payout account before retrying.');
    }
    const chargeContext = await this.billing.resolveChargeContext(userId);
    if (!chargeContext) {
      throw new BadRequestException(
        'Add a default payment method in Settings → Payment methods before paying a creator.',
      );
    }

    const idempotencyKey = `creator-payout:${campaignId}:${creatorUserId}`;
    let paymentIntentId = existing?.stripePaymentIntentId ?? null;
    let sourceTransaction: string | null = null;

    try {
      if (existing?.status !== 'charged' || !paymentIntentId) {
        const charge = await this.stripe.chargeOffSession({
          customerId: chargeContext.customerId,
          paymentMethodId: chargeContext.paymentMethodId,
          amountCents,
          description: `Creator payout — ${campaign.name}`,
          idempotencyKey: `creator-payout-charge:${campaignId}:${creatorUserId}`,
          metadata: {
            campaignId,
            creatorUserId,
            brandUserId: userId,
            type: 'creator_payout',
          },
        });
        paymentIntentId = charge.paymentIntentId;
        sourceTransaction = charge.chargeId;
        await this.campaigns.upsertCreatorPayout({
          campaignId,
          brandUserId: userId,
          creatorUserId,
          amountCents,
          status: 'charged',
          stripePaymentIntentId: paymentIntentId,
          stripeTransferId: null,
          stripeDestinationAccountId: readiness.accountId,
          idempotencyKey,
          failureReason: null,
        });
      } else {
        sourceTransaction =
          await this.stripe.getPaymentIntentChargeId(paymentIntentId);
      }

      const transfer = await this.stripe.createTransfer({
        amountCents,
        destinationAccountId: readiness.accountId,
        idempotencyKey: `creator-payout-transfer:${campaignId}:${creatorUserId}`,
        sourceTransaction,
        transferGroup: campaignId,
        metadata: {
          campaignId,
          creatorUserId,
          brandUserId: userId,
          type: 'creator_payout',
        },
      });

      const payout = await this.campaigns.upsertCreatorPayout({
        campaignId,
        brandUserId: userId,
        creatorUserId,
        amountCents,
        status: 'transferred',
        stripePaymentIntentId: paymentIntentId,
        stripeTransferId: transfer.transferId,
        stripeDestinationAccountId: readiness.accountId,
        idempotencyKey,
        failureReason: null,
      });
      this.analytics?.track('creator_paid', userId, {
        campaign_id: campaignId,
        creator_user_id: creatorUserId,
        amount_cents: amountCents,
        payment_model: campaign.payment.model,
        payout_status: payout.status,
      });
      return payout;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Creator payout failed';
      await this.campaigns.upsertCreatorPayout({
        campaignId,
        brandUserId: userId,
        creatorUserId,
        amountCents,
        status: paymentIntentId ? 'charged' : 'failed',
        stripePaymentIntentId: paymentIntentId,
        stripeTransferId: null,
        stripeDestinationAccountId: readiness.accountId,
        idempotencyKey,
        failureReason: message,
      });
      this.analytics?.track('creator_payment_failed', userId, {
        campaign_id: campaignId,
        creator_user_id: creatorUserId,
        amount_cents: amountCents,
        payment_model: campaign.payment.model,
        failure_reason: message,
      });
      throw new BadRequestException(message);
    }
  }

  async uploadFile(
    userId: string,
    campaignId: string,
    file: UploadableFile | undefined,
  ): Promise<CampaignFileMeta> {
    await this.requireBrand(userId);
    if (!file?.buffer?.length) {
      throw new BadRequestException('file is required');
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new BadRequestException('File must be 25MB or smaller');
    }
    if (!isAllowedMime(file.mimetype)) {
      throw new BadRequestException(
        'Unsupported file type. Use images, PDF, ZIP, or common documents.',
      );
    }

    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }

    const safeName = sanitizeFileName(file.originalname);
    const key = `campaigns/${userId}/${campaignId}/${randomUUID()}-${safeName}`;
    const stored = await this.storage.upload(file, key);

    const row = await this.campaigns.createFile({
      campaignId,
      ownerUserId: userId,
      originalName: safeName,
      sizeBytes: file.size,
      contentType: file.mimetype || 'application/octet-stream',
      storageProvider: stored.provider,
      storageKey: stored.key,
    });

    await this.refreshFilesJson(campaignId);
    const updated = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (updated) {
      await this.maybeRecordPublishedRevision(userId, updated, {
        previousPublished: isPublishedCampaignStatus(campaign.status),
      });
      await this.marketplaceSync?.syncFromCampaign(userId, updated);
    }
    this.analytics?.track('campaign_file_uploaded', userId, {
      campaign_id: campaignId,
      file_id: row.id,
      content_type: row.contentType,
      size_bytes: row.sizeBytes,
    });
    return toFileMeta(row);
  }

  async downloadFile(
    userId: string,
    campaignId: string,
    fileId: string,
  ): Promise<{
    buffer: Buffer;
    contentType: string;
    fileName: string;
  }> {
    await this.requireBrand(userId);
    const row = await this.campaigns.getFileForOwner(
      userId,
      campaignId,
      fileId,
    );
    if (!row) {
      throw new NotFoundException('File not found');
    }
    const buffer = await this.storage.read({
      provider: row.storageProvider,
      key: row.storageKey,
    });
    return {
      buffer,
      contentType: row.contentType,
      fileName: row.originalName,
    };
  }

  async deleteFile(
    userId: string,
    campaignId: string,
    fileId: string,
  ): Promise<{ deleted: true }> {
    await this.requireBrand(userId);
    const campaign = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (!campaign) {
      throw new NotFoundException('Campaign not found');
    }
    const row = await this.campaigns.deleteFile(userId, campaignId, fileId);
    if (!row) {
      throw new NotFoundException('File not found');
    }
    await this.storage.delete({
      provider: row.storageProvider,
      key: row.storageKey,
    });
    await this.refreshFilesJson(campaignId);
    const updated = await this.campaigns.getByIdForOwner(userId, campaignId);
    if (updated) {
      await this.maybeRecordPublishedRevision(userId, updated, {
        previousPublished: isPublishedCampaignStatus(campaign.status),
      });
      await this.marketplaceSync?.syncFromCampaign(userId, updated);
    }
    this.analytics?.track('campaign_file_deleted', userId, {
      campaign_id: campaignId,
      file_id: fileId,
    });
    return { deleted: true };
  }

  private campaignAnalyticsProperties(
    campaign: CampaignRecord,
    extra: Record<string, unknown> = {},
  ) {
    return {
      campaign_id: campaign.id,
      status: campaign.status,
      campaign_type: campaign.campaignType,
      payment_model: campaign.payment.model,
      post_to_marketplace: campaign.postToMarketplace,
      creator_capacity: campaign.creatorCapacity,
      start_date: campaign.startDate,
      end_date: campaign.endDate,
      ...extra,
    };
  }

  private async refreshFilesJson(campaignId: string): Promise<void> {
    const rows = await this.campaigns.listFiles(campaignId);
    await this.campaigns.syncCampaignFilesJson(
      campaignId,
      rows.map(toFileMeta),
    );
  }

  private async requireBrand(userId: string): Promise<CampaignUser> {
    const user = await this.campaigns.getUser(userId);
    if (!user) {
      throw new NotFoundException('User account not found');
    }
    if (user.role !== 'brand') {
      throw new ForbiddenException('Brand account required for campaigns');
    }
    return user;
  }

  private assertDateRange(dto: UpsertCampaignDto): void {
    if (dto.endDate < dto.startDate) {
      throw new BadRequestException('endDate must be on or after startDate');
    }
  }

  private assertPublishReady(
    dto: UpsertCampaignDto,
    existing?: CampaignRecord,
  ): void {
    if (dto.status !== 'active') {
      return;
    }

    const missing: string[] = [];
    if (!hasValue(dto.name, existing?.name)) missing.push('name');
    if (!hasValue(dto.campaignType, existing?.campaignType)) {
      missing.push('campaignType');
    }
    if (!hasValue(dto.contentTypes, existing?.contentTypes)) {
      missing.push('contentTypes');
    }
    if (!hasValue(dto.startDate, existing?.startDate)) {
      missing.push('startDate');
    }
    if (!hasValue(dto.endDate, existing?.endDate)) missing.push('endDate');
    if (!hasValue(dto.brief, existing?.brief)) missing.push('brief');
    if (!hasValue(dto.deliverables, existing?.deliverables)) {
      missing.push('deliverables');
    }
    if (!hasValue(dto.exampleVideoLinks, existing?.exampleVideoLinks)) {
      missing.push('exampleVideoLinks');
    }
    if (!hasValue(dto.requirements, existing?.requirements)) {
      missing.push('requirements');
    }
    if (!hasValue(dto.payment?.model, existing?.payment.model)) {
      missing.push('payment.model');
    }
    if (!hasValue(dto.postToMarketplace, existing?.postToMarketplace)) {
      missing.push('postToMarketplace');
    }

    if (missing.length > 0) {
      throw new BadRequestException(
        `Active campaigns require: ${missing.join(', ')}`,
      );
    }
  }

  private assertPublishPathStatus(dto: UpsertCampaignDto): void {
    if (dto.status === 'draft') {
      throw new BadRequestException(
        'Draft campaigns must be saved through the draft endpoint.',
      );
    }
  }

  private assertCreatorCapacity(
    input: UpsertCampaignDto,
    acceptedCreatorCount: number,
  ): void {
    if (
      input.creatorCapacity !== undefined &&
      input.creatorCapacity < acceptedCreatorCount
    ) {
      throw new BadRequestException(
        `Creator capacity cannot be lower than accepted creators (${acceptedCreatorCount}).`,
      );
    }
  }

  private async maybeRecordPublishedRevision(
    userId: string,
    campaign: CampaignRecord,
    options: { previousPublished: boolean },
  ): Promise<void> {
    if (!isPublishedCampaignStatus(campaign.status)) {
      return;
    }
    const latest = await this.campaigns.getLatestRevision(campaign.id);
    const nextTerms = termsFromCampaign(campaign);
    const shouldWrite =
      !options.previousPublished ||
      !latest ||
      !sameMaterialTerms(latest.terms, nextTerms);
    if (!shouldWrite) {
      return;
    }
    const revision = await this.campaigns.insertRevision({
      campaignId: campaign.id,
      createdByUserId: userId,
      terms: nextTerms,
    });
    campaign.currentRevisionId = revision.id;
    if (!latest) {
      return;
    }
    await this.notifyPendingOfPublishedChange(userId, campaign);
  }

  private async notifyPendingOfPublishedChange(
    userId: string,
    campaign: CampaignRecord,
  ): Promise<void> {
    await this.marketplaceSync?.notifyPendingApplicantsOfPublishedChange(
      userId,
      campaign,
    );
    const openInviteCreatorIds = await this.invites.listOpenInviteCreatorIds(
      campaign.id,
    );
    for (const creatorId of openInviteCreatorIds) {
      await this.inbox?.notifySelf(creatorId, {
        type: 'campaign_update',
        title: `Campaign updated: ${campaign.name}`,
        body: `"${campaign.name}" was updated. Review the current dates, pay, and deliverables.`,
        href: '/app/inbox',
        campaignId: campaign.id,
        audience: 'creator',
      });
    }
  }

  private normalizeCampaignInput(
    dto: UpsertCampaignDto,
    existing?: CampaignRecord,
  ): UpsertCampaignDto {
    const now = new Date();
    const defaultStartDate = existing?.startDate ?? formatDateOnly(now);
    const start = dto.startDate ? new Date(dto.startDate) : now;
    const defaultEndDate =
      existing?.endDate ??
      formatDateOnly(addMonths(Number.isNaN(start.getTime()) ? now : start, 1));
    const requirements = dto.requirements ?? existing?.requirements;
    let payment = dto.payment ?? existing?.payment;
    const base = payment?.hybrid?.base;
    if (payment && isAttributedCommissionPayment(payment) && base?.enabled &&
        (base.amountCents ?? 0) === 0) {
      payment = {
        ...payment,
        hybrid: {
          ...payment.hybrid,
          base: { ...base, enabled: false, amountCents: 0 },
        },
      };
    }
    const benefits = dto.creatorBenefits ?? existing?.creatorBenefits;
    const contentRights = dto.contentRights ?? existing?.contentRights;

    return {
      merchantProductId: dto.merchantProductId,
      merchantProducts: dto.merchantProducts,
      name: normalizeString(dto.name, existing?.name, 'Untitled campaign'),
      description:
        dto.description !== undefined
          ? dto.description?.trim() || null
          : existing?.description ?? null,
      campaignType: dto.campaignType ?? existing?.campaignType ?? 'experience',
      contentTypes: dto.contentTypes ?? existing?.contentTypes ?? ['tiktok'],
      status: dto.status,
      startDate: dto.startDate ?? defaultStartDate,
      endDate: dto.endDate ?? defaultEndDate,
      brief: dto.brief ?? existing?.brief ?? '',
      deliverables: dto.deliverables ?? existing?.deliverables ?? '',
      creativeDirection:
        dto.creativeDirection !== undefined
          ? normalizeCreativeDirection(dto.creativeDirection)
          : normalizeCreativeDirection(existing?.creativeDirection),
      exampleVideoLinks:
        dto.exampleVideoLinks ?? existing?.exampleVideoLinks ?? [],
      requirements: {
        niches: requirements?.niches ?? [],
        minFollowersRange: requirements?.minFollowersRange ?? '',
        location: requirements?.location ?? '',
        platforms: requirements?.platforms ?? [],
      },
      files: dto.files ?? existing?.files ?? [],
      payment: {
        model: payment?.model ?? 'flat_rate',
        ...(payment?.flatRateCents !== undefined
          ? { flatRateCents: payment.flatRateCents }
          : {}),
        ...(payment?.milestoneStructure !== undefined
          ? { milestoneStructure: payment.milestoneStructure }
          : {}),
        ...(payment?.milestones !== undefined
          ? { milestones: payment.milestones }
          : {}),
        ...(payment?.royaltyPercent !== undefined
          ? { royaltyPercent: payment.royaltyPercent }
          : {}),
        ...(payment?.hybrid !== undefined ? { hybrid: payment.hybrid } : {}),
        ...(payment?.notes !== undefined ? { notes: payment.notes } : {}),
      },
      requiredTasks: dto.requiredTasks ?? existing?.requiredTasks ?? [],
      creatorBenefits: {
        ...(benefits?.guaranteedPaymentCents !== undefined
          ? { guaranteedPaymentCents: benefits.guaranteedPaymentCents }
          : {}),
        productsKept: benefits?.productsKept ?? false,
        bonusEligibility: benefits?.bonusEligibility ?? false,
        creatorPoolEligibility: benefits?.creatorPoolEligibility ?? false,
        foundingCreatorRecognition:
          benefits?.foundingCreatorRecognition ?? false,
        portfolioUse: benefits?.portfolioUse ?? false,
        priorityFutureCampaigns:
          benefits?.priorityFutureCampaigns ?? false,
        brandOpportunityAccess: benefits?.brandOpportunityAccess ?? false,
        customBenefits: benefits?.customBenefits ?? [],
      },
      contentRights: {
        organicUsage: contentRights?.organicUsage ?? true,
        websiteAppUsage: contentRights?.websiteAppUsage ?? false,
        paidAdsUsage: contentRights?.paidAdsUsage ?? false,
        duration: contentRights?.duration ?? '',
        rawContentAccess: contentRights?.rawContentAccess ?? false,
      },
      productsProvided:
        dto.productsProvided ?? existing?.productsProvided ?? [],
      ...(dto.creatorCapacity ?? existing?.creatorCapacity
        ? { creatorCapacity: dto.creatorCapacity ?? existing?.creatorCapacity }
        : {}),
      creatorDisclosureEnabled:
        dto.creatorDisclosureEnabled ??
        existing?.creatorDisclosureEnabled ??
        false,
      postToMarketplace:
        dto.postToMarketplace ?? existing?.postToMarketplace ?? false,
    };
  }

  private requiresPlatformFee(dto: UpsertCampaignDto): boolean {
    // Temporarily disabled — payment UX removed from create/publish for now.
    // Re-enable: return dto.status === 'active';
    void dto;
    return false;
  }

  private async collectPlatformFee(
    userId: string,
    campaign: Pick<CampaignRecord, 'id' | 'name' | 'payment'>,
  ): Promise<CampaignPlatformFeeRecord> {
    const existing = await this.campaigns.getPlatformFee(campaign.id);
    if (existing?.status === 'paid' || existing?.status === 'waived') {
      return existing;
    }

    const preview = previewPlatformFee(
      campaign.payment as CampaignPaymentForFee,
    );
    const idempotencyKey = `campaign-fee:${campaign.id}`;

    if (preview.feeCents === 0) {
      return this.campaigns.upsertPlatformFee({
        campaignId: campaign.id,
        brandUserId: userId,
        payoutCents: preview.payoutCents,
        feeCents: 0,
        status: 'waived',
        stripePaymentIntentId: null,
        idempotencyKey,
      });
    }

    const chargeContext = await this.billing.resolveChargeContext(userId);
    if (!chargeContext) {
      throw new BadRequestException(
        'Add a default payment method in Settings → Payment methods before activating a campaign.',
      );
    }

    try {
      const charge = await this.stripe.chargeOffSession({
        customerId: chargeContext.customerId,
        paymentMethodId: chargeContext.paymentMethodId,
        amountCents: preview.feeCents,
        description: `Thesi campaign platform fee — ${campaign.name}`,
        idempotencyKey,
        metadata: {
          campaignId: campaign.id,
          brandUserId: userId,
          type: 'campaign_platform_fee',
        },
      });

      const fee = await this.campaigns.upsertPlatformFee({
        campaignId: campaign.id,
        brandUserId: userId,
        payoutCents: preview.payoutCents,
        feeCents: preview.feeCents,
        status: 'paid',
        stripePaymentIntentId: charge.paymentIntentId,
        idempotencyKey,
      });

      await this.billing.recordPlatformFeeInvoice({
        brandUserId: userId,
        campaignName: campaign.name,
        feeCents: preview.feeCents,
        stripePaymentIntentId: charge.paymentIntentId,
      });

      return fee;
    } catch (error) {
      await this.campaigns.upsertPlatformFee({
        campaignId: campaign.id,
        brandUserId: userId,
        payoutCents: preview.payoutCents,
        feeCents: preview.feeCents,
        status: 'failed',
        stripePaymentIntentId: null,
        idempotencyKey,
      });
      const message =
        error instanceof Error ? error.message : 'Platform fee charge failed';
      throw new BadRequestException(message);
    }
  }
}

function isAllowedMime(mime: string): boolean {
  if (!mime) return false;
  return ALLOWED_MIME_PREFIXES.some(
    (prefix) => mime === prefix || mime.startsWith(prefix),
  );
}

function addMonths(date: Date, months: number): Date {
  const next = new Date(date);
  next.setUTCMonth(next.getUTCMonth() + months + 1, 0);
  next.setUTCDate(Math.min(date.getUTCDate(), next.getUTCDate()));
  return next;
}

function formatDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function normalizeString(
  value: string | undefined,
  fallback: string | undefined,
  defaultValue: string,
): string {
  return value?.trim() || fallback?.trim() || defaultValue;
}

function hasValue<T>(value: T | undefined, fallback: T | undefined): boolean {
  return value !== undefined || fallback !== undefined;
}
