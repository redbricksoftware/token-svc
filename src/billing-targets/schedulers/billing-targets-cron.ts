import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { BillingTargetCadenceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { tryAcquireCronLease } from '../../shared/cron-leader.helper.js';
import { startOfDayUTC, startOfIsoWeekUTC, startOfMonthUTC } from '../../shared/period.helpers.js';
import { REDIS_CLIENT } from '../../shared/redis.client.js';
import { BillingTargetsService } from '../services/billing-targets.service.js';

@Injectable()
export class BillingTargetsCron {
  private readonly logger = new Logger(BillingTargetsCron.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    private readonly targets: BillingTargetsService,
  ) {}

  @Cron('15 1 * * *')
  async runScheduled(now: Date = new Date()): Promise<void> {
    if (!(await tryAcquireCronLease(this.redis, 'billing-targets-cron', 30 * 60 * 1000, this.logger))) {
      return;
    }
    try {
      const active = await this.targets.listActiveTargets();
      let cachedActiveOrgIds: string[] | null = null;

      for (const target of active) {
        if (target.cadence === BillingTargetCadenceENUM.MANUAL) continue;
        let from: Date | null = null;
        let to: Date | null = null;
        if (target.cadence === BillingTargetCadenceENUM.DAILY) {
          to = startOfDayUTC(now);
          from = new Date(to.getTime() - 24 * 60 * 60 * 1000);
        } else if (target.cadence === BillingTargetCadenceENUM.WEEKLY && now.getUTCDay() === 1) {
          to = startOfIsoWeekUTC(now);
          from = new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000);
        } else if (target.cadence === BillingTargetCadenceENUM.MONTHLY && now.getUTCDate() === 1) {
          to = startOfMonthUTC(now);
          from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - 1, 1));
        }
        if (!from || !to) continue;

        let orgIds: string[];
        if (target.orgId) {
          orgIds = [target.orgId];
        } else {
          if (cachedActiveOrgIds === null) {
            const orgs = await this.orgRepo.find({ where: { isActive: true }, select: { id: true } });
            cachedActiveOrgIds = orgs.map((o) => o.id);
          }
          orgIds = cachedActiveOrgIds;
        }

        for (const orgId of orgIds) {
          try {
            await this.targets.submit(target.id, {
              orgId,
              from: from.toISOString(),
              to: to.toISOString(),
            });
          } catch (err) {
            this.logger.warn(`BillingTargetsCron target=${target.id} org=${orgId} failed: ${String(err)}`);
          }
        }
      }
    } catch (err) {
      this.logger.error(`BillingTargetsCron failed: ${String(err)}`);
    }
  }
}
