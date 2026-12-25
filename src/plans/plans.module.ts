import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { OrgFeeSchedule } from '../meters/entities/org-fee-schedule.entity.js';
import { OrgMeterCap } from '../meters/entities/org-meter-cap.entity.js';
import { MetersModule } from '../meters/meters.module.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { AdminOrgPlanController } from './controllers/admin-org-plan.controller.js';
import { AdminPlansController } from './controllers/admin-plans.controller.js';
import { OrgEntitlementsController } from './controllers/org-entitlements.controller.js';
import { OrgPlanAssignment } from './entities/org-plan-assignment.entity.js';
import { Plan } from './entities/plan.entity.js';
import { PlansService } from './services/plans.service.js';

@Module({
  imports: [
    AuthModule,
    MetersModule,
    CreditPolicyModule,
    TypeOrmModule.forFeature([Plan, OrgPlanAssignment, Organization, OrgFeeSchedule, OrgMeterCap]),
  ],
  controllers: [AdminPlansController, AdminOrgPlanController, OrgEntitlementsController],
  providers: [PlansService],
  exports: [PlansService],
})
export class PlansModule {}
