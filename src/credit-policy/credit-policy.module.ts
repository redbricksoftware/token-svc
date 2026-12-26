import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { OrgCreditPolicy } from '../organizations/entities/org-credit-policy.entity.js';
import { UsageEvent } from '../usage/entities/usage-event.entity.js';
import { CreditReservation } from '../credit/entities/credit-reservation.entity.js';
import { CreditGrantDraw } from '../credit/entities/credit-grant-draw.entity.js';
import { CreditLimitChange } from '../credit/entities/credit-limit-change.entity.js';
import { CreditMeteringChange } from '../credit/entities/credit-metering-change.entity.js';
import { CreditPeriodClose } from '../credit/entities/credit-period-close.entity.js';
import { CreditModule } from '../credit/credit.module.js';
import { DiscountsModule } from '../discounts/discounts.module.js';
import { CreditPolicyService } from './services/credit-policy.service.js';
import { CreditGateService } from './services/credit-gate.service.js';
import { CreditReservationService } from './services/credit-reservation.service.js';
import { PeriodCloseService } from './services/period-close.service.js';
import { PeriodCloseCron } from './schedulers/period-close-cron.js';
import { CreditReservationReaperScheduler } from './schedulers/credit-reservation-reaper.scheduler.js';
import { AdminCreditPolicyController } from './controllers/admin-credit-policy.controller.js';
import { OrgCreditController } from './controllers/org-credit.controller.js';
import { CreditReservationController } from './controllers/credit-reservation.controller.js';
import { OrgCreditReservationController } from './controllers/org-credit-reservation.controller.js';

@Module({
  imports: [
    AuthModule,
    CreditModule,
    DiscountsModule,
    TypeOrmModule.forFeature([
      OrgCreditPolicy,
      UsageEvent,
      CreditReservation,
      CreditPeriodClose,
      CreditGrantDraw,
      CreditMeteringChange,
      CreditLimitChange,
    ]),
  ],
  controllers: [AdminCreditPolicyController, OrgCreditController, CreditReservationController, OrgCreditReservationController],
  providers: [
    CreditPolicyService,
    CreditGateService,
    CreditReservationService,
    CreditReservationReaperScheduler,
    PeriodCloseService,
    PeriodCloseCron,
  ],
  exports: [CreditPolicyService, CreditGateService, CreditReservationService, PeriodCloseService],
})
export class CreditPolicyModule {}
