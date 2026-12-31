import { promotedProducts } from './promoted-products';
import { isDeepStrictEqual } from 'node:util';
import { workspaceContext, workspaceWrite, workspaceFilter } from '../brand-workspaces/workspace-context';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, max, or, sql, type SQL } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DrizzleAsyncProvider } from 'src/dbConfig/drizzle/drizzle.provider';
import * as schema from 'src/dbConfig/drizzle/schema';
import { toFileMeta } from './campaign-file.mapper';
import type { UpsertCampaignDto } from './dto/campaign.dto';
import { normalizeCreativeDirection } from './creative-direction';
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

@Injectable()
export class PostgresCampaignRepository implements CampaignRepository {
  constructor(
    @Inject(DrizzleAsyncProvider)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  async getUser(userId: string): Promise<CampaignUser | null> {
    const [user] = await this.db
      .select({
        id: schema.thesiUser.id,
        role: schema.thesiUser.role,
      })
      .from(schema.thesiUser)
      .where(eq(schema.thesiUser.id, userId))
      .limit(1);
    return user ?? null;
  }

  async listByOwner(ownerUserId: string): Promise<CampaignRecord[]> {
    const rows = await this.db
      .select()
      .from(schema.campaign)
      .where(and(this.campaignWorkspaceFilter(), eq(schema.campaign.ownerUserId, ownerUserId)))
      .orderBy(desc(schema.campaign.updatedAt));
    return Promise.all(rows.map((row) => this.mapCampaignWithFiles(row)));
  }

  async getByIdForOwner(
    ownerUserId: string,
    campaignId: string,
  ): Promise<CampaignRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.campaign)
      .where(
        and(
          and(this.campaignWorkspaceFilter(), eq(schema.campaign.id, campaignId)),
          and(this.campaignWorkspaceFilter(), eq(schema.campaign.ownerUserId, ownerUserId)),
        ),
      )
      .limit(1);
    return row ? this.mapCampaignWithFiles(row) : null;
  }

  async hasAcceptedCreator(campaignId: string): Promise<boolean> {
    const [acceptedInvite] = await this.db
      .select({ id: schema.campaignInvite.id })
      .from(schema.campaignInvite)
      .where(
        and(
          and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.campaignId, campaignId)),
          eq(schema.campaignInvite.status, 'accepted'),
        ),
      )
      .limit(1);
    if (acceptedInvite) return true;

    const [acceptedApplication] = await this.db
      .select({ id: schema.marketplaceApplication.id })
      .from(schema.marketplaceApplication)
      .innerJoin(
        schema.marketplaceListing,
        eq(
          schema.marketplaceApplication.listingId,
          schema.marketplaceListing.id,
        ),
      )
      .where(
        and(
          and(workspaceFilter(schema.marketplaceListing), eq(schema.marketplaceListing.campaignId, campaignId)),
          eq(schema.marketplaceApplication.status, 'accepted'),
        ),
      )
      .limit(1);

    return Boolean(acceptedApplication);
  }

  async countAcceptedCreators(campaignId: string): Promise<number> {
    const acceptedInvites = await this.db
      .select({
        creatorUserId: schema.campaignInvite.creatorUserId,
        creatorEmail: schema.campaignInvite.creatorEmail,
      })
      .from(schema.campaignInvite)
      .where(
        and(
          and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.campaignId, campaignId)),
          eq(schema.campaignInvite.status, 'accepted'),
        ),
      );
    const acceptedApplications = await this.db
      .select({
        creatorUserId: schema.marketplaceApplication.creatorUserId,
      })
      .from(schema.marketplaceApplication)
      .innerJoin(
        schema.marketplaceListing,
        eq(
          schema.marketplaceApplication.listingId,
          schema.marketplaceListing.id,
        ),
      )
      .where(
        and(
          and(workspaceFilter(schema.marketplaceListing), eq(schema.marketplaceListing.campaignId, campaignId)),
          eq(schema.marketplaceApplication.status, 'accepted'),
        ),
      );

    const creators = new Set<string>();
    for (const invite of acceptedInvites) {
      creators.add(
        invite.creatorUserId ?? `email:${invite.creatorEmail.toLowerCase()}`,
      );
    }
    for (const application of acceptedApplications) {
      creators.add(application.creatorUserId);
    }
    return creators.size;
  }

  async create(
    ownerUserId: string,
    input: UpsertCampaignDto,
  ): Promise<CampaignRecord> {
    const workspace = workspaceWrite();
    if (!workspace.workspaceId) {
      throw new BadRequestException('Choose a brand before saving campaigns.');
    }
    const [row] = await this.saveWithProductLink(ownerUserId, input, undefined, tx => tx
      .insert(schema.campaign)
      .values({
        ownerUserId,
        ...workspace,
        name: input.name,
        description: input.description?.trim() || null,
        campaignType: input.campaignType,
        contentTypes: input.contentTypes,
        status: input.status,
        startDate: input.startDate,
        endDate: input.endDate,
        brief: input.brief,
        deliverables: input.deliverables,
        creativeDirection: normalizeCreativeDirection(input.creativeDirection),
        exampleVideoLinks: normalizeExampleVideoLinks(input.exampleVideoLinks),
        requirements: input.requirements,
        files: [],
        payment: input.payment,
        requiredTasks: input.requiredTasks,
        creatorBenefits: input.creatorBenefits,
        contentRights: normalizeContentRights(input.contentRights),
        productsProvided: input.productsProvided,
        creatorCapacity: input.creatorCapacity,
        creatorDisclosureEnabled: input.creatorDisclosureEnabled ?? false,
        postToMarketplace: input.postToMarketplace,
      })
      .returning());
    return this.mapCampaignWithFiles(row);
  }

  async update(
    ownerUserId: string,
    campaignId: string,
    input: UpsertCampaignDto,
  ): Promise<CampaignRecord | null> {
    const [row] = await this.saveWithProductLink(ownerUserId, input, campaignId, tx => tx
      .update(schema.campaign)
      .set({
        ...workspaceWrite(),
        name: input.name,
        description: input.description?.trim() || null,
        campaignType: input.campaignType,
        contentTypes: input.contentTypes,
        status: input.status,
        startDate: input.startDate,
        endDate: input.endDate,
        brief: input.brief,
        deliverables: input.deliverables,
        creativeDirection: normalizeCreativeDirection(input.creativeDirection),
        exampleVideoLinks: normalizeExampleVideoLinks(input.exampleVideoLinks),
        requirements: input.requirements,
        // files are managed via /campaigns/:id/files — do not clobber
        payment: input.payment,
        requiredTasks: input.requiredTasks,
        creatorBenefits: input.creatorBenefits,
        contentRights: normalizeContentRights(input.contentRights),
        productsProvided: input.productsProvided,
        creatorCapacity: input.creatorCapacity,
        creatorDisclosureEnabled: input.creatorDisclosureEnabled ?? false,
        postToMarketplace: input.postToMarketplace,
        updatedAt: new Date(),
      })
      .where(
        and(
          and(this.campaignWorkspaceFilter(), eq(schema.campaign.id, campaignId)),
          and(this.campaignWorkspaceFilter(), eq(schema.campaign.ownerUserId, ownerUserId)),
        ),
      )
      .returning());
    return row ? this.mapCampaignWithFiles(row) : null;
  }

  private async saveWithProductLink(ownerUserId: string, input: UpsertCampaignDto, campaignId: string | undefined,
    write: (tx: Parameters<Parameters<NodePgDatabase<typeof schema>['transaction']>[0]>[0]) => Promise<(typeof schema.campaign.$inferSelect)[]>): Promise<(typeof schema.campaign.$inferSelect)[]> {
    return this.db.transaction(async tx => {
      let draft = true;
      if (campaignId) {
        const [current] = await tx.select().from(schema.campaign).where(and(eq(schema.campaign.id, campaignId), eq(schema.campaign.ownerUserId, ownerUserId), this.campaignWorkspaceFilter())).for('update');
        if (!current) return [];
        draft = current.status === 'draft';
        if (!draft && !isDeepStrictEqual(promotedProducts(current.payment), promotedProducts(input.payment))) {
          throw new BadRequestException('The promoted product is locked after publishing');
        }
        // A product campaign cannot return to draft to bypass its product lock.
        if (!draft && promotedProducts(current.payment).length && input.status === 'draft') throw new BadRequestException('Published product campaigns cannot return to draft');
      }
      for (const p of draft ? promotedProducts(input.payment) : []) {
        const active = await tx.execute(sql`SELECT l.id FROM thesi.merchant_brand_link l
          JOIN thesi.brand_workspace w ON w.id=l.workspace_id
          JOIN thesi.brand_workspace_member m ON m.workspace_id=w.id AND m.user_id=${ownerUserId}
          WHERE l.id=${p.linkId}::uuid AND l.vendor_id=${p.vendorId}::uuid AND l.merchant_brand_id=${p.brandId}::uuid
            AND l.workspace_id=${p.workspaceId}::uuid AND l.revoked_at IS NULL AND w.owner_user_id=${ownerUserId}
            AND w.status='active' AND m.role='owner' AND m.status='active' FOR SHARE OF l,w,m`);
        if (!active.rows.length) throw new BadRequestException('Merchant connection changed. Reload products.');
      }
      return write(tx);
    });
  }

  private campaignWorkspaceFilter(): SQL {
    const context = workspaceContext.getStore();
    if (!context) return sql`true`;
    const selected = eq(schema.campaign.workspaceId, context.workspaceId);
    return context.isDefault === false
      ? selected
      : or(selected, isNull(schema.campaign.workspaceId))!;
  }

  async createFile(input: CreateCampaignFileInput): Promise<CampaignFileRow> {
    const [row] = await this.db
      .insert(schema.campaignFile)
      .values({
        ...workspaceWrite(),
        campaignId: input.campaignId,
        ownerUserId: input.ownerUserId,
        originalName: input.originalName,
        sizeBytes: input.sizeBytes,
        contentType: input.contentType,
        storageProvider: input.storageProvider,
        storageKey: input.storageKey,
      })
      .returning();
    return mapFileRow(row);
  }

  async listFiles(campaignId: string): Promise<CampaignFileRow[]> {
    const rows = await this.db
      .select()
      .from(schema.campaignFile)
      .where(and(workspaceFilter(schema.campaignFile), eq(schema.campaignFile.campaignId, campaignId)))
      .orderBy(desc(schema.campaignFile.createdAt));
    return rows.map(mapFileRow);
  }

  async getFileForOwner(
    ownerUserId: string,
    campaignId: string,
    fileId: string,
  ): Promise<CampaignFileRow | null> {
    const [row] = await this.db
      .select()
      .from(schema.campaignFile)
      .where(
        and(
          and(workspaceFilter(schema.campaignFile), eq(schema.campaignFile.id, fileId)),
          and(workspaceFilter(schema.campaignFile), eq(schema.campaignFile.campaignId, campaignId)),
          and(workspaceFilter(schema.campaignFile), eq(schema.campaignFile.ownerUserId, ownerUserId)),
        ),
      )
      .limit(1);
    return row ? mapFileRow(row) : null;
  }

  async deleteFile(
    ownerUserId: string,
    campaignId: string,
    fileId: string,
  ): Promise<CampaignFileRow | null> {
    const [row] = await this.db
      .delete(schema.campaignFile)
      .where(
        and(
          and(workspaceFilter(schema.campaignFile), eq(schema.campaignFile.id, fileId)),
          and(workspaceFilter(schema.campaignFile), eq(schema.campaignFile.campaignId, campaignId)),
          and(workspaceFilter(schema.campaignFile), eq(schema.campaignFile.ownerUserId, ownerUserId)),
        ),
      )
      .returning();
    return row ? mapFileRow(row) : null;
  }

  async syncCampaignFilesJson(
    campaignId: string,
    files: CampaignFileMeta[],
  ): Promise<void> {
    await this.db
      .update(schema.campaign)
      .set({ files, updatedAt: new Date() })
      .where(and(workspaceFilter(schema.campaign), eq(schema.campaign.id, campaignId)));
  }

  async getPlatformFee(
    campaignId: string,
  ): Promise<CampaignPlatformFeeRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.campaignPlatformFee)
      .where(and(workspaceFilter(schema.campaignPlatformFee), eq(schema.campaignPlatformFee.campaignId, campaignId)))
      .limit(1);
    return row ? this.toPlatformFee(row) : null;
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
  }): Promise<CampaignPlatformFeeRecord> {
    const [row] = await this.db
      .insert(schema.campaignPlatformFee)
      .values({
        ...workspaceWrite(),
        campaignId: input.campaignId,
        brandUserId: input.brandUserId,
        payoutCents: input.payoutCents,
        feeCents: input.feeCents,
        currency: input.currency ?? 'usd',
        status: input.status,
        stripePaymentIntentId: input.stripePaymentIntentId ?? null,
        idempotencyKey: input.idempotencyKey,
      })
      .onConflictDoUpdate({
        target: schema.campaignPlatformFee.campaignId,
        set: {
          payoutCents: input.payoutCents,
          feeCents: input.feeCents,
          currency: input.currency ?? 'usd',
          status: input.status,
          stripePaymentIntentId: input.stripePaymentIntentId ?? null,
          idempotencyKey: input.idempotencyKey,
          updatedAt: new Date(),
        },
      })
      .returning();
    return this.toPlatformFee(row);
  }

  private toPlatformFee(
    row: typeof schema.campaignPlatformFee.$inferSelect,
  ): CampaignPlatformFeeRecord {
    return {
      id: row.id,
      campaignId: row.campaignId,
      brandUserId: row.brandUserId,
      payoutCents: row.payoutCents,
      feeCents: row.feeCents,
      currency: row.currency,
      status: row.status as CampaignPlatformFeeRecord['status'],
      ...(row.stripePaymentIntentId
        ? { stripePaymentIntentId: row.stripePaymentIntentId }
        : {}),
      idempotencyKey: row.idempotencyKey,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async getCreatorPayout(campaignId: string, creatorUserId: string) {
    const [row] = await this.db
      .select()
      .from(schema.creatorPayout)
      .where(
        and(
          and(workspaceFilter(schema.creatorPayout), eq(schema.creatorPayout.campaignId, campaignId)),
          eq(schema.creatorPayout.creatorUserId, creatorUserId),
        ),
      )
      .limit(1);
    return row ? this.toCreatorPayout(row) : null;
  }

  async listCreatorPayoutsForCampaign(campaignId: string) {
    const rows = await this.db
      .select()
      .from(schema.creatorPayout)
      .where(and(workspaceFilter(schema.creatorPayout), eq(schema.creatorPayout.campaignId, campaignId)))
      .orderBy(desc(schema.creatorPayout.createdAt));
    return rows.map((row) => this.toCreatorPayout(row));
  }

  async listCreatorPayoutsForCreator(creatorUserId: string) {
    const rows = await this.db
      .select()
      .from(schema.creatorPayout)
      .where(eq(schema.creatorPayout.creatorUserId, creatorUserId))
      .orderBy(desc(schema.creatorPayout.createdAt));
    return rows.map((row) => this.toCreatorPayout(row));
  }

  async hasApprovedContentSubmission(
    campaignId: string,
    creatorUserId: string,
  ) {
    const [row] = await this.db
      .select({ id: schema.campaignContentSubmission.id })
      .from(schema.campaignContentSubmission)
      .where(
        and(
          eq(schema.campaignContentSubmission.campaignId, campaignId),
          eq(schema.campaignContentSubmission.creatorUserId, creatorUserId),
          eq(schema.campaignContentSubmission.status, 'approved'),
        ),
      )
      .limit(1);
    return Boolean(row);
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
    const [row] = await this.db
      .insert(schema.creatorPayout)
      .values({
        ...workspaceWrite(),
        campaignId: input.campaignId,
        brandUserId: input.brandUserId,
        creatorUserId: input.creatorUserId,
        amountCents: input.amountCents,
        currency: input.currency ?? 'usd',
        status: input.status,
        stripePaymentIntentId: input.stripePaymentIntentId ?? null,
        stripeTransferId: input.stripeTransferId ?? null,
        stripeDestinationAccountId: input.stripeDestinationAccountId,
        idempotencyKey: input.idempotencyKey,
        failureReason: input.failureReason ?? null,
      })
      .onConflictDoUpdate({
        // A late failure must never overwrite a completed or reconciled payment.
        setWhere: sql`${schema.creatorPayout.status} = 'failed' OR
          (${schema.creatorPayout.status} = 'charged' AND ${schema.creatorPayout.stripePaymentIntentId} = ${input.stripePaymentIntentId ?? null})`,
        target: [
          schema.creatorPayout.campaignId,
          schema.creatorPayout.creatorUserId,
        ],
        set: {
          amountCents: input.amountCents,
          currency: input.currency ?? 'usd',
          status: input.status,
          stripePaymentIntentId: input.stripePaymentIntentId ?? null,
          stripeTransferId: input.stripeTransferId ?? null,
          stripeDestinationAccountId: input.stripeDestinationAccountId,
          idempotencyKey: input.idempotencyKey,
          failureReason: input.failureReason ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();
    if (!row) {
      const current = await this.getCreatorPayout(input.campaignId, input.creatorUserId);
      if (current) return current;
      throw new BadRequestException('Could not verify payment status.');
    }
    return this.toCreatorPayout(row);
  }

  private toCreatorPayout(
    row: typeof schema.creatorPayout.$inferSelect,
  ): CreatorPayoutRecord {
    return {
      id: row.id,
      campaignId: row.campaignId,
      brandUserId: row.brandUserId,
      creatorUserId: row.creatorUserId,
      amountCents: row.amountCents,
      currency: row.currency,
      status: row.status as CreatorPayoutRecord['status'],
      ...(row.stripePaymentIntentId
        ? { stripePaymentIntentId: row.stripePaymentIntentId }
        : {}),
      ...(row.stripeTransferId
        ? { stripeTransferId: row.stripeTransferId }
        : {}),
      stripeDestinationAccountId: row.stripeDestinationAccountId,
      idempotencyKey: row.idempotencyKey,
      ...(row.failureReason ? { failureReason: row.failureReason } : {}),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async mapCampaignWithFiles(
    row: typeof schema.campaign.$inferSelect,
  ): Promise<CampaignRecord> {
    const fileRows = await this.listFiles(row.id);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      campaignType: row.campaignType as CampaignRecord['campaignType'],
      contentTypes: normalizeContentTypes(row.contentTypes),
      status: row.status as CampaignRecord['status'],
      startDate: row.startDate,
      endDate: row.endDate,
      brief: row.brief,
      deliverables: row.deliverables,
      creativeDirection: normalizeCreativeDirection(row.creativeDirection),
      exampleVideoLinks: normalizeExampleVideoLinks(row.exampleVideoLinks),
      requirements: normalizeRequirements(row.requirements),
      files: fileRows.map(toFileMeta),
      payment: normalizePayment(row.payment),
      requiredTasks: normalizeRequiredTasks(row.requiredTasks),
      creatorBenefits: normalizeCreatorBenefits(row.creatorBenefits),
      contentRights: normalizeContentRights(row.contentRights),
      productsProvided: normalizeProductsProvided(row.productsProvided),
      ...(row.creatorCapacity ? { creatorCapacity: row.creatorCapacity } : {}),
      creatorDisclosureEnabled: row.creatorDisclosureEnabled,
      postToMarketplace: row.postToMarketplace,
      ...(row.currentRevisionId
        ? { currentRevisionId: row.currentRevisionId }
        : {}),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async getLatestRevision(
    campaignId: string,
  ): Promise<CampaignRevisionRecord | null> {
    const [row] = await this.db
      .select()
      .from(schema.campaignRevision)
      .where(
        and(
          workspaceFilter(schema.campaignRevision),
          eq(schema.campaignRevision.campaignId, campaignId),
        ),
      )
      .orderBy(desc(schema.campaignRevision.version))
      .limit(1);
    return row ? this.toRevision(row) : null;
  }

  async getRevisionForOwner(
    ownerUserId: string,
    campaignId: string,
    revisionId: string,
  ): Promise<CampaignRevisionRecord | null> {
    const campaign = await this.getByIdForOwner(ownerUserId, campaignId);
    if (!campaign) return null;
    const [row] = await this.db
      .select()
      .from(schema.campaignRevision)
      .where(
        and(
          workspaceFilter(schema.campaignRevision),
          eq(schema.campaignRevision.campaignId, campaignId),
          eq(schema.campaignRevision.id, revisionId),
        ),
      )
      .limit(1);
    return row ? this.toRevision(row) : null;
  }

  async insertRevision(input: {
    campaignId: string;
    createdByUserId: string;
    terms: CampaignRevisionRecord['terms'];
  }): Promise<CampaignRevisionRecord> {
    return this.db.transaction(async (tx) => {
      const [campaign] = await tx
        .select()
        .from(schema.campaign)
        .where(
          and(
            workspaceFilter(schema.campaign),
            eq(schema.campaign.id, input.campaignId),
          ),
        )
        .limit(1);
      if (!campaign) {
        throw new BadRequestException('Campaign not found');
      }
      const [latest] = await tx
        .select({ version: max(schema.campaignRevision.version) })
        .from(schema.campaignRevision)
        .where(eq(schema.campaignRevision.campaignId, input.campaignId));
      const version = (latest?.version ?? 0) + 1;
      const [row] = await tx
        .insert(schema.campaignRevision)
        .values({
          ...workspaceWrite(),
          workspaceId: campaign.workspaceId ?? workspaceWrite().workspaceId,
          campaignId: input.campaignId,
          version,
          terms: input.terms,
          createdByUserId: input.createdByUserId,
        })
        .returning();
      await tx
        .update(schema.campaign)
        .set({ currentRevisionId: row.id })
        .where(
          and(
            workspaceFilter(schema.campaign),
            eq(schema.campaign.id, input.campaignId),
          ),
        );
      return this.toRevision(row);
    });
  }

  async listRevisionsForOwner(
    ownerUserId: string,
    campaignId: string,
  ): Promise<CampaignRevisionListItem[]> {
    const campaign = await this.getByIdForOwner(ownerUserId, campaignId);
    if (!campaign) return [];

    const rows = await this.db
      .select()
      .from(schema.campaignRevision)
      .where(
        and(
          workspaceFilter(schema.campaignRevision),
          eq(schema.campaignRevision.campaignId, campaignId),
        ),
      )
      .orderBy(desc(schema.campaignRevision.version));

    const snapshots = await this.db
      .select({
        revisionId: schema.campaignAcceptanceSnapshot.revisionId,
        creatorName: schema.campaignAcceptanceSnapshot.creatorName,
        creatorEmail: schema.campaignAcceptanceSnapshot.creatorEmail,
        acceptedAt: schema.campaignAcceptanceSnapshot.acceptedAt,
      })
      .from(schema.campaignAcceptanceSnapshot)
      .where(
        and(
          workspaceFilter(schema.campaignAcceptanceSnapshot),
          eq(schema.campaignAcceptanceSnapshot.campaignId, campaignId),
        ),
      );

    const applications = await this.db
      .select({
        appliedRevisionId: schema.marketplaceApplication.appliedRevisionId,
        status: schema.marketplaceApplication.status,
      })
      .from(schema.marketplaceApplication)
      .innerJoin(
        schema.marketplaceListing,
        eq(
          schema.marketplaceApplication.listingId,
          schema.marketplaceListing.id,
        ),
      )
      .where(
        and(
          workspaceFilter(schema.marketplaceListing),
          eq(schema.marketplaceListing.campaignId, campaignId),
        ),
      );

    return rows.map((row) => {
      const applied = applications.filter(
        (application) => application.appliedRevisionId === row.id,
      );
      return {
        ...this.toRevision(row),
        isCurrent: row.id === campaign.currentRevisionId,
        appliedCount: applied.length,
        pendingCount: applied.filter(
          (application) => application.status === 'pending',
        ).length,
        acceptedCreators: snapshots
          .filter((snapshot) => snapshot.revisionId === row.id)
          .map((snapshot) => ({
            name: snapshot.creatorName,
            email: snapshot.creatorEmail,
            acceptedAt: snapshot.acceptedAt.toISOString(),
          })),
      };
    });
  }

  private toRevision(
    row: typeof schema.campaignRevision.$inferSelect,
  ): CampaignRevisionRecord {
    return {
      id: row.id,
      campaignId: row.campaignId,
      version: row.version,
      terms: {
        ...row.terms,
        creativeDirection: normalizeCreativeDirection(row.terms.creativeDirection),
      },
      createdByUserId: row.createdByUserId,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

function mapFileRow(
  row: typeof schema.campaignFile.$inferSelect,
): CampaignFileRow {
  return {
    id: row.id,
    campaignId: row.campaignId,
    ownerUserId: row.ownerUserId,
    originalName: row.originalName,
    sizeBytes: Number(row.sizeBytes),
    contentType: row.contentType,
    storageProvider: row.storageProvider as CampaignFileRow['storageProvider'],
    storageKey: row.storageKey,
    createdAt: row.createdAt.toISOString(),
  };
}

function normalizeRequirements(
  value: typeof schema.campaign.$inferSelect['requirements'],
): CampaignRecord['requirements'] {
  return {
    niches: Array.isArray(value?.niches) ? value.niches : [],
    minFollowersRange: value?.minFollowersRange ?? '',
    location: value?.location ?? '',
    platforms: Array.isArray(value?.platforms) ? value.platforms : [],
  };
}

function normalizeContentTypes(value: unknown): CampaignRecord['contentTypes'] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is CampaignRecord['contentTypes'][number] =>
    typeof item === 'string',
  );
}

function normalizeRequiredTasks(
  value: typeof schema.campaign.$inferSelect['requiredTasks'],
): CampaignRecord['requiredTasks'] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item.title === 'string')
    .map((item) => ({
      id: item.id || item.title,
      title: item.title,
      ...(item.description ? { description: item.description } : {}),
      required: item.required ?? true,
    }));
}

function normalizeCreatorBenefits(
  value: typeof schema.campaign.$inferSelect['creatorBenefits'],
): CampaignRecord['creatorBenefits'] {
  return {
    ...(value?.guaranteedPaymentCents !== undefined
      ? { guaranteedPaymentCents: value.guaranteedPaymentCents }
      : {}),
    productsKept: value?.productsKept ?? false,
    bonusEligibility: value?.bonusEligibility ?? false,
    creatorPoolEligibility: value?.creatorPoolEligibility ?? false,
    foundingCreatorRecognition: value?.foundingCreatorRecognition ?? false,
    portfolioUse: value?.portfolioUse ?? false,
    priorityFutureCampaigns: value?.priorityFutureCampaigns ?? false,
    brandOpportunityAccess: value?.brandOpportunityAccess ?? false,
    customBenefits: Array.isArray(value?.customBenefits)
      ? value.customBenefits
      : [],
  };
}

function normalizeContentRights(value: {
  organicUsage?: boolean;
  websiteAppUsage?: boolean;
  paidAdsUsage?: boolean;
  duration?: string;
  rawContentAccess?: boolean;
} | null | undefined): CampaignRecord['contentRights'] {
  return {
    organicUsage: value?.organicUsage ?? true,
    websiteAppUsage: value?.websiteAppUsage ?? false,
    paidAdsUsage: value?.paidAdsUsage ?? false,
    duration: value?.duration ?? '',
    rawContentAccess: value?.rawContentAccess ?? false,
  };
}

function normalizeProductsProvided(
  value: typeof schema.campaign.$inferSelect['productsProvided'],
): CampaignRecord['productsProvided'] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item.name === 'string')
    .map((item) => ({
      id: item.id || item.name,
      name: item.name,
      ...(item.quantity ? { quantity: item.quantity } : {}),
      creatorKeeps: item.creatorKeeps ?? true,
    }));
}

function normalizePayment(
  value: typeof schema.campaign.$inferSelect['payment'],
): CampaignRecord['payment'] {
  return {
    model: value?.model ?? 'flat_rate',
    ...(value?.flatRateCents !== undefined
      ? { flatRateCents: value.flatRateCents }
      : {}),
    ...(value?.milestoneStructure !== undefined
      ? { milestoneStructure: value.milestoneStructure }
      : {}),
    ...(value?.milestones ? { milestones: value.milestones } : {}),
    ...(value?.royaltyPercent !== undefined
      ? { royaltyPercent: value.royaltyPercent }
      : {}),
    ...(value?.promotedProduct ? { promotedProduct: value.promotedProduct } : {}),
        ...(value?.promotedProducts ? { promotedProducts: value.promotedProducts } : {}),
    ...(value?.hybrid !== undefined ? { hybrid: value.hybrid } : {}),
    ...(value?.notes ? { notes: value.notes } : {}),
  };
}

function normalizeExampleVideoLinks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}
