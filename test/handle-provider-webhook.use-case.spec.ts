import { CashInOperation } from '../src/core/domain/cash-in-operation.entity';
import { CashInStatus } from '../src/core/domain/cash-in-status.enum';
import { HandleProviderWebhookUseCase } from '../src/core/use-cases/handle-provider-webhook.use-case';
import { CashInRepositoryPort } from '../src/ports/out/cash-in-repository.port';

/**
 * Repo in-memory que SIMULA la semántica de UPDLOCK: las transacciones
 * se serializan con un mutex, y findByIdForUpdate espera el lock antes
 * de leer — igual que MSSQL bloquearía la fila hasta el commit.
 */
class LockingInMemoryRepo implements CashInRepositoryPort {
  store = new Map<string, CashInOperation>();
  private mutex: Promise<void> = Promise.resolve();
  lockAcquisitions: string[] = [];

  async save(op: CashInOperation) {
    this.store.set(op.id, op);
    return op;
  }
  async findById(id: string) {
    return this.store.get(id) ?? null;
  }
  async findByIdempotencyKey(key: string) {
    for (const op of this.store.values())
      if (op.idempotencyKey === key) return op;
    return null;
  }

  async transaction<T>(
    work: (r: CashInRepositoryPort) => Promise<T>,
  ): Promise<T> {
    // Encadena sobre el mutex: la segunda tx no entra hasta que la
    // primera commitea (equivalente al UPDLOCK sobre la misma fila).
    const run = this.mutex.then(async () => {
      this.lockAcquisitions.push('acquired');
      return work(this);
    });
    this.mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  async findByIdForUpdate(id: string) {
    return this.findById(id);
  }
  async findStale(params: {
    statuses: import('../src/core/domain/cash-in-status.enum').CashInStatus[];
    olderThanMs: number;
    limit: number;
  }) {
    const threshold = Date.now() - params.olderThanMs;
    return [...this.store.values()]
      .filter(
        (op) =>
          params.statuses.includes(op.status) &&
          op.updatedAt.getTime() < threshold,
      )
      .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
      .slice(0, params.limit);
  }
}

const seedUncertain = async (repo: LockingInMemoryRepo) => {
  const op = CashInOperation.create({
    idempotencyKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeffff0002',
    userId: 'user-1',
    amount: 100,
  });
  op.markAsProcessing();
  op.markAsUncertain();
  await repo.save(op);
  return op;
};

describe('HandleProviderWebhookUseCase (webhooks concurrentes)', () => {
  it('resuelve UNCERTAIN -> COMPLETED vía webhook success', async () => {
    const repo = new LockingInMemoryRepo();
    const op = await seedUncertain(repo);
    const useCase = new HandleProviderWebhookUseCase(repo);

    const result = await useCase.execute({
      operationId: op.id,
      outcome: 'success',
    });
    expect(result.status).toBe(CashInStatus.COMPLETED);
  });

  it('dos webhooks simultáneos: el lock serializa, el segundo es no-op y NO revierte el estado final', async () => {
    const repo = new LockingInMemoryRepo();
    const op = await seedUncertain(repo);
    const useCase = new HandleProviderWebhookUseCase(repo);

    // Disparados a la vez, sin await intermedio: carrera real.
    const [r1, r2] = await Promise.all([
      useCase.execute({ operationId: op.id, outcome: 'success' }),
      useCase.execute({ operationId: op.id, outcome: 'failure' }),
    ]);

    // El primero en tomar el lock gana (success); el segundo relee
    // COMPLETED, detecta isFinal y hace no-op en lugar de pisar a FAILED.
    expect(r1.status).toBe(CashInStatus.COMPLETED);
    expect(r2.status).toBe(CashInStatus.COMPLETED);
    expect(repo.store.get(op.id)!.status).toBe(CashInStatus.COMPLETED);
    expect(repo.lockAcquisitions).toHaveLength(2);
  });

  it('webhook duplicado sobre estado final: idempotente, sin excepción', async () => {
    const repo = new LockingInMemoryRepo();
    const op = await seedUncertain(repo);
    const useCase = new HandleProviderWebhookUseCase(repo);

    await useCase.execute({ operationId: op.id, outcome: 'success' });
    const dup = await useCase.execute({
      operationId: op.id,
      outcome: 'success',
    });

    expect(dup.status).toBe(CashInStatus.COMPLETED);
  });

  it('operación inexistente -> NotFound', async () => {
    const repo = new LockingInMemoryRepo();
    const useCase = new HandleProviderWebhookUseCase(repo);
    await expect(
      useCase.execute({
        operationId: '00000000-0000-4000-8000-000000000000',
        outcome: 'success',
      }),
    ).rejects.toThrow(/not found/);
  });
});
