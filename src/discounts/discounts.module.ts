import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { FeatureDefinition } from '../plans/entities/feature-definition.entity.js';
import { AdminDiscountsController } from './controllers/admin-discounts.controller.js';
import { OrgDiscountsController } from './controllers/org-discounts.controller.js';
import { DiscountTemplate } from './entities/discount-template.entity.js';
import { OrgDiscountApplication } from './entities/org-discount-application.entity.js';
import { OrgDiscount } from './entities/org-discount.entity.js';
import { DiscountRatingService } from './services/discount-rating.service.js';
import { DiscountsService } from './services/discounts.service.js';

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature([
      DiscountTemplate,
      OrgDiscount,
      OrgDiscountApplication,
      Organization,
      FeatureDefinition,
    ]),
  ],
  controllers: [AdminDiscountsController, OrgDiscountsController],
  providers: [DiscountsService, DiscountRatingService],
  exports: [DiscountsService, DiscountRatingService],
})
export class DiscountsModule {}
