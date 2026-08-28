import { randomUUID } from 'crypto';
import { CashInStatus } from './cash-in-status.enum';

/**
 * Entidad de dominio pura (sin TypeORM/NestJS): protege las
 * invariantes de monto positivo y transiciones de estado válidas.
 */
export class CashInOperation {
  private constructor(
    public readonly id: string,
    public readonly idempotencyKey: string,
    public readonly userId: string,
    public readonly amount: number,
    private _status: CashInStatus,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  get status(): CashInStatus {
    return this._status;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  /** Factory para nuevas operaciones (estado inicial: PENDING). */
  static create(props: {
    idempotencyKey: string;
    userId: string;
    amount: number;
  }): CashInOperation {
    if (props.amount <= 0) {
      throw new Error('Cash-in amount must be greater than zero');
    }
    const now = new Date();
    return new CashInOperation(
      randomUUID(),
      props.idempotencyKey,
      props.userId,
      props.amount,
      CashInStatus.PENDING,
      now,
      now,
    );
  }

  /** Rehidratación desde persistencia. */
  static reconstitute(props: {
    id: string;
    idempotencyKey: string;
    userId: string;
    amount: number;
    status: CashInStatus;
    createdAt: Date;
    updatedAt: Date;
  }): CashInOperation {
    return new CashInOperation(
      props.id,
      props.idempotencyKey,
      props.userId,
      props.amount,
      props.status,
      props.createdAt,
      props.updatedAt,
    );
  }

  markAsProcessing(): void {
    this.transition(CashInStatus.PROCESSING, [CashInStatus.PENDING]);
  }

  markAsCompleted(): void {
    this.transition(CashInStatus.COMPLETED, [
      CashInStatus.PROCESSING,
      CashInStatus.UNCERTAIN,
    ]);
  }

  markAsFailed(): void {
    this.transition(CashInStatus.FAILED, [
      CashInStatus.PENDING,
      CashInStatus.PROCESSING,
      CashInStatus.UNCERTAIN,
    ]);
  }

  /** El proveedor no dio respuesta concluyente: queda pendiente de reconciliación. */
  markAsUncertain(): void {
    this.transition(CashInStatus.UNCERTAIN, [CashInStatus.PROCESSING]);
  }

  get isFinal(): boolean {
    return (
      this._status === CashInStatus.COMPLETED ||
      this._status === CashInStatus.FAILED
    );
  }

  private transition(next: CashInStatus, allowedFrom: CashInStatus[]): void {
    if (!allowedFrom.includes(this._status)) {
      throw new Error(`Invalid status transition: ${this._status} -> ${next}`);
    }
    this._status = next;
    this._updatedAt = new Date();
  }
}
