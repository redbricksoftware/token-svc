import { createParamDecorator, ExecutionContext, InternalServerErrorException } from '@nestjs/common';

export const CurrentOrg = createParamDecorator((_d: unknown, ctx: ExecutionContext): string => {
  const req = ctx.switchToHttp().getRequest<{ orgId?: string }>();
  // Developer-misuse guard: a route that applies @CurrentOrg without OrgApiKeyGuard
  // never populates req.orgId. Throw an explicit InternalServerErrorException so the
  // GlobalExceptionFilter maps it to a clean 500 with a deliberate signal rather than
  // a bare Error that looks like an unexpected crash (token-svc-02-F5).
  if (!req.orgId) throw new InternalServerErrorException('CurrentOrg used without OrgApiKeyGuard');
  return req.orgId;
});
