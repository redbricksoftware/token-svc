/**
 * Unit tests for AdminCatalogController — mocked CatalogService, mirrors
 * public-catalog.controller.spec.ts's pattern (construct the controller
 * directly, assert delegation + guard behavior without a full Nest bootstrap).
 *
 * Scoped to the Task 5b capability-update route only — the pre-existing
 * createLlm/createModel/setPrice/modelPriceHistory routes have no prior spec
 * coverage and adding it is out of scope for this task.
 */
import { BadRequestException } from '@nestjs/common';
import { AdminCatalogController } from './admin-catalog.controller.js';
import type { CatalogService } from '../services/catalog.service.js';

function make() {
  const updateModelCapabilities = jest.fn() as jest.MockedFunction<CatalogService['updateModelCapabilities']>;
  const catalog = { updateModelCapabilities } as unknown as CatalogService;
  return { ctrl: new AdminCatalogController(catalog), updateModelCapabilities };
}

const CAPS = { maxContextTokens: 200_000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };

describe('AdminCatalogController.updateModelCapabilities — required ?provider/?modelSlug guard', () => {
  it('throws BadRequestException (400) when ?provider is omitted, without touching the service', async () => {
    const { ctrl, updateModelCapabilities } = make();
    await expect(ctrl.updateModelCapabilities(undefined as unknown as string, 'claude-opus-5-6', CAPS)).rejects.toBeInstanceOf(BadRequestException);
    expect(updateModelCapabilities).not.toHaveBeenCalled();
  });

  it('throws BadRequestException (400) when ?modelSlug is omitted, without touching the service', async () => {
    const { ctrl, updateModelCapabilities } = make();
    await expect(ctrl.updateModelCapabilities('anthropic', undefined as unknown as string, CAPS)).rejects.toBeInstanceOf(BadRequestException);
    expect(updateModelCapabilities).not.toHaveBeenCalled();
  });

  it('delegates provider + modelSlug + body to CatalogService.updateModelCapabilities and returns the result', async () => {
    const { ctrl, updateModelCapabilities } = make();
    updateModelCapabilities.mockResolvedValue(CAPS);

    const result = await ctrl.updateModelCapabilities('anthropic', 'claude-opus-5-6', CAPS);

    expect(updateModelCapabilities).toHaveBeenCalledWith('anthropic', 'claude-opus-5-6', CAPS);
    expect(result).toBe(CAPS);
  });
});
