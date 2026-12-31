import { workspaceWrite, workspaceFilter } from '../brand-workspaces/workspace-context';
import { campaignPayoutCents } from 'src/shared/platform-fee/platform-fee.util';
import { isAttributedCommissionPayment } from '../campaigns/commission-payment';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DrizzleAsyncProvider } from 'src/dbConfig/drizzle/drizzle.provider';
import * as schema from 'src/dbConfig/drizzle/schema';
import type {
  CampaignInviteRecord,
  CampaignAcceptanceSnapshotRecord,
  CreateCampaignInviteInput,
  CreateAcceptanceSnapshotInput,
  CreatePlatformBrandInviteInput,
  InviteStatus,
  InviteUser,
  InvitesRepository,
  PlatformBrandInviteRecord,
} from './invites.repository';

@Injectable()
export class PostgresInvitesRepository implements InvitesRepository {
  constructor(
    @Inject(DrizzleAsyncProvider)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  async getUser(userId: string): Promise<InviteUser | null> {
    const [user] = await this.db
      .select({
        id: schema.thesiUser.id,
        role: schema.thesiUser.role,
        email: schema.thesiUser.email,
        fullName: schema.thesiUser.fullName,
      })
      .from(schema.thesiUser)
      .where(eq(schema.thesiUser.id, userId))
      .limit(1);
    return user ?? null;
  }

  async findUserByEmail(email: string): Promise<InviteUser | null> {
    const [user] = await this.db
      .select({
        id: schema.thesiUser.id,
        role: schema.thesiUser.role,
        email: schema.thesiUser.email,
        fullName: schema.thesiUser.fullName,
      })
      .from(schema.thesiUser)
      .where(sql`lower(${schema.thesiUser.email}) = ${email.toLowerCase()}`)
      .limit(1);
    return user ?? null;
  }

  async findOwnedCampaign(brandUserId: string, campaignId: string) {
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidPattern.test(campaignId)) {
      return null;
    }

    const [row] = await this.db
      .select({
        id: schema.campaign.id,
        name: schema.campaign.name,
        payment: schema.campaign.payment,
        currentRevisionId: schema.campaign.currentRevisionId,
      })
      .from(schema.campaign)
      .where(
        and(
          and(workspaceFilter(schema.campaign), eq(schema.campaign.id, campaignId)),
          and(workspaceFilter(schema.campaign), eq(schema.campaign.ownerUserId, brandUserId)),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async listCampaignInvites(brandUserId: string, campaignId?: string) {
    const rows = await this.db
      .select({
        invite: schema.campaignInvite,
        payment: schema.campaignAcceptanceSnapshot.paymentSnapshot,
      })
      .from(schema.campaignInvite)
      .leftJoin(schema.campaignAcceptanceSnapshot, and(
        workspaceFilter(schema.campaignAcceptanceSnapshot),
        eq(schema.campaignAcceptanceSnapshot.brandUserId, schema.campaignInvite.brandUserId),
        sql`${schema.campaignAcceptanceSnapshot.campaignId}::text = ${schema.campaignInvite.campaignId}`,
        eq(schema.campaignAcceptanceSnapshot.creatorUserId, schema.campaignInvite.creatorUserId),
      ))
      .where(
        campaignId
          ? and(
              and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.brandUserId, brandUserId)),
              and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.campaignId, campaignId)),
            )
          : and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.brandUserId, brandUserId)),
      )
      .orderBy(desc(schema.campaignInvite.sentAt));
    return rows.map(({ invite, payment }) => {
      const record = this.toCampaignInvite(invite);
      if (invite.status !== 'accepted' || !payment) return record;
      return {
        ...record,
        acceptedCommission: isAttributedCommissionPayment(payment),
        acceptedPayoutCents: campaignPayoutCents(payment),
      };
    });
  }

  async findCampaignInviteByEmail(campaignId: string, creatorEmail: string) {
    const [row] = await this.db
      .select()
      .from(schema.campaignInvite)
      .where(
        and(
          and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.campaignId, campaignId)),
          sql`lower(${schema.campaignInvite.creatorEmail}) = ${creatorEmail.toLowerCase()}`,
        ),
      )
      .limit(1);
    return row ? this.toCampaignInvite(row) : null;
  }

  async findCampaignInviteForCreator(
    campaignId: string,
    creatorUserId: string,
    creatorEmail: string,
  ) {
    const [row] = await this.db
      .select()
      .from(schema.campaignInvite)
      .where(
        and(
          and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.campaignId, campaignId)),
          or(
            eq(schema.campaignInvite.creatorUserId, creatorUserId),
            sql`lower(${schema.campaignInvite.creatorEmail}) = ${creatorEmail.toLowerCase()}`,
          ),
        ),
      )
      .limit(1);
    return row ? this.toCampaignInvite(row) : null;
  }

  async createCampaignInvite(input: CreateCampaignInviteInput) {
    const [row] = await this.db
      .insert(schema.campaignInvite)
      .values({
        ...workspaceWrite(),
        campaignId: input.campaignId,
        brandUserId: input.brandUserId,
        campaignName: input.campaignName,
        brandName: input.brandName,
        creatorUserId: input.creatorUserId ?? null,
        creatorEmail: input.creatorEmail.trim().toLowerCase(),
        creatorName: input.creatorName.trim(),
        external: input.external,
        status: 'sent',
        sentRevisionId: input.sentRevisionId ?? null,
      })
      .returning();
    return this.toCampaignInvite(row);
  }

  async upsertAcceptedCampaignInvite(input: CreateCampaignInviteInput) {
    const existing = await this.findCampaignInviteByEmail(
      input.campaignId,
      input.creatorEmail,
    );
    if (existing) {
      const [row] = await this.db
        .update(schema.campaignInvite)
        .set({
          status: 'accepted',
          creatorUserId: input.creatorUserId ?? null,
          creatorName: input.creatorName.trim() || existing.creatorName,
          campaignName: input.campaignName,
          brandName: input.brandName,
          external: false,
        })
        .where(and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.id, existing.id)))
        .returning();
      if (!row) {
        throw new Error('Failed to update accepted campaign invite');
      }
      return this.toCampaignInvite(row);
    }

    const [row] = await this.db
      .insert(schema.campaignInvite)
      .values({
        ...workspaceWrite(),
        campaignId: input.campaignId,
        brandUserId: input.brandUserId,
        campaignName: input.campaignName,
        brandName: input.brandName,
        creatorUserId: input.creatorUserId ?? null,
        creatorEmail: input.creatorEmail.trim().toLowerCase(),
        creatorName: input.creatorName.trim(),
        external: false,
        status: 'accepted',
      })
      .returning();
    if (!row) {
      throw new Error('Failed to create accepted campaign invite');
    }
    return this.toCampaignInvite(row);
  }

  async updateCampaignInviteStatus(
    inviteId: string,
    status: Exclude<InviteStatus, 'sent'>,
  ) {
    const [row] = await this.db
      .update(schema.campaignInvite)
      .set({ status })
      .where(
        and(
          and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.id, inviteId)),
          eq(schema.campaignInvite.status, 'sent'),
        ),
      )
      .returning();
    return row ? this.toCampaignInvite(row) : null;
  }

  async createAcceptanceSnapshot(
    input: CreateAcceptanceSnapshotInput,
  ): Promise<void> {
    const [campaign] = await this.db
      .select()
      .from(schema.campaign)
      .where(
        and(
          and(workspaceFilter(schema.campaign), eq(schema.campaign.id, input.campaignId)),
          and(workspaceFilter(schema.campaign), eq(schema.campaign.ownerUserId, input.brandUserId)),
        ),
      )
      .limit(1);
    if (!campaign) return;

    await this.db
      .insert(schema.campaignAcceptanceSnapshot)
      .values({
        ...workspaceWrite(),
        campaignId: campaign.id,
        brandUserId: campaign.ownerUserId,
        creatorUserId: input.creatorUserId ?? null,
        creatorEmail: input.creatorEmail.trim().toLowerCase(),
        creatorName: input.creatorName.trim(),
        source: input.source,
        sourceId: input.sourceId,
        campaignName: campaign.name,
        campaignType: campaign.campaignType,
        contentTypes: campaign.contentTypes,
        startDate: campaign.startDate,
        endDate: campaign.endDate,
        brief: campaign.brief,
        deliverables: campaign.deliverables,
        paymentSnapshot: campaign.payment,
        creatorBenefitsSnapshot: campaign.creatorBenefits,
        productsProvidedSnapshot: campaign.productsProvided,
        contentRightsSnapshot: campaign.contentRights,
        requiredTasksSnapshot: campaign.requiredTasks,
        creatorCapacitySnapshot: campaign.creatorCapacity,
        revisionId: campaign.currentRevisionId,
        acceptedAt: input.acceptedAt ?? new Date(),
      })
      .onConflictDoNothing();
  }

  async getAcceptanceSnapshotForCreator(
    campaignId: string,
    creatorUserId: string,
    creatorEmail: string,
  ): Promise<CampaignAcceptanceSnapshotRecord | null> {
    const [row] = await this.db
      .select({
        snapshot: schema.campaignAcceptanceSnapshot,
        revisionVersion: schema.campaignRevision.version,
      })
      .from(schema.campaignAcceptanceSnapshot)
      .leftJoin(
        schema.campaignRevision,
        eq(
          schema.campaignRevision.id,
          schema.campaignAcceptanceSnapshot.revisionId,
        ),
      )
      .where(
        and(
          and(workspaceFilter(schema.campaignAcceptanceSnapshot), eq(schema.campaignAcceptanceSnapshot.campaignId, campaignId)),
          or(
            eq(schema.campaignAcceptanceSnapshot.creatorUserId, creatorUserId),
            sql`lower(${schema.campaignAcceptanceSnapshot.creatorEmail}) = ${creatorEmail.toLowerCase()}`,
          ),
        ),
      )
      .limit(1);
    return row ? this.toAcceptanceSnapshot(row.snapshot, row.revisionVersion) : null;
  }

  async listOpenInviteCreatorIds(campaignId: string): Promise<string[]> {
    const rows = await this.db
      .select({
        creatorUserId: schema.campaignInvite.creatorUserId,
      })
      .from(schema.campaignInvite)
      .where(
        and(
          workspaceFilter(schema.campaignInvite),
          eq(schema.campaignInvite.campaignId, campaignId),
          eq(schema.campaignInvite.status, 'sent'),
        ),
      );
    return rows
      .map((row) => row.creatorUserId)
      .filter((id): id is string => Boolean(id));
  }

  async setCampaignInviteNovuTransactionId(
    inviteId: string,
    transactionId: string,
  ) {
    await this.db
      .update(schema.campaignInvite)
      .set({ novuTransactionId: transactionId })
      .where(and(workspaceFilter(schema.campaignInvite), eq(schema.campaignInvite.id, inviteId)));
  }

  async listPlatformBrandInvites(invitedByUserId: string) {
    const rows = await this.db
      .select()
      .from(schema.platformBrandInvite)
      .where(eq(schema.platformBrandInvite.invitedByUserId, invitedByUserId))
      .orderBy(desc(schema.platformBrandInvite.sentAt));
    return rows.map((row) => this.toPlatformInvite(row));
  }

  async findPlatformBrandInviteByEmail(
    invitedByUserId: string,
    brandEmail: string,
  ) {
    const [row] = await this.db
      .select()
      .from(schema.platformBrandInvite)
      .where(
        and(
          eq(schema.platformBrandInvite.invitedByUserId, invitedByUserId),
          sql`lower(${schema.platformBrandInvite.brandEmail}) = ${brandEmail.toLowerCase()}`,
        ),
      )
      .limit(1);
    return row ? this.toPlatformInvite(row) : null;
  }

  async createPlatformBrandInvite(input: CreatePlatformBrandInviteInput) {
    const [row] = await this.db
      .insert(schema.platformBrandInvite)
      .values({
        invitedByUserId: input.invitedByUserId,
        brandName: input.brandName.trim(),
        brandEmail: input.brandEmail.trim().toLowerCase(),
        invitedByName: input.invitedByName.trim(),
        invitedByEmail: input.invitedByEmail.trim().toLowerCase(),
        message: input.message?.trim() || null,
        addToCrm: input.addToCrm,
        crmBrandId: input.crmBrandId ?? null,
        status: 'sent',
      })
      .returning();
    return this.toPlatformInvite(row);
  }

  async setPlatformBrandInviteNovuTransactionId(
    inviteId: string,
    transactionId: string,
  ) {
    await this.db
      .update(schema.platformBrandInvite)
      .set({ novuTransactionId: transactionId })
      .where(eq(schema.platformBrandInvite.id, inviteId));
  }

  private toCampaignInvite(row: typeof schema.campaignInvite.$inferSelect) {
    return {
      id: row.id,
      campaignId: row.campaignId,
      brandUserId: row.brandUserId,
      campaignName: row.campaignName,
      brandName: row.brandName,
      ...(row.creatorUserId ? { creatorId: row.creatorUserId } : {}),
      creatorEmail: row.creatorEmail,
      creatorName: row.creatorName,
      external: row.external,
      status: row.status as InviteStatus,
      sentAt: row.sentAt.toISOString(),
      ...(row.sentRevisionId ? { sentRevisionId: row.sentRevisionId } : {}),
    } satisfies CampaignInviteRecord;
  }

  private toPlatformInvite(row: typeof schema.platformBrandInvite.$inferSelect) {
    return {
      id: row.id,
      brandName: row.brandName,
      brandEmail: row.brandEmail,
      invitedBy: row.invitedByName,
      invitedByEmail: row.invitedByEmail,
      ...(row.message ? { message: row.message } : {}),
      addToCrm: row.addToCrm,
      ...(row.crmBrandId ? { crmBrandId: row.crmBrandId } : {}),
      status: row.status as InviteStatus,
      sentAt: row.sentAt.toISOString(),
    } satisfies PlatformBrandInviteRecord;
  }

  private toAcceptanceSnapshot(
    row: typeof schema.campaignAcceptanceSnapshot.$inferSelect,
    revisionVersion?: number | null,
  ) {
    return {
      id: row.id,
      campaignId: row.campaignId,
      brandUserId: row.brandUserId,
      ...(row.creatorUserId ? { creatorUserId: row.creatorUserId } : {}),
      creatorEmail: row.creatorEmail,
      creatorName: row.creatorName,
      source: row.source as CampaignAcceptanceSnapshotRecord['source'],
      sourceId: row.sourceId,
      campaignName: row.campaignName,
      campaignType: row.campaignType,
      contentTypes: row.contentTypes,
      startDate: row.startDate,
      endDate: row.endDate,
      brief: row.brief,
      deliverables: row.deliverables,
      paymentSnapshot: row.paymentSnapshot,
      creatorBenefitsSnapshot: row.creatorBenefitsSnapshot,
      productsProvidedSnapshot: row.productsProvidedSnapshot,
      contentRightsSnapshot: row.contentRightsSnapshot,
      requiredTasksSnapshot: row.requiredTasksSnapshot,
      ...(row.creatorCapacitySnapshot
        ? { creatorCapacitySnapshot: row.creatorCapacitySnapshot }
        : {}),
      ...(row.revisionId ? { revisionId: row.revisionId } : {}),
      ...(revisionVersion ? { revisionVersion } : {}),
      acceptedAt: row.acceptedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    } satisfies CampaignAcceptanceSnapshotRecord;
  }
}
