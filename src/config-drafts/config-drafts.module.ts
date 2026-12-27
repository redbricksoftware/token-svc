import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { CreditModule } from '../credit/credit.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { DiscountsModule } from '../discounts/discounts.module.js';
import { MetersModule } from '../meters/meters.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PlansModule } from '../plans/plans.module.js';
import { AdminConfigDraftsController } from './controllers/admin-config-drafts.controller.js';
import { ConfigDraft } from './entities/config-draft.entity.js';
import { ConfigDraftSimulatorService } from './services/config-draft-simulator.service.js';
import { ConfigDraftsService } from './services/config-drafts.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([ConfigDraft]),
    AuthModule,
    OrganizationsModule,
    CreditModule,
    CreditPolicyModule,
    MetersModule,
    DiscountsModule,
    PlansModule,
  ],
  controllers: [AdminConfigDraftsController],
  providers: [ConfigDraftsService, ConfigDraftSimulatorService],
  exports: [ConfigDraftsService, ConfigDraftSimulatorService],
})
export class ConfigDraftsModule {}
