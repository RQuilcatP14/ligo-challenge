import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  RECONCILE_STALE_OPERATIONS_PORT,
  ReconcileStaleOperationsPort,
} from '../../../core/use-cases/reconcile-stale-operations.use-case';

/** Driving adapter no-HTTP: el tick del cron dispara el caso de uso. */
@Injectable()
export class ReconciliationScheduler {
  private readonly logger = new Logger(ReconciliationScheduler.name);
  private readonly enabled: boolean;

  constructor(
    @Inject(RECONCILE_STALE_OPERATIONS_PORT)
    private readonly reconcile: ReconcileStaleOperationsPort,
    config: ConfigService,
  ) {
    this.enabled =
      config.get<string>('RECONCILIATION_ENABLED', 'true') === 'true';
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async run(): Promise<void> {
    if (!this.enabled) return;
    try {
      await this.reconcile.execute();
    } catch (error) {
      // El cron nunca debe tumbar el proceso.
      this.logger.error(`Reconciliation tick failed: ${error}`);
    }
  }
}
