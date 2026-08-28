import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { CashInOperation } from '../domain/cash-in-operation.entity';
import {
  CASH_IN_REPOSITORY_PORT,
  CashInRepositoryPort,
} from '../../ports/out/cash-in-repository.port';

export interface ProviderWebhookCommand {
  operationId: string;
  outcome: 'success' | 'failure';
}

export const HANDLE_WEBHOOK_PORT = Symbol('HandleWebhookPort');

export interface HandleWebhookPort {
  execute(command: ProviderWebhookCommand): Promise<CashInOperation>;
}

/**
 * Webhooks concurrentes: transacción + UPDLOCK por fila. El primero
 * transiciona y commitea; el segundo espera el lock, relee el estado
 * ya final y hace no-op.
 */
@Injectable()
export class HandleProviderWebhookUseCase implements HandleWebhookPort {
  private readonly logger = new Logger(HandleProviderWebhookUseCase.name);

  constructor(
    @Inject(CASH_IN_REPOSITORY_PORT)
    private readonly repository: CashInRepositoryPort,
  ) {}

  async execute(command: ProviderWebhookCommand): Promise<CashInOperation> {
    return this.repository.transaction(async (txRepo) => {
      const operation = await txRepo.findByIdForUpdate(command.operationId);

      if (!operation) {
        throw new NotFoundException(
          `Cash-in operation ${command.operationId} not found`,
        );
      }

      // Idempotencia de webhook: si ya es final, no-op.
      if (operation.isFinal) {
        this.logger.log(
          `Webhook for ${operation.id} ignored: already ${operation.status}`,
        );
        return operation;
      }

      if (command.outcome === 'success') {
        operation.markAsCompleted();
      } else {
        operation.markAsFailed();
      }

      return txRepo.save(operation);
    });
  }
}
