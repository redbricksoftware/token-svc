import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { CreditPricing } from './entities/credit-pricing.entity.js';
import { CreditGrant } from './entities/credit-grant.entity.js';
import { CreditRateCard } from './entities/credit-rate-card.entity.js';
import { CreditPricingService } from './services/credit-pricing.service.js';
import { CreditLedgerService } from './services/credit-ledger.service.js';
import { CreditGrantService } from './services/credit-grant.service.js';
import { CreditBalanceCacheService } from './services/credit-balance-cache.service.js';
import { CreditEstimateService } from './services/credit-estimate.service.js';
import { CreditRateCardService } from './services/credit-rate-card.service.js';
import { CreditReconService } from './services/credit-recon.service.js';
import { AdminCreditPricingController } from './controllers/admin-credit-pricing.controller.js';
import { AdminCreditGrantController } from './controllers/admin-credit-grant.controller.js';
import { OrgCreditEstimateController } from './controllers/org-credit-estimate.controller.js';
import { PublicCreditRateCardController } from './controllers/public-credit-rate-card.controller.js';

@Module({
  imports: [AuthModule, CatalogModule, TypeOrmModule.forFeature([CreditPricing, CreditGrant, CreditRateCard])],
  controllers: [AdminCreditPricingController, AdminCreditGrantController, OrgCreditEstimateController, PublicCreditRateCardController],
  providers: [CreditPricingService, CreditLedgerService, CreditGrantService, CreditBalanceCacheService, CreditEstimateService, CreditRateCardService, CreditReconService],
  exports: [CreditPricingService, CreditLedgerService, CreditGrantService, CreditBalanceCacheService, CreditEstimateService, CreditRateCardService, CreditReconService],
})
export class CreditModule {}
