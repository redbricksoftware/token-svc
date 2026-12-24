import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { readPeriodBalance, type PeriodBalance } from '../shared/period-ledger.js';

/**
 * Read access to an org's DB-authoritative credit balance for callers that only
 * report on it. The definition lives in `../shared/period-ledger.ts`, which the
 * atomic reserve, the clawback guard and the period close use directly inside
 * their own transactions.
 */
@Injectable()
export class CreditLedgerService {
  constructor(private readonly ds: DataSource) {}

  periodBalance(orgId: string, at: Date = new Date()): Promise<PeriodBalance> {
    return readPeriodBalance(this.ds.manager, orgId, at);
  }
}
