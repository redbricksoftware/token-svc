import { Controller, Get, Inject, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { REDIS_CLIENT } from '../shared/redis.client.js';

@ApiTags('health')
@Controller()
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  @Get('healthz')
  @ApiOperation({ summary: 'Liveness probe' })
  liveness() {
    return { status: 'ok' };
  }

  @Get('readyz')
  @ApiOperation({ summary: 'Readiness probe (DB + Redis)' })
  async readiness() {
    try {
      await this.ds.query('SELECT 1');
    } catch (err) {
      // Log the raw cause for operators; surface only a fixed string so the
      // probe response cannot leak connection strings / topology to callers.
      this.logger.error('readyz database check failed', err as Error);
      throw new ServiceUnavailableException('database unavailable');
    }
    try {
      // Reuse the shared, already-connected REDIS_CLIENT — do NOT open a new
      // connection per probe (that churned sockets under k8s probe cadence).
      await this.redis.ping();
    } catch (err) {
      this.logger.error('readyz redis check failed', err as Error);
      throw new ServiceUnavailableException('redis unavailable');
    }
    return { status: 'ok' };
  }
}
