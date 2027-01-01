import { EMPTY_CREATOR_BENEFITS } from "@/lib/brand-campaigns/types";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrandCampaign } from "@/lib/brand-campaigns/types";

const updateCampaign = vi.fn();
const updateDraftCampaign = vi.fn();
const authenticatedRequest = vi.fn().mockResolvedValue({ payouts: [] });

let activeCampaign: BrandCampaign;

function buildCampaign(
  overrides: Partial<BrandCampaign> = {},
): BrandCampaign {
  return {
    id: "campaign-1",
    name: "Summer Drop",
    campaignType: "experience",
    contentTypes: ["tiktok"],
    status: "active",
    startDate: "2026-07-01",
    endDate: "2026-08-01",
    brief: "Brief",
    deliverables: "1 video",
    exampleVideoLinks: [],
    requirements: {
      niches: ["Fitness"],
      minFollowersRange: "10k+",
      location: "Remote",
      platforms: ["TikTok"],
    },
    files: [],
    requiredTasks: [],
    creatorBenefits: { ...EMPTY_CREATOR_BENEFITS },
    productsProvided: [],
    payment: { model: "flat_rate", flatRateCents: 50000 },
    postToMarketplace: true,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "campaign-1" }),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
  }: {
    children: React.ReactNode;
    href: string;
  }) => <a href={href}>{children}</a>,
}));

vi.mock("@/context/AuthProvider", () => ({
  useAuth: () => ({
    session: {
      user: { fullName: "Northwind Apparel", role: "brand" },
    },
    authenticatedRequest,
    authenticatedBinaryRequest: vi.fn(),
  }),
}));

vi.mock("@/lib/brand-campaigns/storage", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/brand-campaigns/storage")
  >("@/lib/brand-campaigns/storage");
  return {
    ...actual,
    useBrandCampaigns: () => ({
      data: { campaigns: [activeCampaign] },
      ready: true,
      error: "",
      updateCampaign,
      updateDraftCampaign,
      reload: vi.fn(),
      createCampaign: vi.fn(),
      uploadCampaignFile: vi.fn().mockResolvedValue({
        id: "file-1",
        name: "brief.pdf",
        sizeLabel: "1 KB",
      }),
      deleteCampaignFile: vi.fn(),
    }),
  };
});

vi.mock("@/lib/invites/storage", () => ({
  useInvites: () => ({
    data: { invites: campaignInvites },
    ready: true,
    reload: vi.fn(),
  }),
  getInvitesForCampaign: () => campaignInvites,
}));

vi.mock("./InviteCreatorDrawer", () => ({
  InviteCreatorDrawer: () => null,
}));

type TestInvite = {
  id: string;
  campaignId: string;
  creatorId?: string;
  acceptedPayoutCents?: number;
  acceptedCommission?: boolean;
  creatorName: string;
  external: boolean;
  status: "sent" | "accepted" | "declined";
};

let campaignInvites: TestInvite[] = [];

