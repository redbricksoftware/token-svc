import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { RedisModule } from '../shared/redis.module.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { CreditGrant } from '../credit/entities/credit-grant.entity.js';
import { QUEUE_NAME } from '../jobs/queue.constants.js';
import { CreditThresholdEvaluatorService } from './services/credit-threshold-evaluator.service.js';
import { CreditAlertDeliveryService } from './services/credit-alert-delivery.service.js';
import { CreditAlertState } from './entities/credit-alert-state.entity.js';

@Module({
  imports: [
    BullModule.registerQueue({ name: QUEUE_NAME }),
    TypeOrmModule.forFeature([Organization, CreditGrant, CreditAlertState]),
    OrganizationsModule,
    NotificationsModule,
    CreditPolicyModule,
    RedisModule,
  ],
  providers: [CreditThresholdEvaluatorService, CreditAlertDeliveryService],
  exports: [CreditThresholdEvaluatorService, CreditAlertDeliveryService],
})
export class AlertsModule {}
