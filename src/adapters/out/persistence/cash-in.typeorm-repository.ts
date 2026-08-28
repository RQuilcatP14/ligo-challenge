import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, LessThan, Repository } from 'typeorm';
import { CashInOperation } from '../../../core/domain/cash-in-operation.entity';
import { CashInStatus } from '../../../core/domain/cash-in-status.enum';
import { CashInRepositoryPort } from '../../../ports/out/cash-in-repository.port';
import { CashInOperationMapper } from './cash-in-operation.mapper';
import { CashInOperationOrmEntity } from './cash-in-operation.orm-entity';

@Injectable()
export class CashInTypeOrmRepository implements CashInRepositoryPort {
  constructor(
    @InjectRepository(CashInOperationOrmEntity)
    private readonly repo: Repository<CashInOperationOrmEntity>,
  ) {}

  async save(operation: CashInOperation): Promise<CashInOperation> {
    try {
      const saved = await this.repo.save(
        CashInOperationMapper.toOrm(operation),
      );
      return CashInOperationMapper.toDomain(saved);
    } catch (error: unknown) {
      // 2601/2627: unique index (carrera de idempotencia) → devolver la existente.
      if (this.isUniqueViolation(error)) {
        const existing = await this.findByIdempotencyKey(
          operation.idempotencyKey,
        );
        if (existing) return existing;
      }
      throw error;
    }
  }

  async findById(id: string): Promise<CashInOperation | null> {
    const found = await this.repo.findOne({ where: { id } });
    return found ? CashInOperationMapper.toDomain(found) : null;
  }

  async findByIdempotencyKey(key: string): Promise<CashInOperation | null> {
    const found = await this.repo.findOne({ where: { idempotencyKey: key } });
    return found ? CashInOperationMapper.toDomain(found) : null;
  }

  async transaction<T>(
    work: (txRepo: CashInTypeOrmRepository) => Promise<T>,
  ): Promise<T> {
    return this.repo.manager.transaction(async (em: EntityManager) => {
      const txRepo = new CashInTypeOrmRepository(
        em.getRepository(CashInOperationOrmEntity),
      );
      return work(txRepo);
    });
  }

  /** SELECT ... WITH (UPDLOCK, ROWLOCK); requiere transacción. */
  async findByIdForUpdate(id: string): Promise<CashInOperation | null> {
    const found = await this.repo
      .createQueryBuilder('op')
      .setLock('pessimistic_write')
      .where('op.id = :id', { id })
      .getOne();
    return found ? CashInOperationMapper.toDomain(found) : null;
  }

  /** Scan sin lock; el lock por fila se toma al resolver cada una. */
  async findStale(params: {
    statuses: CashInStatus[];
    olderThanMs: number;
    limit: number;
  }): Promise<CashInOperation[]> {
    const threshold = new Date(Date.now() - params.olderThanMs);
    const rows = await this.repo.find({
      where: {
        status: In(params.statuses),
        updatedAt: LessThan(threshold),
      },
      order: { updatedAt: 'ASC' },
      take: params.limit,
    });
    return rows.map(CashInOperationMapper.toDomain);
  }

  private isUniqueViolation(error: unknown): boolean {
    const number =
      (error as { number?: number; driverError?: { number?: number } })
        ?.number ??
      (error as { driverError?: { number?: number } })?.driverError?.number;
    return number === 2601 || number === 2627;
  }
}
