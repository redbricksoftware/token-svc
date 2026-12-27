import type { McpContext } from '@nestjs/mcp';
import {
  ConfigDraftKindENUM,
  ConfigDraftStatusENUM,
} from '../../config-drafts/dto/config-drafts.dto.js';
import type { ConfigDraft } from '../../config-drafts/entities/config-draft.entity.js';
import type { ConfigDraftSimulatorService } from '../../config-drafts/services/config-draft-simulator.service.js';
import type { ConfigDraftsService } from '../../config-drafts/services/config-drafts.service.js';
import { McpConfigStudioTools } from './mcp-config-studio.tools.js';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const DRAFT_ID = '01900000-0000-7000-8000-000000004001';

function makeDraft(overrides: Partial<ConfigDraft> = {}): ConfigDraft {
  return {
    id: DRAFT_ID,
    kind: ConfigDraftKindENUM.PLATFORM_SETUP,
    status: ConfigDraftStatusENUM.DRAFT,
    title: 'Launch Pricing',
    description: null,
    sourceSummary: 'SO-123',
    orgId: null,
    payload: {},
    appliedSummary: null,
    createdBy: 'actor-1',
    updatedBy: 'actor-1',
    appliedBy: null,
    appliedAt: null,
    discardedAt: null,
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function fakeCtx(actorId = 'apiKey:admin-1'): McpContext {
  return { request: { mcpPrincipal: { actorId } } } as unknown as McpContext;
}

describe('McpConfigStudioTools', () => {
  const drafts = {
    listDrafts: jest.fn(),
    getDraftById: jest.fn(),
    createDraft: jest.fn(),
    updateDraft: jest.fn(),
    computeDiff: jest.fn(),
    discardDraft: jest.fn(),
    applyDraft: jest.fn(),
  };
  const simulator = { simulate: jest.fn() };
  let tools: McpConfigStudioTools;

  beforeEach(() => {
    jest.clearAllMocks();
    drafts.listDrafts.mockResolvedValue([makeDraft()]);
    drafts.getDraftById.mockResolvedValue(makeDraft());
    drafts.createDraft.mockResolvedValue(makeDraft());
    drafts.updateDraft.mockResolvedValue(makeDraft({ revision: 2 }));
    drafts.discardDraft.mockResolvedValue(makeDraft({ status: ConfigDraftStatusENUM.DISCARDED }));
    drafts.computeDiff.mockResolvedValue({
      draftId: DRAFT_ID,
      revision: 1,
      items: [],
      warnings: [],
      counts: { create: 1, update: 0, attach: 0, unchanged: 0 },
    });
    simulator.simulate.mockResolvedValue({
      draftId: DRAFT_ID,
      currency: 'USD',
      creditPegMicroCents: null,
      period: 'MONTHLY',
      meterQuantities: {},
      aiCredits: '0',
      aiOverageCredits: '0',
      totals: {
        monthlyGrossCents: '10000',
        monthlyGrossUsd: '$100.00',
        monthlyDiscountCents: '2000',
        monthlyDiscountUsd: '$20.00',
        monthlyNetCents: '8000',
        monthlyNetUsd: '$80.00',
        quarterlyGrossCents: '30000',
        quarterlyGrossUsd: '$300.00',
        quarterlyDiscountCents: '6000',
        quarterlyDiscountUsd: '$60.00',
        quarterlyNetCents: '24000',
        quarterlyNetUsd: '$240.00',
        annualGrossCents: '120000',
        annualGrossUsd: '$1200.00',
        annualDiscountCents: '24000',
        annualDiscountUsd: '$240.00',
        annualNetCents: '96000',
        annualNetUsd: '$960.00',
        oneTimeGrossCents: '0',
        oneTimeGrossUsd: '$0.00',
        oneTimeDiscountCents: '0',
        oneTimeDiscountUsd: '$0.00',
        oneTimeNetCents: '0',
        oneTimeNetUsd: '$0.00',
      },
      lines: [],
      discountBreakdown: [],
      boundaryScenarios: [],
      warnings: [],
    });

    tools = new McpConfigStudioTools(
      drafts as unknown as ConfigDraftsService,
      simulator as unknown as ConfigDraftSimulatorService,
    );
  });

  it('opens studio with empty input or explicit draftId', async () => {
    const emptyOpen = await tools.openConfigStudio({});
    expect(emptyOpen.structuredContent.activeDraft?.id).toBe(DRAFT_ID);

    drafts.listDrafts.mockResolvedValueOnce([]);
    drafts.listDrafts.mockResolvedValueOnce([]);
    const none = await tools.openConfigStudio({});
    expect(none.structuredContent.activeDraft).toBeNull();

    const byId = await tools.openConfigStudio({ draftId: DRAFT_ID });
    expect(byId.structuredContent.activeDraft?.id).toBe(DRAFT_ID);
  });

  it('stages & updates setup and org deal drafts and handles list/get/discard/apply', async () => {
    const createdSetup = await tools.stageSetupDraft({ title: 'Setup' }, fakeCtx());
    expect(createdSetup.content[0]?.text).toContain('Staged setup draft');

    const updatedSetup = await tools.stageSetupDraft({ draftId: DRAFT_ID, title: 'Setup v2' }, fakeCtx());
    expect(updatedSetup.content[0]?.text).toContain('Updated setup draft');

    const createdDeal = await tools.stageOrgDealDraft({ title: 'Acme Deal', orgName: 'Acme' }, fakeCtx());
    expect(createdDeal.content[0]?.text).toContain('Staged client deal draft');

    const updatedDeal = await tools.stageOrgDealDraft({ draftId: DRAFT_ID, title: 'Acme Deal v2' }, fakeCtx());
    expect(updatedDeal.content[0]?.text).toContain('Updated client deal draft');

    expect((await tools.listConfigDrafts({})).items).toHaveLength(1);
    expect((await tools.getConfigDraft({ draftId: DRAFT_ID })).structuredContent.activeDraft?.id).toBe(DRAFT_ID);
    expect((await tools.discardConfigDraft({ draftId: DRAFT_ID }, fakeCtx())).status).toBe(
      ConfigDraftStatusENUM.DISCARDED,
    );

    drafts.applyDraft.mockResolvedValueOnce({
      dryRun: true,
      draft: makeDraft(),
      diff: { draftId: DRAFT_ID, revision: 1, items: [], warnings: [], counts: { create: 0, update: 0, attach: 0, unchanged: 0 } },
    });
    const dryApply = await tools.applyConfigDraft({ draftId: DRAFT_ID, dryRun: true }, fakeCtx());
    expect(dryApply.content[0]?.text).toContain('Dry-run preview');

    drafts.applyDraft.mockResolvedValueOnce({
      dryRun: false,
      draft: makeDraft({ status: ConfigDraftStatusENUM.APPLIED }),
      appliedSummary: { planId: 'p-1' },
    });
    const liveApply = await tools.applyConfigDraft({ draftId: DRAFT_ID, expectedRevision: 1 }, fakeCtx());
    expect((liveApply.structuredContent as { appliedReceipt?: unknown }).appliedReceipt).toEqual({ planId: 'p-1' });
  });

  it('handles app-only tools for load, simulate, inline update, apply, and discard', async () => {
    expect((await tools.appLoadDraft({ draftId: DRAFT_ID })).structuredContent.activeDraft?.id).toBe(DRAFT_ID);

    const sim = await tools.appSimulateConfigDraft({
      draftId: DRAFT_ID,
      meterQuantities: { seats: '10' },
      aiCredits: '100',
    });
    expect(sim.structuredContent.simulation.totals.monthlyNetUsd).toBe('$80.00');

    const upd = await tools.appUpdateConfigDraft({ draftId: DRAFT_ID, title: 'Edited', expectedRevision: 1 }, fakeCtx());
    expect(upd.structuredContent.activeDraft?.revision).toBe(2);

    drafts.applyDraft.mockResolvedValueOnce({
      dryRun: false,
      draft: makeDraft({ status: ConfigDraftStatusENUM.APPLIED }),
      appliedSummary: { orgId: 'o-1' },
    });
    const appApply = await tools.appApplyConfigDraft({ draftId: DRAFT_ID, expectedRevision: 2 }, fakeCtx());
    expect((appApply.structuredContent as { appliedReceipt?: unknown }).appliedReceipt).toEqual({ orgId: 'o-1' });

    const appDisc = await tools.appDiscardConfigDraft({ draftId: DRAFT_ID }, fakeCtx());
    expect(appDisc.structuredContent.activeDraft?.status).toBe(ConfigDraftStatusENUM.DISCARDED);
  });
});
