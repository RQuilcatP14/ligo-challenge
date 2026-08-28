import { CashInOperation } from '../src/core/domain/cash-in-operation.entity';
import { CashInStatus } from '../src/core/domain/cash-in-status.enum';
import { ReconcileStaleOperationsUseCase } from '../src/core/use-cases/reconcile-stale-operations.use-case';
import { CashInRepositoryPort } from '../src/ports/out/cash-in-repository.port';
import { LockServicePort } from '../src/ports/out/lock-service.port';
import {
  ChargeResult,
  PaymentProviderPort,
  PaymentProviderTimeoutError,
  VerifyStatusResult,
} from '../src/ports/out/payment-provider.port';

class InMemoryRepo implements CashInRepositoryPort {
  store = new Map<string, CashInOperation>();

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
  async transaction<T>(work: (r: CashInRepositoryPort) => Promise<T>) {
    return work(this);
  }
  async findByIdForUpdate(id: string) {
    return this.findById(id);
  }
  async findStale(params: {
    statuses: CashInStatus[];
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

class LockStub implements LockServicePort {
  grantLock = true;
  async acquire() {
    return this.grantLock ? 'job-token' : null;
  }
  async release() {}
}

class ProviderStub implements PaymentProviderPort {
  chargeCalls = 0;
  verifyCalls: string[] = [];
  verifyResponses = new Map<string, VerifyStatusResult | 'timeout' | 'boom'>();

  async charge(): Promise<ChargeResult> {
    this.chargeCalls++;
    return { outcome: 'APPROVED', providerRef: 'x' };
  }
  async verifyStatus(id: string): Promise<VerifyStatusResult> {
    this.verifyCalls.push(id);
    const r = this.verifyResponses.get(id) ?? { status: 'PENDING' };
    if (r === 'timeout') throw new PaymentProviderTimeoutError();
    if (r === 'boom') throw new Error('provider exploded');
    return r;
  }
}

/** Crea una operación "vieja" (updatedAt en el pasado) en el estado dado. */
const seedStale = (
  repo: InMemoryRepo,
  status: CashInStatus,
  ageMs = 120_000,
) => {
  const op = CashInOperation.reconstitute({
    id: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
    userId: 'user-1',
    amount: 100,
    status,
    createdAt: new Date(Date.now() - ageMs - 1000),
    updatedAt: new Date(Date.now() - ageMs),
  });
  repo.store.set(op.id, op);
  return op;
};

const setup = () => {
  const repo = new InMemoryRepo();
  const provider = new ProviderStub();
  const lock = new LockStub();
  const useCase = new ReconcileStaleOperationsUseCase(repo, provider, lock);
  return { repo, provider, lock, useCase };
};

describe('ReconcileStaleOperationsUseCase', () => {
  it('resuelve UNCERTAIN→COMPLETED y PROCESSING→FAILED según verifyStatus, sin llamar charge() jamás', async () => {
    const { repo, provider, useCase } = setup();
    const a = seedStale(repo, CashInStatus.UNCERTAIN);
    const b = seedStale(repo, CashInStatus.PROCESSING);
    provider.verifyResponses.set(a.id, {
      status: 'APPROVED',
      providerRef: 'p',
    });
    provider.verifyResponses.set(b.id, { status: 'DECLINED', reason: 'r' });

    const summary = await useCase.execute();

    expect(summary).toMatchObject({ scanned: 2, completed: 1, failed: 1 });
    expect(repo.store.get(a.id)!.status).toBe(CashInStatus.COMPLETED);
    expect(repo.store.get(b.id)!.status).toBe(CashInStatus.FAILED);
    expect(provider.chargeCalls).toBe(0);
  });

  it('solo toma operaciones VIEJAS: una PROCESSING reciente no se toca', async () => {
    const { repo, provider, useCase } = setup();
    seedStale(repo, CashInStatus.PROCESSING, 120_000); // vieja
    const recent = seedStale(repo, CashInStatus.PROCESSING, 1_000); // 1s

    const summary = await useCase.execute();

    expect(summary.scanned).toBe(1);
    expect(provider.verifyCalls).not.toContain(recent.id);
  });

  it('PROCESSING viejo + provider aún PENDING → pasa a UNCERTAIN (queda para el próximo tick)', async () => {
    const { repo, useCase } = setup();
    const op = seedStale(repo, CashInStatus.PROCESSING);

    const summary = await useCase.execute();

    expect(summary.stillUncertain).toBe(1);
    expect(repo.store.get(op.id)!.status).toBe(CashInStatus.UNCERTAIN);
  });

  it('carrera con webhook: si la fila quedó final entre el scan y el lock, es no-op (skipped) y no consulta al provider', async () => {
    const { repo, provider, useCase } = setup();
    const op = seedStale(repo, CashInStatus.UNCERTAIN);

    // Simula el webhook ganando la carrera: intercepta la relectura
    // bajo lock y resuelve la operación justo antes.
    const original = repo.findByIdForUpdate.bind(repo);
    repo.findByIdForUpdate = async (id: string) => {
      const row = await original(id);
      if (row && !row.isFinal) row.markAsCompleted(); // webhook llegó "antes"
      return row;
    };

    const summary = await useCase.execute();

    expect(summary).toMatchObject({ scanned: 1, skipped: 1 });
    expect(provider.verifyCalls).toHaveLength(0);
    expect(repo.store.get(op.id)!.status).toBe(CashInStatus.COMPLETED);
  });

  it('una fila que explota no aborta el batch: las demás se procesan', async () => {
    const { repo, provider, useCase } = setup();
    const bad = seedStale(repo, CashInStatus.UNCERTAIN, 180_000);
    const good = seedStale(repo, CashInStatus.UNCERTAIN, 120_000);
    provider.verifyResponses.set(bad.id, 'boom');
    provider.verifyResponses.set(good.id, {
      status: 'APPROVED',
      providerRef: 'p',
    });

    const summary = await useCase.execute();

    expect(summary).toMatchObject({ scanned: 2, errors: 1, completed: 1 });
    expect(repo.store.get(good.id)!.status).toBe(CashInStatus.COMPLETED);
    expect(repo.store.get(bad.id)!.status).toBe(CashInStatus.UNCERTAIN);
  });

  it('verify timeout durante el job: UNCERTAIN sigue UNCERTAIN, sin error', async () => {
    const { repo, provider, useCase } = setup();
    const op = seedStale(repo, CashInStatus.UNCERTAIN);
    provider.verifyResponses.set(op.id, 'timeout');

    const summary = await useCase.execute();

    expect(summary).toMatchObject({ stillUncertain: 1, errors: 0 });
    expect(repo.store.get(op.id)!.status).toBe(CashInStatus.UNCERTAIN);
  });

  it('lock de job no obtenido (otro pod reconciliando) → no escanea nada', async () => {
    const { repo, provider, lock, useCase } = setup();
    seedStale(repo, CashInStatus.UNCERTAIN);
    lock.grantLock = false;

    const summary = await useCase.execute();

    expect(summary.scanned).toBe(0);
    expect(provider.verifyCalls).toHaveLength(0);
  });
});
