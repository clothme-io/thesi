import { buildListingPayload } from '../marketplace/marketplace-listing.mapper';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { FileStoragePort } from 'src/shared/storage/file-storage.port';
import type { UpsertCampaignDto } from './dto/campaign.dto';
import { normalizeCreativeDirection } from './creative-direction';
import type { BillingService } from 'src/api/billing/billing.service';
import type { StripeService } from 'src/shared/stripe/stripe.service';
import type { ConnectService } from 'src/api/connect/connect.service';
import type {
  CampaignFileMeta,
  CampaignFileRow,
  CampaignPlatformFeeRecord,
  CampaignRecord,
  CampaignRepository,
  CampaignRevisionListItem,
  CampaignRevisionRecord,
  CampaignUser,
  CreateCampaignFileInput,
  CreatorPayoutRecord,
} from './campaign.repository';
import { CampaignsService } from './campaigns.service';

const DEFAULT_CONTENT_RIGHTS = {
  organicUsage: true,
  websiteAppUsage: false,
  paidAdsUsage: false,
  duration: '',
  rawContentAccess: false,
};

class FakeCampaignRepository implements CampaignRepository {
  user: CampaignUser | null = null;
  rows: CampaignRecord[] = [];
  files: CampaignFileRow[] = [];
  fees = new Map<string, CampaignPlatformFeeRecord>();
  payouts = new Map<string, CreatorPayoutRecord>();
  approvedContentSubmissions = new Set<string>();
  acceptedCreatorCampaignIds = new Set<string>();
  acceptedCreatorCounts = new Map<string, number>();
  revisions: CampaignRevisionRecord[] = [];

  async getUser() {
    return this.user;
  }

  async listByOwner() {
    return this.rows;
  }

  async getByIdForOwner(_ownerUserId: string, campaignId: string) {
    return this.rows.find((row) => row.id === campaignId) ?? null;
  }

  async hasAcceptedCreator(campaignId: string) {
    return this.acceptedCreatorCampaignIds.has(campaignId);
  }

  async countAcceptedCreators(campaignId: string) {
    return (
      this.acceptedCreatorCounts.get(campaignId) ??
      (this.acceptedCreatorCampaignIds.has(campaignId) ? 1 : 0)
    );
  }

