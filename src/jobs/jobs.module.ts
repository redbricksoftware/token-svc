import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AlertsModule } from '../alerts/alerts.module.js';
import { BillingExportModule } from '../billing-export/billing-export.module.js';
import { JobsDispatcher } from './jobs.dispatcher.js';
import { QUEUE_NAME } from './queue.constants.js';

@Module({
  imports: [BullModule.registerQueue({ name: QUEUE_NAME }), AlertsModule, BillingExportModule],
  providers: [JobsDispatcher],
  exports: [JobsDispatcher],
})
export class JobsModule {}