describe("CampaignDetailContent lifecycle buttons", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 1, 12));
    updateCampaign.mockReset();
    updateCampaign.mockResolvedValue(undefined);
    updateDraftCampaign.mockReset();
    updateDraftCampaign.mockResolvedValue(undefined);
    authenticatedRequest.mockReset();
    authenticatedRequest.mockImplementation(async (url: string) => {
      if (String(url).includes("/revisions")) return { revisions: [] };
      return { payouts: [] };
    });
    activeCampaign = buildCampaign();
    campaignInvites = [];
  });

  it("pauses an active marketplace campaign", async () => {
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    await user.click(screen.getByRole("button", { name: "Pause" }));

    await waitFor(() => {
      expect(updateCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({
          status: "paused",
          postToMarketplace: true,
        }),
      );
    });
  });

  it("resumes a paused campaign", async () => {
    activeCampaign = buildCampaign({ status: "paused" });
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Pause" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Resume" }));

    await waitFor(() => {
      expect(updateCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({ status: "active" }),
      );
    });
  });

  it("marks a campaign complete and can unpublish", async () => {
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    await user.click(screen.getByRole("button", { name: "Mark complete" }));
    await waitFor(() => {
      expect(updateCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({ status: "completed" }),
      );
    });

    updateCampaign.mockClear();
    await user.click(screen.getByRole("button", { name: "Unpublish" }));
    await waitFor(() => {
      expect(updateCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({ postToMarketplace: false }),
      );
    });
  });

  it("saves full campaign edits as a new version after a creator accepts", async () => {
    activeCampaign = buildCampaign({
      status: "active",
      startDate: "2026-07-01",
      endDate: "2026-08-01",
      creatorCapacity: 5,
      exampleVideoLinks: ["https://example.com/original"],
      payment: { model: "flat_rate", flatRateCents: 50000 },
    });
    campaignInvites = [
      {
        id: "invite-1",
        campaignId: "campaign-1",
        creatorId: "creator-1",
        creatorName: "Alex Creator",
        external: false,
        status: "accepted",
      },
    ];
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Save as new version" }),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByText(/Saving creates a new published version/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Pause" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Unpublish" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Limited campaign updates")).not.toBeInTheDocument();
    expect(screen.getByTestId("campaign-flat-amount-input")).toBeInTheDocument();
    expect(screen.getByTestId("campaign-deliverables-textarea")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("campaign-start-date-input"), {
      target: { value: "2026-12-15" },
    });
    await user.clear(screen.getByTestId("campaign-deliverables-textarea"));
    await user.type(
      screen.getByTestId("campaign-deliverables-textarea"),
      "2 videos and usage rights",
    );
    await user.clear(screen.getByTestId("campaign-flat-amount-input"));
    await user.type(screen.getByTestId("campaign-flat-amount-input"), "750.00");
    await user.clear(screen.getByTestId("campaign-creator-capacity-input"));
    await user.type(screen.getByTestId("campaign-creator-capacity-input"), "7");
    await user.click(screen.getByRole("button", { name: "Save as new version" }));

    await waitFor(() => {
      expect(updateCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({
          creatorCapacity: 7,
          startDate: "2026-12-15",
          endDate: "2027-01-15",
          deliverables: "2 videos and usage rights",
          exampleVideoLinks: ["https://example.com/original"],
          payment: expect.objectContaining({
            model: "flat_rate",
            flatRateCents: 75000,
          }),
        }),
      );
    });
  });

  it.each([false, true])("preserves draft marketplace visibility (%s) when publishing", async (postToMarketplace) => {
    activeCampaign = buildCampaign({
      status: "draft",
      postToMarketplace,
    });
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    await user.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(updateCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({
          status: "active",
          postToMarketplace,
        }),
      );
    });
  });

  it("publishes a draft campaign with hybrid payment components", async () => {
    activeCampaign = buildCampaign({
      status: "draft",
      postToMarketplace: true,
      payment: {
        model: "hybrid",
        flatRateCents: 4000,
        royaltyPercent: 0,
        hybrid: {
          base: {
            enabled: true,
            amountCents: 4000,
            currency: "USD",
            trigger: "content_published",
          },
          milestones: {
            enabled: false,
            metric: "views",
            payoutMethod: "highest_achieved",
            amountType: "bonus_in_addition_to_base",
            tiers: [],
          },
          affiliate: {
            enabled: false,
            commissionType: "percentage_of_sale",
            currency: "USD",
          },
          creatorPool: {
            enabled: true,
            poolAmountCents: 1000000,
            currency: "USD",
            campaignGoal: "Help ClothME welcome its first 10,000 qualified members.",
            distributionMethod: "impact_score",
            metrics: [
              { id: "metric-1", name: "Qualified ClothME members generated", weightPercent: 40 },
              { id: "metric-2", name: "Fit Profiles completed", weightPercent: 30 },
            ],
            settlementType: "campaign_end",
          },
        },
      },
    });
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    await user.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(updateCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({
          status: "active",
          postToMarketplace: true,
          payment: expect.objectContaining({
            model: "hybrid",
            hybrid: expect.objectContaining({
              base: expect.objectContaining({ enabled: true, amountCents: 4000 }),
              creatorPool: expect.objectContaining({
                enabled: true,
                poolAmountCents: 1000000,
              }),
            }),
          }),
        }),
      );
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("requires campaign base funding before publishing a funded draft", async () => {
    activeCampaign = buildCampaign({
      status: "draft",
      postToMarketplace: false,
      creatorCapacity: 3,
      payment: {
        model: "commission",
        flatRateCents: 0,
        royaltyPercent: 0,
        hybrid: {
          base: {
            enabled: true,
            amountCents: 10000,
            currency: "USD",
            trigger: "content_published",
          },
          affiliate: {
            enabled: true,
            commissionType: "percentage_of_sale",
            currency: "USD",
            fundingFlowVersion: 1,
            payoutHandler: "clothme",
            fundingSource: "brand",
          },
        },
      },
    });
    authenticatedRequest.mockImplementation(async (url: string) => {
      if (String(url).includes("/campaign-funding/")) {
        return {
          plan: { baseCents: 10000, slots: 3, depositCents: 30000 },
          fund: { state: "awaiting_deposit" },
          depositedCents: 0,
          releasedCents: 0,
          refundedCents: 0,
          heldCents: 0,
          unfilledSlotCents: 30000,
          obligations: [],
          operations: [],
        };
      }
      if (String(url).includes("/submissions")) return { items: [] };
      if (String(url).includes("/revisions")) return { revisions: [] };
      return { payouts: [] };
    });
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    expect(screen.queryByRole("button", { name: "Mark complete" })).toBeNull();
    const publishButton = await screen.findByRole("button", {
      name: "Fund before publish",
    });
    expect(publishButton).toBeDisabled();
    expect(
      screen.getByText(/Fund the base deposit before publishing/),
    ).toBeInTheDocument();

    await user.click(publishButton);

    expect(updateCampaign).not.toHaveBeenCalled();
  });

  it("saves edited draft fields", async () => {
    activeCampaign = buildCampaign({
      status: "draft",
      name: "Monthly Retainer",
      brief: "Old brief",
      postToMarketplace: true,
    });
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    const nameInput = await screen.findByDisplayValue("Monthly Retainer");
    await user.clear(nameInput);
    await user.type(nameInput, "Updated Retainer");

    await user.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => {
      expect(updateDraftCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({
          status: "draft",
          name: "Updated Retainer",
          brief: "Old brief",
        }),
      );
    });
    expect(updateCampaign).not.toHaveBeenCalled();
    expect(await screen.findByText("Draft saved")).toBeInTheDocument();
  });

  it("saves a draft with incomplete milestone amounts", async () => {
    activeCampaign = buildCampaign({
      status: "draft",
      payment: {
        model: "milestone",
        milestones: [
          {
            id: "m1",
            label: "Draft delivered",
            trigger: "First draft approved",
            amountCents: 0,
          },
        ],
      },
    });
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    await user.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => {
      expect(updateDraftCampaign).toHaveBeenCalledWith(
        "campaign-1",
        expect.objectContaining({
          status: "draft",
          payment: expect.objectContaining({
            model: "milestone",
            milestones: [],
          }),
        }),
      );
    });
    expect(
      screen.queryByText(/Add at least one milestone/i),
    ).not.toBeInTheDocument();
  });

  it("confirms payment only after approved creator content", async () => {
    campaignInvites = [
      {
        acceptedPayoutCents: 4000,
        id: "invite-1",
        campaignId: "campaign-1",
        creatorId: "creator-1",
        creatorName: "Alex Creator",
        external: false,
        status: "accepted",
      },
    ];
    authenticatedRequest.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path.includes("/payouts") && options?.method !== "POST") {
        return { payouts: [] };
      }
      if (path.includes("/submissions")) {
        return {
          items: [
            {
              id: "submission-1",
              campaignId: "campaign-1",
              creatorUserId: "creator-1",
              creatorName: "Alex Creator",
              deliverableLabel: "Draft",
              title: "Approved video",
              status: "approved",
              version: 1,
              originalName: "video.mp4",
              sizeLabel: "1 MB",
              contentType: "video/mp4",
              mediaKind: "video",
              submittedAt: "2026-09-22T00:00:00.000Z",
              reviewedAt: "2026-09-22T00:00:00.000Z",
              updatedAt: "2026-09-22T00:00:00.000Z",
            },
          ],
        };
      }
      if (path.includes("/pay-creator")) {
        return {
          id: "payout-1",
          creatorUserId: "creator-1",
          amountCents: 50000,
          status: "transferred",
        };
      }
      return { payouts: [] };
    });

    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    const user = userEvent.setup();
    render(<CampaignDetailContent />);

    expect(await screen.findByText("Alex Creator")).toBeInTheDocument();
    const payButton = await screen.findByRole("button", { name: "Pay creator" });
    await user.click(payButton);
    expect(screen.getByRole("dialog")).toHaveTextContent("$40.00");
    expect(
      screen.getByRole("dialog", { name: "Confirm creator payment" }),
    ).toBeInTheDocument();
    expect(authenticatedRequest).not.toHaveBeenCalledWith(
      "/api/campaigns/campaign-1/pay-creator",
      expect.anything(),
    );
    await user.click(screen.getByRole("button", { name: "Confirm payment" }));

    await waitFor(() => {
      expect(authenticatedRequest).toHaveBeenCalledWith(
        "/api/campaigns/campaign-1/pay-creator",
        expect.objectContaining({
          method: "POST",
          body: { creatorUserId: "creator-1", amountCents: 4000 },
        }),
      );
    });
    expect(updateCampaign).not.toHaveBeenCalled();
  });

  it("holds pay creator until accepted content is approved", async () => {
    campaignInvites = [
      {
        id: "invite-1",
        campaignId: "campaign-1",
        creatorId: "creator-1",
        creatorName: "Alex Creator",
        external: false,
        status: "accepted",
      },
    ];
    authenticatedRequest.mockImplementation(async (path: string) => {
      if (path.includes("/submissions")) {
        return { items: [] };
      }
      return { payouts: [] };
    });
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    render(<CampaignDetailContent />);

    expect(await screen.findByText("Alex Creator")).toBeInTheDocument();
    expect(screen.getByText("Awaiting approved content")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Pay creator" }),
    ).not.toBeInTheDocument();
  });

  it("hides pay creator until the invite is accepted", async () => {
    campaignInvites = [
      {
        id: "invite-1",
        campaignId: "campaign-1",
        creatorId: "creator-1",
        creatorName: "Alex Creator",
        external: false,
        status: "sent",
      },
    ];
    const { CampaignDetailContent } = await import("./CampaignDetailContent");
    render(<CampaignDetailContent />);

    expect(await screen.findByText("Alex Creator")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Pay creator" }),
    ).not.toBeInTheDocument();
  });
});
