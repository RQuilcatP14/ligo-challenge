import { CashInOperation } from '../../../core/domain/cash-in-operation.entity';
import { CashInOperationOrmEntity } from './cash-in-operation.orm-entity';

export class CashInOperationMapper {
  static toDomain(orm: CashInOperationOrmEntity): CashInOperation {
    return CashInOperation.reconstitute({
      id: orm.id,
      idempotencyKey: orm.idempotencyKey,
      userId: orm.userId,
      amount: orm.amount,
      status: orm.status,
      createdAt: orm.createdAt,
      updatedAt: orm.updatedAt,
    });
  }

  static toOrm(domain: CashInOperation): CashInOperationOrmEntity {
    const orm = new CashInOperationOrmEntity();
    orm.id = domain.id;
    orm.idempotencyKey = domain.idempotencyKey;
    orm.userId = domain.userId;
    orm.amount = domain.amount;
    orm.status = domain.status;
    orm.createdAt = domain.createdAt;
    orm.updatedAt = domain.updatedAt;
    return orm;
  }
}
