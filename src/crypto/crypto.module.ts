import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { KEY_WRAPPING_PROVIDER, LocalAesGcmKekProvider } from './key-wrapping.provider.js';
import { OrgEncryptionKey } from './org-encryption-key.entity.js';
import { TenantCryptoService } from './tenant-crypto.service.js';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([OrgEncryptionKey])],
  providers: [
    {
      provide: KEY_WRAPPING_PROVIDER,
      useFactory: () => new LocalAesGcmKekProvider(),
    },
    TenantCryptoService,
  ],
  exports: [KEY_WRAPPING_PROVIDER, TenantCryptoService, TypeOrmModule],
})
export class CryptoModule {}
