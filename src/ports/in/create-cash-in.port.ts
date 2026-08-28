import { CashInOperation } from '../../core/domain/cash-in-operation.entity';

export interface CreateCashInCommand {
  idempotencyKey: string;
  userId: string;
  amount: number;
}

/**
 * Puerto de entrada (driving port).
 * Lo implementa el use case; lo consume el adapter HTTP.
 */
export interface CreateCashInPort {
  execute(command: CreateCashInCommand): Promise<CashInOperation>;
}

/** Token de inyección (las interfaces no existen en runtime). */
export const CREATE_CASH_IN_PORT = Symbol('CreateCashInPort');
