import { CashInOperation } from '../../core/domain/cash-in-operation.entity';

export type ChargeResult =
  | { outcome: 'APPROVED'; providerRef: string }
  | { outcome: 'DECLINED'; reason: string };

/**
 * Resultado de consultar el estado REAL de un cobro en el provider:
 *  - APPROVED / DECLINED: concluyente.
 *  - PENDING: el provider aún lo está procesando (no concluyente).
 *  - NOT_FOUND: el provider nunca registró este intento → el cobro
 *    no ocurrió (el request original murió antes de llegar).
 */
export type VerifyStatusResult =
  | { status: 'APPROVED'; providerRef: string }
  | { status: 'DECLINED'; reason: string }
  | { status: 'PENDING' }
  | { status: 'NOT_FOUND' };

/**
 * Error semántico: el provider NO respondió de forma concluyente
 * (timeout de red, 504, conexión cortada a mitad de request).
 * No sabemos si el cobro ocurrió → la operación pasa a UNCERTAIN.
 */
export class PaymentProviderTimeoutError extends Error {
  constructor(cause?: unknown) {
    super('Payment provider did not respond conclusively');
    this.name = 'PaymentProviderTimeoutError';
    this.cause = cause;
  }
}

export interface PaymentProviderPort {
  /**
   * Contrato: resuelve con APPROVED/DECLINED solo si hay respuesta
   * concluyente. Lanza PaymentProviderTimeoutError en caso ambiguo.
   * Un error HTTP 4xx del provider ES concluyente (DECLINED), no timeout.
   */
  charge(operation: CashInOperation): Promise<ChargeResult>;

  /**
   * Consulta idempotente y de solo lectura: NUNCA dispara un cobro.
   * Se usa para resolver operaciones PROCESSING/UNCERTAIN sin riesgo
   * de doble cargo. Puede lanzar PaymentProviderTimeoutError.
   */
  verifyStatus(operationId: string): Promise<VerifyStatusResult>;
}

export const PAYMENT_PROVIDER_PORT = Symbol('PaymentProviderPort');
