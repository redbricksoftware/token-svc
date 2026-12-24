import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApiKey } from './entities/api-key.entity.js';
import { ApiKeyService } from './services/api-key.service.js';
import { AdminBootstrapService } from './services/admin-bootstrap.service.js';
import { OrgApiKeyGuard } from './guards/org-api-key.guard.js';
import { AdminApiKeyGuard } from './guards/admin-api-key.guard.js';
import { OrgOrAdminApiKeyGuard } from './guards/org-or-admin-api-key.guard.js';
import { AdminApiKeysController } from './controllers/admin-api-keys.controller.js';

@Module({
  imports: [TypeOrmModule.forFeature([ApiKey])],
  controllers: [AdminApiKeysController],
  // OrgOrAdminApiKeyGuard is registered here so consumers (e.g. CatalogModule)
  // can @UseGuards it without importing a separate module. Previously it was
  // auto-instantiated by NestJS DI via ApiKeyService being exported, which was
  // a latent footgun: a future module restructuring could silently break the
  // guard's DI path. Explicit registration removes that fragility (AUTH-1).
  providers: [ApiKeyService, AdminBootstrapService, OrgApiKeyGuard, AdminApiKeyGuard, OrgOrAdminApiKeyGuard],
  exports: [ApiKeyService, OrgApiKeyGuard, AdminApiKeyGuard, OrgOrAdminApiKeyGuard],
})
export class AuthModule {}
