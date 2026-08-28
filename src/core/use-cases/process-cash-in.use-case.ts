import { Inject, Injectable, Logger } from '@nestjs/common';
import { CashInOperation } from '../domain/cash-in-operation.entity';
import {
  applyVerificationTimeout,
  applyVerifiedStatus,
} from '../domain/cash-in-resolution';
import { CashInStatus } from '../domain/cash-in-status.enum';
import {
  IdempotencyConflictError,
  IdempotencyKeyReuseError,
} from '../domain/errors';
import {
  CreateCashInCommand,
  CreateCashInPort,
} from '../../ports/in/create-cash-in.port';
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

/**
 * Cash-In con idempotencia multi-pod: lock distribuido por key,
 * lookup en BD bajo el lock, y regla de oro — PROCESSING/UNCERTAIN
 * nunca se re-cobra, solo se verifica. El unique index de BD es la
 * red de seguridad final si el lock expira.
 */
@Injectable()
export class ProcessCashInUseCase implements CreateCashInPort {
  private static readonly LOCK_TTL_MS = 30_000;
  private readonly logger = new Logger(ProcessCashInUseCase.name);

  constructor(
    @Inject(CASH_IN_REPOSITORY_PORT)
    private readonly repository: CashInRepositoryPort,
    @Inject(PAYMENT_PROVIDER_PORT)
    private readonly provider: PaymentProviderPort,
    @Inject(LOCK_SERVICE_PORT)
    private readonly lockService: LockServicePort,
  ) {}

  async execute(command: CreateCashInCommand): Promise<CashInOperation> {
    const lockKey = `cash-in:lock:${command.idempotencyKey}`;

    const token = await this.lockService.acquire(
      lockKey,
      ProcessCashInUseCase.LOCK_TTL_MS,
    );

    if (!token) {
      // Otro pod procesando: devolver estado si existe, si no 409.
      const existing = await this.repository.findByIdempotencyKey(
        command.idempotencyKey,
      );
      if (existing) return existing;
      throw new IdempotencyConflictError(command.idempotencyKey);
    }

    try {
      const existing = await this.repository.findByIdempotencyKey(
        command.idempotencyKey,
      );

      if (existing) {
        this.assertSamePayload(existing, command);
        return await this.resume(existing);
      }

      return await this.chargeNew(command);
    } finally {
      // Best-effort: si release falla, el TTL limpia el lock solo.
      await this.lockService
        .release(lockKey, token)
        .catch((err) =>
          this.logger.warn(`Failed to release lock ${lockKey}: ${err}`),
        );
    }
  }

  private async chargeNew(
    command: CreateCashInCommand,
  ): Promise<CashInOperation> {
    const operation = await this.repository.save(
      CashInOperation.create({
        idempotencyKey: command.idempotencyKey,
        userId: command.userId,
        amount: command.amount,
      }),
    );
    return this.charge(operation);
  }

  /** PROCESSING se persiste ANTES de llamar al provider (crash-safety). */
  private async charge(op: CashInOperation): Promise<CashInOperation> {
    op.markAsProcessing();
    const operation = await this.repository.save(op);

    try {
      const result = await this.provider.charge(operation);
      if (result.outcome === 'APPROVED') {
        operation.markAsCompleted();
      } else {
        operation.markAsFailed();
      }
    } catch (error: unknown) {
      if (error instanceof PaymentProviderTimeoutError) {
        this.logger.warn(
          `Provider timeout for ${operation.id}; marking UNCERTAIN`,
        );
        operation.markAsUncertain();
      } else {
        operation.markAsFailed();
      }
    }
    return this.repository.save(operation);
  }

  private async resume(op: CashInOperation): Promise<CashInOperation> {
    // Final: respuesta idempotente pura, sin tocar al provider.
    if (op.isFinal) return op;

    // PENDING: PROCESSING nunca se escribió → el provider nunca fue
    // llamado → es seguro cobrar.
    if (op.status === CashInStatus.PENDING) {
      this.logger.log(`Resuming PENDING operation ${op.id}: safe to charge`);
      return this.charge(op);
    }

    // PROCESSING | UNCERTAIN: posible cobro en vuelo → solo verificar.
    this.logger.log(
      `Operation ${op.id} is ${op.status}: verifying with provider, will NOT re-charge`,
    );
    return this.reconcile(op);
  }

  /** Resuelve PROCESSING/UNCERTAIN consultando al provider (solo lectura). */
  private async reconcile(op: CashInOperation): Promise<CashInOperation> {
    const before = op.status;
    try {
      const verified = await this.provider.verifyStatus(op.id);
      applyVerifiedStatus(op, verified);
      if (verified.status === 'NOT_FOUND') {
        this.logger.warn(
          `Provider has no record of ${op.id}; charge never happened -> FAILED`,
        );
      }
    } catch (error: unknown) {
      if (!(error instanceof PaymentProviderTimeoutError)) throw error;
      applyVerificationTimeout(op);
    }
    // Persistir solo si la transición realmente ocurrió.
    return op.status === before ? op : this.repository.save(op);
  }

  /** Misma key + payload distinto = mal uso del cliente, no idempotencia. */
  private assertSamePayload(
    existing: CashInOperation,
    command: CreateCashInCommand,
  ): void {
    if (
      existing.userId !== command.userId ||
      existing.amount !== command.amount
    ) {
      throw new IdempotencyKeyReuseError(command.idempotencyKey);
    }
  }
}
