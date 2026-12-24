import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { ApiKeyThrottlerModule } from '../auth/throttler/api-key-throttler.module.js';
import { QUEUE_NAME } from '../jobs/queue.constants.js';
import { RedisModule } from '../shared/redis.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { AdminBillingExportController } from './controllers/admin-billing-export.controller.js';
import { AdminBillingExportsController } from './controllers/admin-billing-exports.controller.js';
import { AdminCsvDownloadController } from './controllers/admin-csv-download.controller.js';
import { BillingExportRun } from './entities/billing-export-run.entity.js';
import { BillingExportCron } from './schedulers/billing-export-cron.js';
import { BillingDeliveryService } from './services/billing-delivery.service.js';
import { BillingExportService } from './services/billing-export.service.js';
import { CsvStreamService } from './services/csv-stream.service.js';
import { SignedUrlService } from './services/signed-url.service.js';
import { StartupReconcilerService } from './services/startup-reconciler.service.js';
import { BillingFailureListener } from './workers/billing-failure.listener.js';

/**
 * BillingExportModule — provides the full Plan 3 billing-export pipeline:
 * payload build (BillingExportService), webhook delivery (BillingDeliveryService),
 * CSV streaming (CsvStreamService), JWT signed-URL helper (SignedUrlService),
 * the daily cron (BillingExportCron), the failure listener
 * (BillingFailureListener), and the admin/CSV-download controllers.
 *
 * The unified JobsDispatcher (src/jobs/jobs.module.ts) injects the exported
 * services to route `deliver-billing` jobs.
 */
@Module({
  imports: [BullModule.registerQueue({ name: QUEUE_NAME }), TypeOrmModule.forFeature([BillingExportRun, Organization]), NotificationsModule, AuthModule, ApiKeyThrottlerModule, RedisModule],
  controllers: [AdminBillingExportController, AdminBillingExportsController, AdminCsvDownloadController],
  providers: [BillingExportService, BillingDeliveryService, CsvStreamService, SignedUrlService, BillingFailureListener, BillingExportCron, StartupReconcilerService],
  exports: [BillingExportService, BillingDeliveryService, SignedUrlService, CsvStreamService],
})
export class BillingExportModule {}
