import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { CreditModule } from '../credit/credit.module.js';
import { QUEUE_NAME } from '../jobs/queue.constants.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { AdminMeterEventsController } from './controllers/admin-meter-events.controller.js';
import { AdminMetersController } from './controllers/admin-meters.controller.js';
import { AdminOrgMetersController } from './controllers/admin-org-meters.controller.js';
import { MeterEventsController } from './controllers/meter-events.controller.js';
import { OrgMeterCapsController } from './controllers/org-meter-caps.controller.js';
import { Meter } from './entities/meter.entity.js';
import { MeterEvent } from './entities/meter-event.entity.js';
import { MeterRateCard } from './entities/meter-rate-card.entity.js';
import { OrgFeeSchedule } from './entities/org-fee-schedule.entity.js';
import { OrgMeterCap } from './entities/org-meter-cap.entity.js';
import { MeterAggregationService } from './services/meter-aggregation.service.js';
import { MeterCapService } from './services/meter-cap.service.js';
import { MeterEventsService } from './services/meter-events.service.js';
import { MetersService } from './services/meters.service.js';
import { OrgFeeSchedulesService } from './services/org-fee-schedules.service.js';

@Module({
  imports: [
    BullModule.registerQueue({ name: QUEUE_NAME }),
    AuthModule,
    CreditModule,
    TypeOrmModule.forFeature([Meter, MeterEvent, MeterRateCard, OrgFeeSchedule, OrgMeterCap, Organization]),
  ],
  controllers: [AdminMetersController, MeterEventsController, AdminMeterEventsController, AdminOrgMetersController, OrgMeterCapsController],
  providers: [MetersService, MeterEventsService, OrgFeeSchedulesService, MeterAggregationService, MeterCapService],
  exports: [MetersService, MeterEventsService, OrgFeeSchedulesService, MeterAggregationService, MeterCapService],
})
export class MetersModule {}