  async create(ownerUserId: string, input: UpsertCampaignDto) {
    const now = new Date().toISOString();
    const row: CampaignRecord = {
      id: `${ownerUserId}-campaign-${this.rows.length + 1}`,
      ...input,
      creativeDirection: normalizeCreativeDirection(input.creativeDirection),
      contentRights: input.contentRights ?? DEFAULT_CONTENT_RIGHTS,
      creatorDisclosureEnabled: input.creatorDisclosureEnabled ?? false,
      files: [],
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(row);
    return row;
  }

  async update(
    _ownerUserId: string,
    campaignId: string,
    input: UpsertCampaignDto,
  ) {
    const index = this.rows.findIndex((row) => row.id === campaignId);
    if (index < 0) return null;
    const updated: CampaignRecord = {
      ...this.rows[index],
      ...input,
      creativeDirection: input.creativeDirection
        ? normalizeCreativeDirection(input.creativeDirection)
        : this.rows[index].creativeDirection,
      contentRights: input.contentRights ?? this.rows[index].contentRights,
      creatorDisclosureEnabled:
        input.creatorDisclosureEnabled ??
        this.rows[index].creatorDisclosureEnabled,
      files: this.rows[index].files,
      updatedAt: new Date().toISOString(),
    };
    this.rows[index] = updated;
    return updated;
  }

  async getLatestRevision(campaignId: string) {
    return (
      [...this.revisions]
        .filter((row) => row.campaignId === campaignId)
        .sort((left, right) => right.version - left.version)[0] ?? null
    );
  }

  async getRevisionForOwner(
    _ownerUserId: string,
    campaignId: string,
    revisionId: string,
  ) {
    return (
      this.revisions.find(
        (row) => row.campaignId === campaignId && row.id === revisionId,
      ) ?? null
    );
  }

  async insertRevision(input: {
    campaignId: string;
    createdByUserId: string;
    terms: CampaignRevisionRecord['terms'];
  }) {
    const latest = await this.getLatestRevision(input.campaignId);
    const row: CampaignRevisionRecord = {
      id: `rev-${input.campaignId}-${(latest?.version ?? 0) + 1}`,
      campaignId: input.campaignId,
      version: (latest?.version ?? 0) + 1,
      terms: input.terms,
      createdByUserId: input.createdByUserId,
      createdAt: new Date().toISOString(),
    };
    this.revisions.push(row);
    const campaign = this.rows.find((item) => item.id === input.campaignId);
    if (campaign) campaign.currentRevisionId = row.id;
    return row;
  }

  async listRevisionsForOwner(
    _ownerUserId: string,
    campaignId: string,
  ): Promise<CampaignRevisionListItem[]> {
    const current = this.rows.find((row) => row.id === campaignId);
    return this.revisions
      .filter((row) => row.campaignId === campaignId)
      .sort((left, right) => right.version - left.version)
      .map((row) => ({
        ...row,
        isCurrent: row.id === current?.currentRevisionId,
        appliedCount: 0,
        pendingCount: 0,
        acceptedCreators: [],
      }));
  }

  async createFile(input: CreateCampaignFileInput) {
    const row: CampaignFileRow = {
      id: `file-${this.files.length + 1}`,
      campaignId: input.campaignId,
      ownerUserId: input.ownerUserId,
      originalName: input.originalName,
      sizeBytes: input.sizeBytes,
      contentType: input.contentType,
      storageProvider: input.storageProvider,
      storageKey: input.storageKey,
      createdAt: new Date().toISOString(),
    };
    this.files.push(row);
    return row;
  }

  async listFiles(campaignId: string) {
    return this.files.filter((file) => file.campaignId === campaignId);
  }

  async getFileForOwner(
    ownerUserId: string,
    campaignId: string,
    fileId: string,
  ) {
    return (
      this.files.find(
        (file) =>
          file.id === fileId &&
          file.campaignId === campaignId &&
          file.ownerUserId === ownerUserId,
      ) ?? null
    );
  }

  async deleteFile(ownerUserId: string, campaignId: string, fileId: string) {
    const index = this.files.findIndex(
      (file) =>
        file.id === fileId &&
        file.campaignId === campaignId &&
        file.ownerUserId === ownerUserId,
    );
    if (index < 0) return null;
    const [removed] = this.files.splice(index, 1);
    return removed;
  }

  async syncCampaignFilesJson(campaignId: string, files: CampaignFileMeta[]) {
    const index = this.rows.findIndex((row) => row.id === campaignId);
    if (index >= 0) {
      this.rows[index] = { ...this.rows[index], files };
    }
  }

  async getPlatformFee(campaignId: string) {
    return this.fees.get(campaignId) ?? null;
  }

  async upsertPlatformFee(input: {
    campaignId: string;
    brandUserId: string;
    payoutCents: number;
    feeCents: number;
    currency?: string;
    status: CampaignPlatformFeeRecord['status'];
    stripePaymentIntentId?: string | null;
    idempotencyKey: string;
  }) {
    const now = new Date().toISOString();
    const fee: CampaignPlatformFeeRecord = {
      id: `fee-${input.campaignId}`,
      campaignId: input.campaignId,
      brandUserId: input.brandUserId,
      payoutCents: input.payoutCents,
      feeCents: input.feeCents,
      currency: input.currency ?? 'usd',
      status: input.status,
      ...(input.stripePaymentIntentId
        ? { stripePaymentIntentId: input.stripePaymentIntentId }
        : {}),
      idempotencyKey: input.idempotencyKey,
      createdAt: now,
      updatedAt: now,
    };
    this.fees.set(input.campaignId, fee);
    return fee;
  }

  async getCreatorPayout(campaignId: string, creatorUserId: string) {
    return this.payouts.get(`${campaignId}:${creatorUserId}`) ?? null;
  }

  async listCreatorPayoutsForCampaign(campaignId: string) {
    return [...this.payouts.values()].filter((p) => p.campaignId === campaignId);
  }

  async listCreatorPayoutsForCreator(creatorUserId: string) {
    return [...this.payouts.values()].filter(
      (p) => p.creatorUserId === creatorUserId,
    );
  }

  async hasApprovedContentSubmission(campaignId: string, creatorUserId: string) {
    return this.approvedContentSubmissions.has(`${campaignId}:${creatorUserId}`);
  }

  async upsertCreatorPayout(input: {
    campaignId: string;
    brandUserId: string;
    creatorUserId: string;
    amountCents: number;
    currency?: string;
    status: CreatorPayoutRecord['status'];
    stripePaymentIntentId?: string | null;
    stripeTransferId?: string | null;
    stripeDestinationAccountId: string;
    idempotencyKey: string;
    failureReason?: string | null;
  }) {
    const now = new Date().toISOString();
    const payout: CreatorPayoutRecord = {
      id: `payout-${input.campaignId}-${input.creatorUserId}`,
      campaignId: input.campaignId,
      brandUserId: input.brandUserId,
      creatorUserId: input.creatorUserId,
      amountCents: input.amountCents,
      currency: input.currency ?? 'usd',
      status: input.status,
      ...(input.stripePaymentIntentId
        ? { stripePaymentIntentId: input.stripePaymentIntentId }
        : {}),
      ...(input.stripeTransferId
        ? { stripeTransferId: input.stripeTransferId }
        : {}),
      stripeDestinationAccountId: input.stripeDestinationAccountId,
      idempotencyKey: input.idempotencyKey,
      ...(input.failureReason ? { failureReason: input.failureReason } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.payouts.set(`${input.campaignId}:${input.creatorUserId}`, payout);
    return payout;
  }
}

class FakeFileStorage implements FileStoragePort {
  stored = new Map<string, Buffer>();

  async upload(file: { buffer: Buffer }, key: string) {
    this.stored.set(key, file.buffer);
    return { provider: 'local' as const, key };
  }

  async read(ref: { key: string }) {
    const buffer = this.stored.get(ref.key);
    if (!buffer) throw new Error('missing');
    return buffer;
  }

  async delete(ref: { key: string }) {
    this.stored.delete(ref.key);
  }
}

describe('CampaignsService', () => {
  let repository: FakeCampaignRepository;
  let storage: FakeFileStorage;
  let service: CampaignsService;
  let billing: {
    resolveChargeContext: jest.Mock;
    recordPlatformFeeInvoice: jest.Mock;
  };
  let stripe: {
    chargeOffSession: jest.Mock;
    createTransfer: jest.Mock;
    getPaymentIntentChargeId: jest.Mock;
  };
  let connect: { getCreatorPayoutReadiness: jest.Mock };
  let invites: { listCampaignInvites: jest.Mock; listOpenInviteCreatorIds: jest.Mock };
  let marketplaceSync: {
    syncFromCampaign: jest.Mock;
    notifyPendingApplicantsOfPublishedChange: jest.Mock;
  };
  let inbox: { notifySelf: jest.Mock };
  let publicationNotifier: { notifyCreatorsOfPublishedCampaign: jest.Mock };

  beforeEach(() => {
    repository = new FakeCampaignRepository();
    storage = new FakeFileStorage();
    billing = {
      resolveChargeContext: jest.fn().mockResolvedValue({
        customerId: 'cus_local_1',
        paymentMethodId: 'pm_local_default',
        stripeConfigured: false,
      }),
      recordPlatformFeeInvoice: jest.fn().mockResolvedValue(undefined),
    };
    stripe = {
      chargeOffSession: jest.fn().mockResolvedValue({
        paymentIntentId: 'pi_local_1',
        status: 'succeeded',
        chargeId: 'ch_local_1',
      }),
      createTransfer: jest.fn().mockResolvedValue({ transferId: 'tr_local_1' }),
      getPaymentIntentChargeId: jest.fn().mockResolvedValue('ch_local_1'),
    };
    connect = {
      getCreatorPayoutReadiness: jest.fn().mockResolvedValue({
        ready: true,
        accountId: 'acct_local_creator',
      }),
    };
    invites = {
      listCampaignInvites: jest.fn().mockResolvedValue([
        {
          id: 'invite-1',
          campaignId: 'campaign-1',
          creatorId: 'creator-9',
          external: false,
          status: 'accepted',
        },
      ]),
      listOpenInviteCreatorIds: jest.fn().mockResolvedValue([]),
    };
    marketplaceSync = {
      syncFromCampaign: jest.fn().mockResolvedValue(undefined),
      notifyPendingApplicantsOfPublishedChange: jest
        .fn()
        .mockResolvedValue(undefined),
    };
    inbox = { notifySelf: jest.fn().mockResolvedValue(undefined) };
    publicationNotifier = {
      notifyCreatorsOfPublishedCampaign: jest.fn().mockResolvedValue(undefined),
    };
    service = new CampaignsService(
      repository,
      storage,
      billing as unknown as BillingService,
      stripe as unknown as StripeService,
      connect as unknown as ConnectService,
      invites as never,
      marketplaceSync as never,
      undefined,
      undefined,
      inbox as never,
      undefined,
      publicationNotifier as never,
    );
  });

  it('round-trips commission terms into marketplace and blocks settlement through the legacy payout path', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const payment: UpsertCampaignDto['payment'] = {
      model: 'commission',
      hybrid: {
        base: { enabled: true, amountCents: 20000, currency: 'USD', trigger: 'content_accepted' },
        affiliate: { enabled: true, commissionType: 'percentage_of_platform_commission', commissionPercent: 10.25, currency: 'USD', attributionWindowDays: 30, terms: 'Net platform revenue excluding refunds. Paid monthly.' },
      },
    };
    const campaign = await service.saveDraft('brand-1', sampleCampaign({ payment }));
    expect((await service.get('brand-1', campaign.id)).payment).toEqual(payment);
    expect(buildListingPayload(campaign, 'Brand').payment).toMatchObject({ structure: 'commission', hybrid: payment.hybrid, hybridFlatCents: 20000 });
    const updated = await service.updateDraft('brand-1', campaign.id, sampleCampaign({ payment: { ...payment, notes: 'Updated note' } }));
    expect(updated.payment.hybrid).toEqual(payment.hybrid);
    invites.listCampaignInvites.mockResolvedValue([{creatorId: 'creator-9', status: 'accepted', acceptedCommission: true}]);
    await expect(service.payCreator('brand-1', campaign.id, { creatorUserId: 'creator-9' })).rejects.toThrow(/commission settlement/);
    expect(stripe.chargeOffSession).not.toHaveBeenCalled();
    expect(stripe.createTransfer).not.toHaveBeenCalled();
    await expect(service.update('brand-1', campaign.id, sampleCampaign({ status: 'active', payment: { model: 'commission' } }))).rejects.toThrow(/payout event/i);
  });

  it('rejects incomplete commission terms before persisting a campaign', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    await expect(service.create('brand-1', sampleCampaign({ status: 'active', payment: { model: 'commission' } }))).rejects.toThrow(/payout event/i);
    expect(repository.rows).toHaveLength(0);
  });

  it('persists incomplete commission drafts and returns them in the brand campaign list', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        name: 'Draft commission campaign',
        status: 'draft',
        payment: { model: 'commission' },
      }),
    );

