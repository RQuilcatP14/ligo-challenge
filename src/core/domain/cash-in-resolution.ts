import { CashInOperation } from './cash-in-operation.entity';
import { CashInStatus } from './cash-in-status.enum';
import { VerifyStatusResult } from '../../ports/out/payment-provider.port';

export type ResolutionOutcome =
  'COMPLETED' | 'FAILED' | 'STILL_UNCERTAIN' | 'ALREADY_FINAL';

/**
 * Tabla de decisión compartida (retry del cliente + job de
 * reconciliación): APPROVED→COMPLETED; DECLINED→FAILED;
 * NOT_FOUND→FAILED (el intento nunca llegó: política conservadora,
 * no re-cobrar); PENDING→sigue sin certeza (PROCESSING pasa a
 * UNCERTAIN).
 */
export function applyVerifiedStatus(
  op: CashInOperation,
  verified: VerifyStatusResult,
): ResolutionOutcome {
  if (op.isFinal) return 'ALREADY_FINAL';

  switch (verified.status) {
    case 'APPROVED':
      op.markAsCompleted();
      return 'COMPLETED';

    case 'DECLINED':
    case 'NOT_FOUND':
      op.markAsFailed();
      return 'FAILED';

    case 'PENDING':
      if (op.status === CashInStatus.PROCESSING) {
        op.markAsUncertain();
      }
      return 'STILL_UNCERTAIN';
  }
}

/** Mismo tratamiento cuando la VERIFICACIÓN falló (timeout del provider). */
export function applyVerificationTimeout(
  op: CashInOperation,
): ResolutionOutcome {
  if (op.isFinal) return 'ALREADY_FINAL';
  if (op.status === CashInStatus.PROCESSING) {
    op.markAsUncertain();
  }
  return 'STILL_UNCERTAIN';
}
