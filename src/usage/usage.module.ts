import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { CreditModule } from '../credit/credit.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { QUEUE_NAME } from '../jobs/queue.constants.js';
import { UsageEvent } from './entities/usage-event.entity.js';
import { UsageRollup } from './entities/usage-rollup.entity.js';
import { CostService } from './services/cost.service.js';
import { UsageAggregationService } from './services/usage-aggregation.service.js';
import { UsageService } from './services/usage.service.js';
import { CrossOrgCostSummaryService } from './services/cross-org-cost-summary.service.js';
import { UsageController } from './controllers/usage.controller.js';
import { AdminUsageController } from './controllers/admin-usage.controller.js';
import { AdminCrossOrgCostController } from './controllers/admin-cross-org-cost.controller.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([UsageEvent, UsageRollup]),
    BullModule.registerQueue({ name: QUEUE_NAME }),
    AuthModule,
    CatalogModule,
    CreditModule,
    forwardRef(() => OrganizationsModule),
    CreditPolicyModule,
  ],
  controllers: [UsageController, AdminUsageController, AdminCrossOrgCostController],
  providers: [CostService, UsageService, UsageAggregationService, CrossOrgCostSummaryService],
  exports: [UsageService, CostService, UsageAggregationService, CrossOrgCostSummaryService, TypeOrmModule],
})
export class UsageModule {}
