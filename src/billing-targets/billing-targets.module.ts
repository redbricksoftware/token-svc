import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { DiscountsModule } from '../discounts/discounts.module.js';
import { MetersModule } from '../meters/meters.module.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { RedisModule } from '../shared/redis.module.js';
import { CsvTemplateAdapter } from './adapters/csv-template.adapter.js';
import { HttpMappedAdapter } from './adapters/http-mapped.adapter.js';
import { StripeSubmissionAdapter } from './adapters/stripe-submission.adapter.js';
import { AdminBillingTargetsController } from './controllers/admin-billing-targets.controller.js';
import { BillingSubmission } from './entities/billing-submission.entity.js';
import { BillingTarget } from './entities/billing-target.entity.js';
import { BillingTargetsCron } from './schedulers/billing-targets-cron.js';
import { BillingTargetsService } from './services/billing-targets.service.js';
import { TemplateMapperService } from './services/template-mapper.service.js';

@Module({
  imports: [AuthModule, MetersModule, DiscountsModule, RedisModule, TypeOrmModule.forFeature([BillingTarget, BillingSubmission, Organization])],
  controllers: [AdminBillingTargetsController],
  providers: [
    TemplateMapperService,
    CsvTemplateAdapter,
    HttpMappedAdapter,
    StripeSubmissionAdapter,
    BillingTargetsService,
    BillingTargetsCron,
  ],
  exports: [BillingTargetsService, TemplateMapperService],
})
export class BillingTargetsModule {}
