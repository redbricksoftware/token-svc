/**
 * Unit tests for PublicCatalogController.
 *
 * GET /v1/catalog/models without ?llm lists the models of all LLMs (the admin
 * console's "All" view, token-svc-ui-002-05). Until then it answered 400, and
 * before TOKSVC-BUG-021 an opaque 500.
 */
import { BadRequestException } from '@nestjs/common';
import { PublicCatalogController } from './public-catalog.controller.js';
import type { CatalogService } from '../services/catalog.service.js';

function make() {
  const listModels = jest.fn() as jest.MockedFunction<CatalogService['listModels']>;
  const listModelsByLlmSlug = jest.fn() as jest.MockedFunction<CatalogService['listModelsByLlmSlug']>;
  const resolveModelCapabilities = jest.fn() as jest.MockedFunction<CatalogService['resolveModelCapabilities']>;
  const catalog = { listModels, listModelsByLlmSlug, resolveModelCapabilities } as unknown as CatalogService;
  return { ctrl: new PublicCatalogController(catalog), listModels, listModelsByLlmSlug, resolveModelCapabilities };
}

describe('PublicCatalogController.models — optional ?llm', () => {
  it('lists the models of all LLMs when ?llm is omitted', async () => {
    const { ctrl, listModels, listModelsByLlmSlug } = make();
    listModels.mockResolvedValue({ items: [], nextCursor: null });
    expect(await ctrl.models()).toEqual({ items: [], nextCursor: null });
    expect(listModelsByLlmSlug).not.toHaveBeenCalled();
  });

  it('throws BadRequestException (400) when ?llm is an empty string', async () => {
    const { ctrl, listModels, listModelsByLlmSlug } = make();
    await expect(ctrl.models('')).rejects.toBeInstanceOf(BadRequestException);
    expect(listModels).not.toHaveBeenCalled();
    expect(listModelsByLlmSlug).not.toHaveBeenCalled();
  });

  it('delegates to the service and returns an {items,nextCursor} envelope for a valid llm', async () => {
    const { ctrl, listModelsByLlmSlug } = make();
    listModelsByLlmSlug.mockResolvedValue({ items: [], nextCursor: null });

    const result = await ctrl.models('anthropic');

    expect(listModelsByLlmSlug).toHaveBeenCalledWith('anthropic');
    expect(result).toEqual({ items: [], nextCursor: null });
  });
});

describe('PublicCatalogController.modelCapabilities — required ?provider/?modelSlug guard', () => {
  it('throws BadRequestException (400) when ?provider is omitted, without touching the service', async () => {
    const { ctrl, resolveModelCapabilities } = make();
    await expect(ctrl.modelCapabilities(undefined as unknown as string, 'claude-opus-5-6')).rejects.toBeInstanceOf(BadRequestException);
    expect(resolveModelCapabilities).not.toHaveBeenCalled();
  });

  it('throws BadRequestException (400) when ?modelSlug is omitted, without touching the service', async () => {
    const { ctrl, resolveModelCapabilities } = make();
    await expect(ctrl.modelCapabilities('anthropic', undefined as unknown as string)).rejects.toBeInstanceOf(BadRequestException);
    expect(resolveModelCapabilities).not.toHaveBeenCalled();
  });

  it('delegates to the service and returns the ModelCapabilityDTO shape for valid params', async () => {
    const { ctrl, resolveModelCapabilities } = make();
    const caps = {
      maxContextTokens: 200000,
      supportsToolCalling: true,
      supportsStructuredOutput: true,
      supportsStreaming: true,
      supportsVision: true,
    };
    resolveModelCapabilities.mockResolvedValue(caps);

    const result = await ctrl.modelCapabilities('anthropic', 'claude-opus-5-6');

    expect(resolveModelCapabilities).toHaveBeenCalledWith('anthropic', 'claude-opus-5-6');
    expect(result).toEqual(caps);
  });
});
