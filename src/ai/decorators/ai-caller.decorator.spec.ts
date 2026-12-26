import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { AiCallerInfo, CallerOrgId } from './ai-caller.decorator.js';

function getDecoratorFactory(decorator: ParameterDecorator) {
  class Dummy {
    handler(@decorator _arg: unknown) {
      return undefined;
    }
  }
  const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, Dummy, 'handler') as Record<
    string,
    { factory: (data: unknown, ctx: ExecutionContext) => unknown }
  >;
  return Object.values(meta)[0].factory;
}

function makeAiCtx(user?: Record<string, unknown>): ExecutionContext {
  return {
    getType: () => 'ai',
    getArgs: () => [{}, user ? { user } : {}],
    getArgByIndex: (i: number) => (i === 1 ? (user ? { user } : {}) : {}),
  } as unknown as ExecutionContext;
}

describe('ai-caller decorators', () => {
  const callerFactory = getDecoratorFactory(AiCallerInfo());
  const orgFactory = getDecoratorFactory(CallerOrgId());

  it('AiCallerInfo returns caller or throws 401', () => {
    expect(callerFactory(undefined, makeAiCtx({ scope: 'admin', apiKeyId: 'k1' }))).toEqual({
      scope: 'admin',
      apiKeyId: 'k1',
    });
    expect(() => callerFactory(undefined, makeAiCtx())).toThrow(UnauthorizedException);
  });

  it('CallerOrgId returns orgId for org-scoped caller and throws 401 otherwise', () => {
    expect(orgFactory(undefined, makeAiCtx({ scope: 'org', orgId: 'org-99', apiKeyId: 'k2' }))).toBe('org-99');
    expect(() => orgFactory(undefined, makeAiCtx({ scope: 'admin' }))).toThrow(UnauthorizedException);
    expect(() => orgFactory(undefined, makeAiCtx())).toThrow(UnauthorizedException);
  });
});
