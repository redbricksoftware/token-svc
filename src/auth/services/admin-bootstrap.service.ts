import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { IsNull, QueryFailedError, Repository } from 'typeorm';
import { ApiKey } from '../entities/api-key.entity.js';
import { digestApiKey, splitApiKey, BCRYPT_COST } from './api-key-generator.js';

// Postgres unique-violation SQLSTATE (23505). Used to detect the race where
// two pods both see "no admin keys" and both attempt the bootstrap insert
// simultaneously. The partial unique index (name='bootstrap', scope='admin',
// revoked_at IS NULL) installed by migration 1780300000000 turns that race
// into a harmless unique violation rather than a duplicate row.
const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class AdminBootstrapService implements OnModuleInit {
  private readonly log = new Logger(AdminBootstrapService.name);

  constructor(@InjectRepository(ApiKey) private readonly repo: Repository<ApiKey>) {}

  async onModuleInit(): Promise<void> {
    const existing = await this.repo.count({ where: { scope: 'admin', revokedAt: IsNull() } });
    if (existing > 0) return;
    const plaintext = process.env.ADMIN_BOOTSTRAP_KEY;
    if (!plaintext) {
      this.log.warn('No admin keys exist and ADMIN_BOOTSTRAP_KEY is unset — admin endpoints unreachable');
      return;
    }
    if (!plaintext.startsWith('tok_admin_')) {
      throw new Error('ADMIN_BOOTSTRAP_KEY must start with "tok_admin_"');
    }
    const hash = await bcrypt.hash(plaintext, BCRYPT_COST);
    try {
      await this.repo.save(
        this.repo.create({
          orgId: null,
          scope: 'admin',
          name: 'bootstrap',
          keyPrefix: splitApiKey(plaintext),
          keyHash: hash,
          keyDigest: digestApiKey(plaintext),
        }),
      );
      this.log.log('Bootstrapped admin API key from ADMIN_BOOTSTRAP_KEY');
    } catch (err: unknown) {
      // Two pods racing to bootstrap: the second one hits the partial unique
      // index (migration 1780300000000) and gets a unique violation. That's
      // fine — one pod wins and the key is ready (AUTH-3).
      if (err instanceof QueryFailedError && (err as unknown as { code?: string }).code === PG_UNIQUE_VIOLATION) {
        this.log.log('Admin bootstrap key already inserted by a concurrent pod — skipping');
        return;
      }
      throw err;
    }
  }
}