    expect(campaign).toEqual(
      expect.objectContaining({
        name: 'Draft commission campaign',
        status: 'draft',
        payment: { model: 'commission' },
      }),
    );
    await expect(service.list('brand-1')).resolves.toEqual({
      campaigns: [expect.objectContaining({ id: campaign.id })],
    });
  });

  it('uses a calendar month from the supplied start for a new draft', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft('brand-1', {
      name: 'A',
      startDate: '2028-01-31',
      status: 'draft',
    });
    expect(campaign.endDate).toBe('2028-02-29');
  });

  it('saves and lists a name-only draft through the draft-only path', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    const campaign = await service.saveDraft('brand-1', {
      name: 'A',
    } as UpsertCampaignDto);

    expect(campaign).toEqual(
      expect.objectContaining({
        name: 'A',
        status: 'draft',
        campaignType: 'experience',
        contentTypes: ['tiktok'],
        brief: '',
        deliverables: '',
        payment: { model: 'flat_rate' },
        postToMarketplace: false,
      }),
    );
    expect(marketplaceSync.syncFromCampaign).not.toHaveBeenCalled();
    expect(
      publicationNotifier.notifyCreatorsOfPublishedCampaign,
    ).not.toHaveBeenCalled();
    await expect(service.list('brand-1')).resolves.toEqual({
      campaigns: [
        expect.objectContaining({ id: campaign.id, name: 'A' }),
      ],
    });
  });

  it('rejects draft saves through the publish create path', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    await expect(
      service.create('brand-1', {
        name: 'A',
        status: 'draft',
      } as UpsertCampaignDto),
    ).rejects.toThrow('Draft campaigns must be saved through the draft endpoint');
  });

  it('updates an existing draft through the draft-only path', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft('brand-1', {
      name: 'A',
    } as UpsertCampaignDto);

    const updated = await service.updateDraft('brand-1', campaign.id, {
      name: 'B',
    } as UpsertCampaignDto);

    expect(updated).toEqual(
      expect.objectContaining({
        id: campaign.id,
        name: 'B',
        status: 'draft',
      }),
    );
    expect(marketplaceSync.syncFromCampaign).not.toHaveBeenCalled();
    expect(
      publicationNotifier.notifyCreatorsOfPublishedCampaign,
    ).not.toHaveBeenCalled();
  });

  it('lists campaigns for a brand', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    await service.saveDraft('brand-1', sampleCampaign({ name: 'Summer UGC' }));

    await expect(service.list('brand-1')).resolves.toEqual({
      campaigns: [
        expect.objectContaining({
          name: 'Summer UGC',
          status: 'draft',
        }),
      ],
    });
  });

  it('saves draft campaigns even when incomplete date values would fail publish validation', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        name: 'Date draft',
        status: 'draft',
        startDate: '2026-08-01',
        endDate: '2026-07-01',
      }),
    );

    expect(campaign).toEqual(
      expect.objectContaining({
        name: 'Date draft',
        status: 'draft',
        startDate: '2026-08-01',
        endDate: '2026-07-01',
      }),
    );
    await expect(service.list('brand-1')).resolves.toEqual({
      campaigns: [
        expect.objectContaining({ id: campaign.id, name: 'Date draft' }),
      ],
    });
  });

  it('rejects invalid date ranges when publishing', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    await expect(
      service.create(
        'brand-1',
        sampleCampaign({
          status: 'active',
          postToMarketplace: true,
          startDate: '2026-08-01',
          endDate: '2026-07-01',
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('emails matched creators when a marketplace campaign is created as active', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const listing = { id: 'listing-1', brandName: 'Acme' };
    marketplaceSync.syncFromCampaign.mockResolvedValueOnce(listing);

    const campaign = await service.create(
      'brand-1',
      sampleCampaign({ status: 'active', postToMarketplace: true }),
    );

    expect(marketplaceSync.syncFromCampaign).toHaveBeenCalledWith(
      'brand-1',
      campaign,
    );
    expect(
      publicationNotifier.notifyCreatorsOfPublishedCampaign,
    ).toHaveBeenCalledWith(campaign, listing);
  });

  it('emails matched creators once when a draft is first published', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const listing = { id: 'listing-1', brandName: 'Acme' };
    const draft = await service.saveDraft('brand-1', sampleCampaign());
    marketplaceSync.syncFromCampaign.mockResolvedValue(listing);

    const published = await service.update(
      'brand-1',
      draft.id,
      sampleCampaign({ status: 'active', postToMarketplace: true }),
    );
    await service.update(
      'brand-1',
      published.id,
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        brief: 'Updated active brief',
      }),
    );

    expect(
      publicationNotifier.notifyCreatorsOfPublishedCampaign,
    ).toHaveBeenCalledTimes(1);
    expect(
      publicationNotifier.notifyCreatorsOfPublishedCampaign,
    ).toHaveBeenCalledWith(published, listing);
  });

  it('normalizes sparse draft campaign input before saving', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    const campaign = await service.saveDraft('brand-1', {
      status: 'draft',
      payment: { model: 'milestone', milestones: [] },
    } as UpsertCampaignDto);

    expect(campaign).toEqual(
      expect.objectContaining({
        name: 'Untitled campaign',
        status: 'draft',
        campaignType: 'experience',
        contentTypes: ['tiktok'],
        brief: '',
        deliverables: '',
        payment: { model: 'milestone', milestones: [] },
        postToMarketplace: false,
      }),
    );
    expect(campaign.requirements).toEqual({
      niches: [],
      minFollowersRange: '',
      location: '',
      platforms: [],
    });
  });

  it('keeps existing values when updating a draft with partial input', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        name: 'Original draft',
        payment: { model: 'flat_rate', flatRateCents: 25_000 },
      }),
    );

    const updated = await service.updateDraft('brand-1', campaign.id, {
      status: 'draft',
      payment: { model: 'milestone', milestones: [] },
    } as UpsertCampaignDto);

    expect(updated).toEqual(
      expect.objectContaining({
        name: 'Original draft',
        status: 'draft',
        payment: { model: 'milestone', milestones: [] },
      }),
    );
  });

  it('records a published version on first publish and again when terms change after accept', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const draft = await service.saveDraft('brand-1', sampleCampaign());
    expect(repository.revisions).toHaveLength(0);

    const published = await service.update(
      'brand-1',
      draft.id,
      sampleCampaign({ status: 'active', postToMarketplace: true }),
    );
    expect(repository.revisions).toHaveLength(1);
    expect(published.currentRevisionId).toBe(repository.revisions[0]?.id);
    expect(
      marketplaceSync.notifyPendingApplicantsOfPublishedChange,
    ).not.toHaveBeenCalled();

    repository.acceptedCreatorCampaignIds.add(published.id);
    invites.listOpenInviteCreatorIds.mockResolvedValue(['creator-pending']);
    const updated = await service.update(
      'brand-1',
      published.id,
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        brief: 'Updated brief for new applicants',
        endDate: '2026-08-01',
        exampleVideoLinks: [],
      }),
    );
    expect(updated.brief).toBe('Updated brief for new applicants');
    expect(repository.revisions).toHaveLength(2);
    expect(repository.revisions[0]?.terms.brief).not.toBe(
      repository.revisions[1]?.terms.brief,
    );
    expect(
      marketplaceSync.notifyPendingApplicantsOfPublishedChange,
    ).toHaveBeenCalledTimes(1);
    expect(inbox.notifySelf).toHaveBeenCalledWith(
      'creator-pending',
      expect.objectContaining({
        type: 'campaign_update',
        campaignId: published.id,
        audience: 'creator',
      }),
    );
  });

  it('restores an older published version as a new current version', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const published = await service.create(
      'brand-1',
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        brief: 'Version one brief',
      }),
    );
    const first = repository.revisions[0];
    expect(first).toBeDefined();

    await service.update(
      'brand-1',
      published.id,
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        brief: 'Version two brief',
      }),
    );
    expect(repository.revisions).toHaveLength(2);

    const restored = await service.restoreRevision(
      'brand-1',
      published.id,
      first!.id,
    );
    expect(restored.brief).toBe('Version one brief');
    expect(repository.revisions).toHaveLength(3);
    expect(repository.revisions.at(-1)?.terms.brief).toBe('Version one brief');
  });

  it('creates a new current version when campaign terms change after acceptance', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.create(
      'brand-1',
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        startDate: '2026-07-01',
        endDate: '2026-08-15',
        deliverables: '1 video',
        payment: { model: 'flat_rate', flatRateCents: 50_000 },
      }),
    );
    const acceptedVersion = repository.revisions[0];
    repository.acceptedCreatorCampaignIds.add(campaign.id);

    const updated = await service.update(
      'brand-1',
      campaign.id,
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        startDate: '2026-07-15',
        endDate: '2026-09-01',
        deliverables: '2 videos and usage rights',
        payment: { model: 'flat_rate', flatRateCents: 75_000 },
      }),
    );
    expect(updated.startDate).toBe('2026-07-15');
    expect(updated.endDate).toBe('2026-09-01');
    expect(updated.deliverables).toBe('2 videos and usage rights');
    expect(updated.payment.flatRateCents).toBe(75_000);
    expect(repository.revisions).toHaveLength(2);
    expect(acceptedVersion?.terms.startDate).toBe('2026-07-01');
    expect(acceptedVersion?.terms.endDate).toBe('2026-08-15');
    expect(acceptedVersion?.terms.deliverables).toBe('1 video');
    expect(acceptedVersion?.terms.payment.flatRateCents).toBe(50_000);
    expect(repository.revisions.at(-1)?.terms.startDate).toBe('2026-07-15');
    expect(repository.revisions.at(-1)?.terms.endDate).toBe('2026-09-01');
    expect(repository.revisions.at(-1)?.terms.deliverables).toBe(
      '2 videos and usage rights',
    );
    expect(repository.revisions.at(-1)?.terms.payment.flatRateCents).toBe(
      75_000,
    );
    expect(updated.currentRevisionId).toBe(repository.revisions.at(-1)?.id);
  });

  it('allows creator capacity changes after acceptance when capacity covers accepted creators', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        creatorCapacity: 5,
      }),
    );
    repository.acceptedCreatorCounts.set(campaign.id, 3);

    const increased = await service.update(
      'brand-1',
      campaign.id,
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        creatorCapacity: 10,
      }),
    );
    expect(increased.creatorCapacity).toBe(10);

    const reduced = await service.update(
      'brand-1',
      campaign.id,
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        creatorCapacity: 3,
      }),
    );
    expect(reduced.creatorCapacity).toBe(3);
  });

  it('rejects reducing creator capacity below accepted creators', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        creatorCapacity: 5,
      }),
    );
    repository.acceptedCreatorCounts.set(campaign.id, 3);

    await expect(
      service.update(
        'brand-1',
        campaign.id,
        sampleCampaign({
          status: 'active',
          postToMarketplace: true,
          creatorCapacity: 2,
        }),
      ),
    ).rejects.toThrow('Creator capacity cannot be lower than accepted creators');
  });

  it('rejects sparse active campaign creation', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    await expect(
      service.create('brand-1', {
        status: 'active',
      } as UpsertCampaignDto),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('prevents creators from managing campaigns', async () => {
    repository.user = { id: 'creator-1', role: 'creator' };

    await expect(service.list('creator-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('returns not found for missing campaigns', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    await expect(service.get('brand-1', 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('uploads a campaign file and keeps metadata on the campaign', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft('brand-1', sampleCampaign());

    const meta = await service.uploadFile('brand-1', campaign.id, {
      buffer: Buffer.from('hello'),
      originalname: 'brief.pdf',
      mimetype: 'application/pdf',
      size: 5,
    });

    expect(meta).toEqual(
      expect.objectContaining({
        name: 'brief.pdf',
        sizeLabel: '5 B',
      }),
    );
    await expect(service.get('brand-1', campaign.id)).resolves.toEqual(
      expect.objectContaining({
        files: [expect.objectContaining({ name: 'brief.pdf' })],
      }),
    );
  });

  it('allows file upload and deletion after a creator is accepted', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.create(
      'brand-1',
      sampleCampaign({ status: 'active', postToMarketplace: true }),
    );
    repository.acceptedCreatorCampaignIds.add(campaign.id);

    const meta = await service.uploadFile('brand-1', campaign.id, {
      buffer: Buffer.from('hello'),
      originalname: 'brief.pdf',
      mimetype: 'application/pdf',
      size: 5,
    });

    expect(meta.name).toBe('brief.pdf');
    await expect(
      service.deleteFile('brand-1', campaign.id, meta.id),
    ).resolves.toEqual({ deleted: true });
  });

  it('rejects oversized uploads', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft('brand-1', sampleCampaign());

    await expect(
      service.uploadFile('brand-1', campaign.id, {
        buffer: Buffer.alloc(10),
        originalname: 'big.bin',
        mimetype: 'application/pdf',
        size: 26 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('temporarily skips platform fee when activating a campaign', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.create(
      'brand-1',
      sampleCampaign({
        status: 'active',
        postToMarketplace: true,
        payment: { model: 'flat_rate', flatRateCents: 100_000 },
      }),
    );

    expect(campaign.status).toBe('active');
    expect(stripe.chargeOffSession).not.toHaveBeenCalled();
    expect(repository.fees.has(campaign.id)).toBe(false);
    expect(billing.recordPlatformFeeInvoice).not.toHaveBeenCalled();
  });

  it('does not collect a platform fee when saving a draft with marketplace enabled', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    billing.resolveChargeContext.mockResolvedValue(null);

    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        status: 'draft',
        postToMarketplace: true,
        payment: { model: 'flat_rate', flatRateCents: 100_000 },
      }),
    );

    expect(campaign.status).toBe('draft');
    expect(campaign.postToMarketplace).toBe(true);
    expect(stripe.chargeOffSession).not.toHaveBeenCalled();
    expect(repository.fees.has(campaign.id)).toBe(false);
  });

  it('preserves creator disclosure visibility on campaign save', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };

    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({ creatorDisclosureEnabled: true }),
    );

    expect(campaign.creatorDisclosureEnabled).toBe(true);
  });

  it('allows activate without a default card while platform fee is disabled', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    billing.resolveChargeContext.mockResolvedValue(null);

    const campaign = await service.create(
      'brand-1',
      sampleCampaign({
        status: 'active',
        payment: { model: 'flat_rate', flatRateCents: 50_000 },
      }),
    );

    expect(campaign.status).toBe('active');
    expect(stripe.chargeOffSession).not.toHaveBeenCalled();
  });

  it('does not substitute current campaign pay when accepted terms are missing', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft('brand-1', sampleCampaign({
      payment: { model: 'flat_rate', flatRateCents: 8000 },
    }));
    invites.listCampaignInvites.mockResolvedValue([{
      id: 'invite-1', campaignId: campaign.id, creatorId: 'creator-9',
      external: false, status: 'accepted',
    }]);
    repository.approvedContentSubmissions.add(`${campaign.id}:creator-9`);
    await expect(service.payCreator('brand-1', campaign.id, {
      creatorUserId: 'creator-9',
    })).rejects.toThrow(/No payable amount/);
    expect(stripe.chargeOffSession).not.toHaveBeenCalled();
    expect(stripe.createTransfer).not.toHaveBeenCalled();
  });

  it('charges the brand and transfers to a ready creator', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        payment: { model: 'flat_rate', flatRateCents: 80_000 },
      }),
    );
    invites.listCampaignInvites.mockResolvedValue([
      {
        id: 'invite-1',
        campaignId: campaign.id,
        creatorId: 'creator-9',
        external: false,
        status: 'accepted',
        acceptedPayoutCents: 4000,
      },
    ]);
    repository.approvedContentSubmissions.add(`${campaign.id}:creator-9`);

    await expect(service.payCreator('brand-1', campaign.id, {
      creatorUserId: 'creator-9', amountCents: 80000,
    })).rejects.toThrow(/accepted campaign terms/);
    expect(stripe.chargeOffSession).not.toHaveBeenCalled();
    const payout = await service.payCreator('brand-1', campaign.id, {
      creatorUserId: 'creator-9',
    });

    expect(payout.status).toBe('transferred');
    expect(payout.amountCents).toBe(4000);
    await service.payCreator('brand-1', campaign.id, { creatorUserId: 'creator-9' });
    expect(stripe.createTransfer).toHaveBeenCalledTimes(1);
    expect(stripe.chargeOffSession).toHaveBeenCalledTimes(1);
    expect(stripe.createTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 4000,
        destinationAccountId: 'acct_local_creator',
        sourceTransaction: 'ch_local_1',
      }),
    );
    expect(billing.recordPlatformFeeInvoice).not.toHaveBeenCalled();
  });

  it('blocks payouts until the brand approves submitted creator content', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft(
      'brand-1',
      sampleCampaign({
        payment: { model: 'flat_rate', flatRateCents: 80_000 },
      }),
    );
    invites.listCampaignInvites.mockResolvedValue([
      {
        id: 'invite-1',
        campaignId: campaign.id,
        creatorId: 'creator-9',
        external: false,
        status: 'accepted',
        acceptedPayoutCents: 4000,
      },
    ]);

    await expect(
      service.payCreator('brand-1', campaign.id, {
        creatorUserId: 'creator-9',
      }),
    ).rejects.toThrow('Approve a submitted draft before paying this creator');
    expect(stripe.chargeOffSession).not.toHaveBeenCalled();
    expect(stripe.createTransfer).not.toHaveBeenCalled();
  });

  it('blocks payouts until the creator accepts the campaign invite', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    const campaign = await service.saveDraft('brand-1', sampleCampaign());
    invites.listCampaignInvites.mockResolvedValue([
      {
        id: 'invite-1',
        campaignId: campaign.id,
        creatorId: 'creator-9',
        external: false,
        status: 'sent',
      },
    ]);

    await expect(
      service.payCreator('brand-1', campaign.id, {
        creatorUserId: 'creator-9',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('blocks payouts when the creator is not Connect-ready', async () => {
    repository.user = { id: 'brand-1', role: 'brand' };
    connect.getCreatorPayoutReadiness.mockResolvedValue({
      ready: false,
      accountId: null,
      reason: 'Creator must finish Stripe payout setup',
    });
    const campaign = await service.saveDraft('brand-1', sampleCampaign());
    invites.listCampaignInvites.mockResolvedValue([
      {
        id: 'invite-1',
        campaignId: campaign.id,
        creatorId: 'creator-9',
        external: false,
        status: 'accepted',
        acceptedPayoutCents: 4000,
      },
    ]);
    repository.approvedContentSubmissions.add(`${campaign.id}:creator-9`);

    await expect(
      service.payCreator('brand-1', campaign.id, {
        creatorUserId: 'creator-9',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

function sampleCampaign(
  overrides: Partial<UpsertCampaignDto> = {},
): UpsertCampaignDto {
  return {
    name: 'Untitled campaign',
    campaignType: 'experience',
    contentTypes: ['tiktok'],
    status: 'draft',
    startDate: '2026-07-01',
    endDate: '2026-08-01',
    brief: 'Brief',
    deliverables: '1 video',
    exampleVideoLinks: [],
    requirements: {
      niches: ['Fitness'],
      minFollowersRange: '5k+',
      location: 'US',
      platforms: ['TikTok'],
    },
    files: [],
    payment: {
      model: 'flat_rate',
      flatRateCents: 25000,
    },
    requiredTasks: [],
    creatorBenefits: {
      productsKept: false,
      bonusEligibility: false,
      creatorPoolEligibility: false,
      foundingCreatorRecognition: false,
      portfolioUse: false,
      priorityFutureCampaigns: false,
      brandOpportunityAccess: false,
      customBenefits: [],
    },
    contentRights: DEFAULT_CONTENT_RIGHTS,
    productsProvided: [],
    creatorDisclosureEnabled: false,
    postToMarketplace: false,
    ...overrides,
  };
}
