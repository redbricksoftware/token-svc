import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { DiscountsModule } from '../discounts/discounts.module.js';
import { OrgFeeSchedule } from '../meters/entities/org-fee-schedule.entity.js';
import { OrgMeterCap } from '../meters/entities/org-meter-cap.entity.js';
import { MetersModule } from '../meters/meters.module.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { AdminFeaturesController } from './controllers/admin-features.controller.js';
import { AdminOrgPlanController } from './controllers/admin-org-plan.controller.js';
import { AdminPlansController } from './controllers/admin-plans.controller.js';
import { OrgEntitlementsController } from './controllers/org-entitlements.controller.js';
import { FeatureDefinition } from './entities/feature-definition.entity.js';
import { OrgPlanAssignment } from './entities/org-plan-assignment.entity.js';
import { Plan } from './entities/plan.entity.js';
import { FeatureDefinitionsService } from './services/feature-definitions.service.js';
import { PlansService } from './services/plans.service.js';

@Module({
  imports: [
    AuthModule,
    MetersModule,
    CreditPolicyModule,
    DiscountsModule,
    TypeOrmModule.forFeature([Plan, OrgPlanAssignment, FeatureDefinition, Organization, OrgFeeSchedule, OrgMeterCap]),
  ],
  controllers: [AdminPlansController, AdminOrgPlanController, AdminFeaturesController, OrgEntitlementsController],
  providers: [PlansService, FeatureDefinitionsService],
  exports: [PlansService, FeatureDefinitionsService],
})
export class PlansModule {}
