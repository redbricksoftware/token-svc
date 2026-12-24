import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CreditModule } from '../credit/credit.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { RedisModule } from '../shared/redis.module.js';
import { UsageEvent } from '../usage/entities/usage-event.entity.js';
import { UsageRollup } from '../usage/entities/usage-rollup.entity.js';
import { CreditReconcilerService } from './services/credit-reconciler.service.js';
import { IntegrityCheckService } from './services/integrity-check.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([UsageRollup, UsageEvent]),
    CreditModule,
    OrganizationsModule,
    NotificationsModule,
    RedisModule,
  ],
  providers: [IntegrityCheckService, CreditReconcilerService],
  exports: [IntegrityCheckService, CreditReconcilerService],
})
export class ReconModule {}
