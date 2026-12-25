import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { MetersModule } from '../meters/meters.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { RedisModule } from '../shared/redis.module.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { CreditPolicyModule } from '../credit-policy/credit-policy.module.js';
import { CreditGrant } from '../credit/entities/credit-grant.entity.js';
import { QUEUE_NAME } from '../jobs/queue.constants.js';
import { AdminOrgWebhookDeliveriesController } from './controllers/admin-org-webhook-deliveries.controller.js';
import { CreditAlertState } from './entities/credit-alert-state.entity.js';
import { MeterAlertState } from './entities/meter-alert-state.entity.js';
import { WebhookDelivery } from './entities/webhook-delivery.entity.js';
import { CreditAlertDeliveryService } from './services/credit-alert-delivery.service.js';
import { CreditThresholdEvaluatorService } from './services/credit-threshold-evaluator.service.js';
import { MeterAlertDeliveryService } from './services/meter-alert-delivery.service.js';
import { MeterThresholdEvaluatorService } from './services/meter-threshold-evaluator.service.js';
import { WebhookDeliveriesService } from './services/webhook-deliveries.service.js';

@Module({
  imports: [
    BullModule.registerQueue({ name: QUEUE_NAME }),
    TypeOrmModule.forFeature([Organization, CreditGrant, CreditAlertState, MeterAlertState, WebhookDelivery]),
    AuthModule,
    MetersModule,
    OrganizationsModule,
    NotificationsModule,
    CreditPolicyModule,
    RedisModule,
  ],
  controllers: [AdminOrgWebhookDeliveriesController],
  providers: [
    WebhookDeliveriesService,
    CreditThresholdEvaluatorService,
    CreditAlertDeliveryService,
    MeterThresholdEvaluatorService,
    MeterAlertDeliveryService,
  ],
  exports: [
    WebhookDeliveriesService,
    CreditThresholdEvaluatorService,
    CreditAlertDeliveryService,
    MeterThresholdEvaluatorService,
    MeterAlertDeliveryService,
  ],
})
export class AlertsModule {}
