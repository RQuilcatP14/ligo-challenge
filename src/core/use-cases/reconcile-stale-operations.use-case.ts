import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  applyVerificationTimeout,
  applyVerifiedStatus,
  ResolutionOutcome,
} from '../domain/cash-in-resolution';
import { CashInStatus } from '../domain/cash-in-status.enum';
import {
  CASH_IN_REPOSITORY_PORT,
  CashInRepositoryPort,
} from '../../ports/out/cash-in-repository.port';
import {
  LOCK_SERVICE_PORT,
  LockServicePort,
} from '../../ports/out/lock-service.port';
import {
  PAYMENT_PROVIDER_PORT,
  PaymentProviderPort,
  PaymentProviderTimeoutError,
} from '../../ports/out/payment-provider.port';

export interface ReconciliationSummary {
  scanned: number;
  completed: number;
  failed: number;
  stillUncertain: number;
  skipped: number; // resueltas por otro actor entre el scan y el lock
  errors: number;
}

export const RECONCILE_STALE_OPERATIONS_PORT = Symbol(
  'ReconcileStaleOperationsPort',
);

export interface ReconcileStaleOperationsPort {
  execute(): Promise<ReconciliationSummary>;
}

/**
 * Complemento pull de los webhooks: resuelve operaciones atascadas en
 * PROCESSING/UNCERTAIN cuando el webhook nunca llegó. Cada fila se
 * resuelve bajo transacción + UPDLOCK releyendo el estado, así una
 * carrera con un webhook termina en no-op. Nunca llama a charge().
 */
@Injectable()
export class ReconcileStaleOperationsUseCase implements ReconcileStaleOperationsPort {
  private static readonly JOB_LOCK_KEY = 'cash-in:reconciliation:job';
  private static readonly JOB_LOCK_TTL_MS = 55_000;
  private static readonly STALE_AFTER_MS = 60_000; // > timeout del provider
  private static readonly BATCH_SIZE = 50;

  private readonly logger = new Logger(ReconcileStaleOperationsUseCase.name);

  constructor(
    @Inject(CASH_IN_REPOSITORY_PORT)
    private readonly repository: CashInRepositoryPort,
    @Inject(PAYMENT_PROVIDER_PORT)
    private readonly provider: PaymentProviderPort,
    @Inject(LOCK_SERVICE_PORT)
    private readonly lockService: LockServicePort,
  ) {}

  async execute(): Promise<ReconciliationSummary> {
    const summary: ReconciliationSummary = {
      scanned: 0,
      completed: 0,
      failed: 0,
      stillUncertain: 0,
      skipped: 0,
      errors: 0,
    };

    // Lock de job = eficiencia (un pod por tick); la corrección la
    // garantiza el UPDLOCK por fila.
    const token = await this.lockService.acquire(
      ReconcileStaleOperationsUseCase.JOB_LOCK_KEY,
      ReconcileStaleOperationsUseCase.JOB_LOCK_TTL_MS,
    );
    if (!token) {
      this.logger.debug('Reconciliation already running on another pod');
      return summary;
    }

    try {
      const stale = await this.repository.findStale({
        statuses: [CashInStatus.PROCESSING, CashInStatus.UNCERTAIN],
        olderThanMs: ReconcileStaleOperationsUseCase.STALE_AFTER_MS,
        limit: ReconcileStaleOperationsUseCase.BATCH_SIZE,
      });
      summary.scanned = stale.length;

      for (const candidate of stale) {
        try {
          const outcome = await this.reconcileOne(candidate.id);
          this.count(summary, outcome);
        } catch (error) {
          // Una fila con problemas no aborta el batch.
          summary.errors++;
          this.logger.error(
            `Failed to reconcile operation ${candidate.id}: ${error}`,
          );
        }
      }

      if (summary.scanned > 0) {
        this.logger.log(`Reconciliation run: ${JSON.stringify(summary)}`);
      }
      return summary;
    } finally {
      await this.lockService
        .release(ReconcileStaleOperationsUseCase.JOB_LOCK_KEY, token)
        .catch(() => undefined);
    }
  }

  /** Una operación por transacción: lock de fila corto. */
  private async reconcileOne(operationId: string): Promise<ResolutionOutcome> {
    return this.repository.transaction(async (txRepo) => {
      // Releer bajo lock: un webhook pudo ganar la carrera.
      const op = await txRepo.findByIdForUpdate(operationId);
      if (!op || op.isFinal) {
        return 'ALREADY_FINAL';
      }

      let outcome: ResolutionOutcome;
      try {
        const verified = await this.provider.verifyStatus(op.id);
        outcome = applyVerifiedStatus(op, verified);
      } catch (error) {
        if (error instanceof PaymentProviderTimeoutError) {
          outcome = applyVerificationTimeout(op);
        } else {
          throw error;
        }
      }

      await txRepo.save(op);
      return outcome;
    });
  }

  private count(s: ReconciliationSummary, outcome: ResolutionOutcome): void {
    if (outcome === 'COMPLETED') s.completed++;
    else if (outcome === 'FAILED') s.failed++;
    else if (outcome === 'STILL_UNCERTAIN') s.stillUncertain++;
    else s.skipped++;
  }
}
