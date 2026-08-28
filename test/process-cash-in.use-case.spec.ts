import { CashInOperation } from '../src/core/domain/cash-in-operation.entity';
import { CashInStatus } from '../src/core/domain/cash-in-status.enum';
import {
  IdempotencyConflictError,
  IdempotencyKeyReuseError,
} from '../src/core/domain/errors';
import { ProcessCashInUseCase } from '../src/core/use-cases/process-cash-in.use-case';
import { CashInRepositoryPort } from '../src/ports/out/cash-in-repository.port';
import { LockServicePort } from '../src/ports/out/lock-service.port';
import {
  ChargeResult,
  PaymentProviderPort,
  PaymentProviderTimeoutError,
  VerifyStatusResult,
} from '../src/ports/out/payment-provider.port';

// ── Test doubles ────────────────────────────────────────────────────

class InMemoryRepo implements CashInRepositoryPort {
  store = new Map<string, CashInOperation>();
  persistedStatusLog: CashInStatus[] = [];

  async save(op: CashInOperation) {
    this.persistedStatusLog.push(op.status);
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

class LockStub implements LockServicePort {
  grantLock = true;
  acquired: string[] = [];
  released: string[] = [];

  async acquire(key: string) {
    if (!this.grantLock) return null;
    this.acquired.push(key);
    return `token-${this.acquired.length}`;
  }
  async release(key: string) {
    this.released.push(key);
  }
}

class ProviderStub implements PaymentProviderPort {
  chargeCalls = 0;
  verifyCalls = 0;
  chargeBehavior: 'approve' | 'decline' | 'timeout' = 'approve';
  verifyBehavior: VerifyStatusResult | 'timeout' = { status: 'NOT_FOUND' };

  async charge(_op: CashInOperation): Promise<ChargeResult> {
    this.chargeCalls++;
    if (this.chargeBehavior === 'timeout')
      throw new PaymentProviderTimeoutError();
    if (this.chargeBehavior === 'decline')
      return { outcome: 'DECLINED', reason: 'insufficient_funds' };
    return { outcome: 'APPROVED', providerRef: 'prov-123' };
  }

  async verifyStatus(_id: string): Promise<VerifyStatusResult> {
    this.verifyCalls++;
    if (this.verifyBehavior === 'timeout')
      throw new PaymentProviderTimeoutError();
    return this.verifyBehavior;
  }
}

const KEY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeffff0001';
const cmd = { idempotencyKey: KEY, userId: 'user-1', amount: 100 };

const setup = () => {
  const repo = new InMemoryRepo();
  const provider = new ProviderStub();
  const lock = new LockStub();
  const useCase = new ProcessCashInUseCase(repo, provider, lock);
  return { repo, provider, lock, useCase };
};

/** Siembra una operación ya persistida en el estado indicado. */
const seed = async (repo: InMemoryRepo, status: CashInStatus) => {
  const op = CashInOperation.create({ ...cmd });
  if (status !== CashInStatus.PENDING) op.markAsProcessing();
  if (status === CashInStatus.UNCERTAIN) op.markAsUncertain();
  if (status === CashInStatus.COMPLETED) op.markAsCompleted();
  if (status === CashInStatus.FAILED) op.markAsFailed();
  repo.store.set(op.id, op); // sin pasar por el log de saves
  return op;
};

// ── Specs ───────────────────────────────────────────────────────────

describe('ProcessCashInUseCase — lock distribuido', () => {
  it('adquiere el lock con la idempotencyKey y lo libera al terminar (happy path)', async () => {
    const { useCase, lock } = setup();
    await useCase.execute(cmd);
    expect(lock.acquired).toEqual([`cash-in:lock:${KEY}`]);
    expect(lock.released).toEqual([`cash-in:lock:${KEY}`]);
  });

  it('libera el lock incluso si el flujo lanza excepción', async () => {
    const { useCase, lock, repo } = setup();
    await seed(repo, CashInStatus.PENDING);
    // payload distinto con la misma key → IdempotencyKeyReuseError
    await expect(useCase.execute({ ...cmd, amount: 999 })).rejects.toThrow(
      IdempotencyKeyReuseError,
    );
    expect(lock.released).toHaveLength(1);
  });

  it('lock NO obtenido + registro existente en BD → devuelve estado actual sin cobrar', async () => {
    const { useCase, lock, repo, provider } = setup();
    lock.grantLock = false;
    const op = await seed(repo, CashInStatus.PROCESSING);

    const result = await useCase.execute(cmd);

    expect(result.id).toBe(op.id);
    expect(result.status).toBe(CashInStatus.PROCESSING);
    expect(provider.chargeCalls).toBe(0);
    expect(provider.verifyCalls).toBe(0); // sin lock, no tocamos nada
  });

  it('lock NO obtenido + sin registro en BD → IdempotencyConflictError (409)', async () => {
    const { useCase, lock, provider } = setup();
    lock.grantLock = false;

    await expect(useCase.execute(cmd)).rejects.toThrow(
      IdempotencyConflictError,
    );
    expect(provider.chargeCalls).toBe(0);
  });
});

describe('ProcessCashInUseCase — regla de no re-cobro (UNCERTAIN/PROCESSING)', () => {
  it.each([CashInStatus.PROCESSING, CashInStatus.UNCERTAIN])(
    'registro existente en %s: NUNCA llama a charge(), solo a verifyStatus()',
    async (status) => {
      const { useCase, repo, provider } = setup();
      await seed(repo, status);
      provider.verifyBehavior = { status: 'PENDING' };

      await useCase.execute(cmd);

      expect(provider.chargeCalls).toBe(0);
      expect(provider.verifyCalls).toBe(1);
    },
  );

  it('UNCERTAIN + provider dice APPROVED → COMPLETED (el cobro sí había ocurrido)', async () => {
    const { useCase, repo, provider } = setup();
    await seed(repo, CashInStatus.UNCERTAIN);
    provider.verifyBehavior = { status: 'APPROVED', providerRef: 'p-1' };

    const result = await useCase.execute(cmd);

    expect(result.status).toBe(CashInStatus.COMPLETED);
    expect(provider.chargeCalls).toBe(0);
  });

  it('PROCESSING + provider dice DECLINED → FAILED', async () => {
    const { useCase, repo, provider } = setup();
    await seed(repo, CashInStatus.PROCESSING);
    provider.verifyBehavior = { status: 'DECLINED', reason: 'expired_card' };

    const result = await useCase.execute(cmd);
    expect(result.status).toBe(CashInStatus.FAILED);
    expect(provider.chargeCalls).toBe(0);
  });

  it('UNCERTAIN + provider NOT_FOUND (el cobro nunca llegó) → FAILED, sin re-cobrar', async () => {
    const { useCase, repo, provider } = setup();
    await seed(repo, CashInStatus.UNCERTAIN);
    provider.verifyBehavior = { status: 'NOT_FOUND' };

    const result = await useCase.execute(cmd);
    expect(result.status).toBe(CashInStatus.FAILED);
    expect(provider.chargeCalls).toBe(0);
  });

  it('PROCESSING + verify también da timeout → queda UNCERTAIN (persistido)', async () => {
    const { useCase, repo, provider } = setup();
    await seed(repo, CashInStatus.PROCESSING);
    provider.verifyBehavior = 'timeout';

    const result = await useCase.execute(cmd);

    expect(result.status).toBe(CashInStatus.UNCERTAIN);
    expect(repo.persistedStatusLog).toContain(CashInStatus.UNCERTAIN);
    expect(provider.chargeCalls).toBe(0);
  });

  it('UNCERTAIN + verify timeout → sigue UNCERTAIN sin escribir de más', async () => {
    const { useCase, repo, provider } = setup();
    await seed(repo, CashInStatus.UNCERTAIN);
    provider.verifyBehavior = 'timeout';

    const result = await useCase.execute(cmd);
    expect(result.status).toBe(CashInStatus.UNCERTAIN);
    expect(repo.persistedStatusLog).toHaveLength(0);
  });
});

describe('ProcessCashInUseCase — otros caminos de resume', () => {
  it('registro COMPLETED → respuesta idempotente sin tocar al provider', async () => {
    const { useCase, repo, provider } = setup();
    const op = await seed(repo, CashInStatus.COMPLETED);

    const result = await useCase.execute(cmd);

    expect(result.id).toBe(op.id);
    expect(provider.chargeCalls).toBe(0);
    expect(provider.verifyCalls).toBe(0);
  });

  it('registro PENDING (crash antes de PROCESSING) → es seguro cobrar; cobra una sola vez', async () => {
    const { useCase, repo, provider } = setup();
    await seed(repo, CashInStatus.PENDING);
    provider.chargeBehavior = 'approve';

    const result = await useCase.execute(cmd);

    expect(result.status).toBe(CashInStatus.COMPLETED);
    expect(provider.chargeCalls).toBe(1);
    expect(provider.verifyCalls).toBe(0);
    // Y respetó el orden: PROCESSING persistido antes del resultado.
    expect(repo.persistedStatusLog).toEqual([
      CashInStatus.PROCESSING,
      CashInStatus.COMPLETED,
    ]);
  });

  it('misma key con amount distinto → IdempotencyKeyReuseError, sin cobrar', async () => {
    const { useCase, repo, provider } = setup();
    await seed(repo, CashInStatus.COMPLETED);

    await expect(useCase.execute({ ...cmd, amount: 500 })).rejects.toThrow(
      IdempotencyKeyReuseError,
    );
    expect(provider.chargeCalls).toBe(0);
  });
});

describe('ProcessCashInUseCase — flujo nuevo (regresión del paso anterior)', () => {
  it('operación nueva: PENDING → PROCESSING persistidos antes de charge; APPROVED → COMPLETED', async () => {
    const { useCase, repo } = setup();
    const result = await useCase.execute(cmd);

    expect(result.status).toBe(CashInStatus.COMPLETED);
    expect(repo.persistedStatusLog).toEqual([
      CashInStatus.PENDING,
      CashInStatus.PROCESSING,
      CashInStatus.COMPLETED,
    ]);
  });

  it('timeout en charge → UNCERTAIN', async () => {
    const { useCase, provider } = setup();
    provider.chargeBehavior = 'timeout';
    const result = await useCase.execute(cmd);
    expect(result.status).toBe(CashInStatus.UNCERTAIN);
  });
});
