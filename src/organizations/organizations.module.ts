import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { UsageModule } from '../usage/usage.module.js';
import { BillingExportModule } from '../billing-export/billing-export.module.js';
import { Organization } from './entities/organization.entity.js';
import { OrgHierarchyClosure } from './entities/org-hierarchy-closure.entity.js';
import { OrganizationsService } from './services/organizations.service.js';
import { OrgHierarchyService } from './services/org-hierarchy.service.js';
import { AdminOrganizationsController } from './controllers/admin-organizations.controller.js';
import { OrgEncryptionKeyController } from '../crypto/org-encryption-key.controller.js';

@Module({
  // BillingExportModule is imported (no forwardRef needed — it does not
  // depend back on OrganizationsModule) solely to reuse its exported
  // CsvStreamService for the usage.csv route below; see admin-organizations.controller.ts.
  imports: [TypeOrmModule.forFeature([Organization, OrgHierarchyClosure]), AuthModule, forwardRef(() => UsageModule), BillingExportModule],
  controllers: [AdminOrganizationsController, OrgEncryptionKeyController],
  providers: [OrganizationsService, OrgHierarchyService],
  exports: [OrganizationsService, OrgHierarchyService, TypeOrmModule],
})
export class OrganizationsModule {}
