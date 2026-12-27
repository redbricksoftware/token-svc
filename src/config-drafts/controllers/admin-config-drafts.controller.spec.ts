import { ConfigDraftKindENUM, ConfigDraftStatusENUM } from '../dto/config-drafts.dto.js';
import type { ConfigDraft } from '../entities/config-draft.entity.js';
import type { ConfigDraftSimulatorService } from '../services/config-draft-simulator.service.js';
import type { ConfigDraftsService } from '../services/config-drafts.service.js';
import { AdminConfigDraftsController } from './admin-config-drafts.controller.js';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const ID = '01900000-0000-7000-8000-000000003001';

function fakeDraft(): ConfigDraft {
  return {
    id: ID,
    kind: ConfigDraftKindENUM.PLATFORM_SETUP,
    status: ConfigDraftStatusENUM.DRAFT,
    title: 'Setup Draft',
    description: null,
    sourceSummary: null,
    orgId: null,
    payload: {},
    appliedSummary: null,
    createdBy: 'k-1',
    updatedBy: 'k-1',
    appliedBy: null,
    appliedAt: null,
    discardedAt: null,
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('AdminConfigDraftsController', () => {
  const drafts = {
    listDrafts: jest.fn(),
    createDraft: jest.fn(),
    getDraftById: jest.fn(),
    computeDiff: jest.fn(),
    updateDraft: jest.fn(),
    applyDraft: jest.fn(),
    discardDraft: jest.fn(),
  };
  const simulator = { simulate: jest.fn() };
  let ctrl: AdminConfigDraftsController;

  beforeEach(() => {
    jest.clearAllMocks();
    ctrl = new AdminConfigDraftsController(
      drafts as unknown as ConfigDraftsService,
      simulator as unknown as ConfigDraftSimulatorService,
    );
  });

  it('delegates CRUD, simulate, apply, and discard routes', async () => {
    const d = fakeDraft();
    drafts.listDrafts.mockResolvedValue([d]);
    drafts.createDraft.mockResolvedValue(d);
    drafts.getDraftById.mockResolvedValue(d);
    drafts.computeDiff.mockResolvedValue({ draftId: ID, revision: 1, items: [], warnings: [], counts: { create: 0, update: 0, attach: 0, unchanged: 0 } });
    drafts.updateDraft.mockResolvedValue(d);
    drafts.applyDraft.mockResolvedValue({ dryRun: false, draft: d });
    drafts.discardDraft.mockResolvedValue({ ...d, status: ConfigDraftStatusENUM.DISCARDED });
    simulator.simulate.mockResolvedValue({ draftId: ID });

    expect((await ctrl.list(ConfigDraftStatusENUM.DRAFT, undefined, undefined, '10')).items).toHaveLength(1);
    expect((await ctrl.create({ kind: ConfigDraftKindENUM.PLATFORM_SETUP, title: 'S', payload: {} }, { apiKeyId: 'k-1' })).id).toBe(ID);
    expect((await ctrl.get(ID)).draft.id).toBe(ID);
    expect((await ctrl.update(ID, { title: 'S2' }, { apiKeyId: 'k-1' })).id).toBe(ID);
    expect((await ctrl.simulate(ID, { period: 'MONTHLY' }))).toEqual({ draftId: ID });
    expect((await ctrl.apply(ID, { expectedRevision: 1 }, { apiKeyId: 'k-1' })).dryRun).toBe(false);
    expect((await ctrl.discard(ID, { apiKeyId: 'k-1' })).status).toBe(ConfigDraftStatusENUM.DISCARDED);
  });
});
