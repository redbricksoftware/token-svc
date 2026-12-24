import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { Llm } from './entities/llm.entity.js';
import { Model } from './entities/model.entity.js';
import { ModelPrice } from './entities/model-price.entity.js';
import { CatalogService } from './services/catalog.service.js';
import { PublicCatalogController } from './controllers/public-catalog.controller.js';
import { AdminCatalogController } from './controllers/admin-catalog.controller.js';

@Module({
  imports: [TypeOrmModule.forFeature([Llm, Model, ModelPrice]), AuthModule],
  controllers: [PublicCatalogController, AdminCatalogController],
  providers: [CatalogService],
  exports: [CatalogService, TypeOrmModule],
})
export class CatalogModule {}
