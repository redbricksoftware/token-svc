import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { InternalServerErrorException, type ExecutionContext } from '@nestjs/common';
import { CurrentOrg } from './current-org.decorator.js';

function getFactory() {
  class Dummy {
    handler(@CurrentOrg() _orgId: string) {
      return undefined;
    }
  }
  const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, Dummy, 'handler') as Record<
    string,
    { factory: (d: unknown, ctx: ExecutionContext) => string }
  >;
  return Object.values(meta)[0].factory;
}

describe('CurrentOrg decorator', () => {
  const factory = getFactory();

  it('returns req.orgId when present and throws 500 misuse error otherwise', () => {
    const okCtx = { switchToHttp: () => ({ getRequest: () => ({ orgId: 'org-1' }) }) } as unknown as ExecutionContext;
    expect(factory(undefined, okCtx)).toBe('org-1');

    const badCtx = { switchToHttp: () => ({ getRequest: () => ({}) }) } as unknown as ExecutionContext;
    expect(() => factory(undefined, badCtx)).toThrow(InternalServerErrorException);
  });
});
