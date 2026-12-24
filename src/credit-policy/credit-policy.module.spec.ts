import type { DynamicModule } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CreditGrantDraw } from '../credit/entities/credit-grant-draw.entity.js';
import { CreditLimitChange } from '../credit/entities/credit-limit-change.entity.js';
import { CreditMeteringChange } from '../credit/entities/credit-metering-change.entity.js';
import { CreditPeriodClose } from '../credit/entities/credit-period-close.entity.js';
import { CreditPolicyModule } from './credit-policy.module.js';

/**
 * The running app loads only entities that a module registers. The ledger reaches
 * these through the entity manager, not an injected repository, so Nest does not
 * miss them at boot: the first write fails. The int specs register all entities.
 */
describe('CreditPolicyModule', () => {
  it.each([CreditPeriodClose, CreditGrantDraw, CreditMeteringChange, CreditLimitChange])('registers %p', (entity) => {
    const imports = Reflect.getMetadata('imports', CreditPolicyModule) as Array<DynamicModule | object>;
    const registered = imports.flatMap((m) => ('providers' in m ? (m.providers ?? []) : [])).map((p) => (p as { provide: unknown }).provide);
    expect(registered).toContain(getRepositoryToken(entity));
  });
});
