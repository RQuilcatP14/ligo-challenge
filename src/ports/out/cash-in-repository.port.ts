import { CashInOperation } from '../../core/domain/cash-in-operation.entity';
import { CashInStatus } from '../../core/domain/cash-in-status.enum';

/**
 * Puerto de salida (driven port).
 * El core depende de esta abstracción; TypeORM/MSSQL es un detalle
 * implementado en adapters/out/persistence.
 */
export interface CashInRepositoryPort {
  save(operation: CashInOperation): Promise<CashInOperation>;
  findById(id: string): Promise<CashInOperation | null>;
  findByIdempotencyKey(key: string): Promise<CashInOperation | null>;

  /** Ejecuta `work` en una transacción; el repo del callback está ligado a ella. */
  transaction<T>(
    work: (txRepo: CashInRepositoryPort) => Promise<T>,
  ): Promise<T>;

  /**
   * Lectura con bloqueo pesimista (MSSQL: WITH (UPDLOCK, ROWLOCK)).
   * Solo válido dentro de transaction().
   */
  findByIdForUpdate(id: string): Promise<CashInOperation | null>;

  /**
   * Operaciones "atascadas": en alguno de `statuses` y sin actualizarse
   * hace más de `olderThanMs`. Ordenadas de más vieja a más nueva.
   * Alimenta al job de reconciliación.
   */
  findStale(params: {
    statuses: CashInStatus[];
    olderThanMs: number;
    limit: number;
  }): Promise<CashInOperation[]>;
}

export const CASH_IN_REPOSITORY_PORT = Symbol('CashInRepositoryPort');
