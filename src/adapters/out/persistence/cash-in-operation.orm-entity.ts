import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { CashInStatus } from '../../../core/domain/cash-in-status.enum';

/**
 * Persistencia MSSQL: uniqueidentifier para UUIDs; status como
 * varchar (TypeORM no soporta enum en MSSQL y no usamos catálogo);
 * amount decimal(18,2) con transformer (nunca float para dinero).
 */
@Entity('cash_in_operations')
export class CashInOperationOrmEntity {
  @PrimaryColumn('uniqueidentifier')
  id: string;

  @Index('UQ_cash_in_idempotency_key', { unique: true })
  @Column({ type: 'uniqueidentifier', name: 'idempotency_key' })
  idempotencyKey: string;

  @Index('IX_cash_in_user_id')
  @Column({ type: 'varchar', length: 64, name: 'user_id' })
  userId: string;

  @Column({
    type: 'decimal',
    precision: 18,
    scale: 2,
    transformer: {
      to: (value: number): number => value,
      from: (value: string | number): number => Number(value),
    },
  })
  amount: number;

  @Column({ type: 'varchar', length: 20 })
  status: CashInStatus;

  @CreateDateColumn({ type: 'datetime2', name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'datetime2', name: 'updated_at' })
  updatedAt: Date;
}
