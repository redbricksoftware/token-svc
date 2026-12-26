import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { RlsContextInterceptor } from './rls-context.interceptor.js';
import { RlsStartupAssertionService } from './rls-startup-assertion.service.js';

@Global()
@Module({
  providers: [
    RlsStartupAssertionService,
    {
      provide: APP_INTERCEPTOR,
      useClass: RlsContextInterceptor,
    },
  ],
  exports: [RlsStartupAssertionService],
})
export class RlsModule {}
