import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { CashInOperation } from '../../../core/domain/cash-in-operation.entity';
import {
  ChargeResult,
  PaymentProviderPort,
  PaymentProviderTimeoutError,
  VerifyStatusResult,
} from '../../../ports/out/payment-provider.port';

/**
 * Adapter de desarrollo: simula el Payment Provider según el monto.
 *   amount termina en .99 → DECLINED
 *   amount termina en .13 → timeout en charge (UNCERTAIN)
 *   resto                 → APPROVED
 * Registra los cobros "vistos" para que verifyStatus sea coherente.
 */
@Injectable()
export class FakePaymentProviderAdapter implements PaymentProviderPort {
  private readonly seen = new Map<string, VerifyStatusResult>();

  async charge(operation: CashInOperation): Promise<ChargeResult> {
    const cents = Math.round(operation.amount * 100) % 100;

    if (cents === 13) {
      // El provider aprobó pero la respuesta se perdió: verifyStatus lo revela.
      this.seen.set(operation.id, {
        status: 'APPROVED',
        providerRef: randomUUID(),
      });
      throw new PaymentProviderTimeoutError();
    }
    if (cents === 99) {
      const result: ChargeResult = {
        outcome: 'DECLINED',
        reason: 'insufficient_funds',
      };
      this.seen.set(operation.id, {
        status: 'DECLINED',
        reason: result.reason,
      });
      return result;
    }
    const result: ChargeResult = {
      outcome: 'APPROVED',
      providerRef: randomUUID(),
    };
    this.seen.set(operation.id, {
      status: 'APPROVED',
      providerRef: result.providerRef,
    });
    return result;
  }

  async verifyStatus(operationId: string): Promise<VerifyStatusResult> {
    return this.seen.get(operationId) ?? { status: 'NOT_FOUND' };
  }
}
