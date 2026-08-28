import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  MSSQLServerContainer,
  StartedMSSQLServerContainer,
} from '@testcontainers/mssqlserver';
import { RedisContainer, StartedRedisContainer } from '@testcontainers/redis';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { CashInOperation } from '../../src/core/domain/cash-in-operation.entity';
import { CashInStatus } from '../../src/core/domain/cash-in-status.enum';
import {
  ChargeResult,
  PAYMENT_PROVIDER_PORT,
  PaymentProviderPort,
  VerifyStatusResult,
} from '../../src/ports/out/payment-provider.port';

/**
 * Provider instrumentado: cuenta los cobros reales y agrega latencia
 * artificial para ensanchar la ventana de la race condition.
 */
class CountingProvider implements PaymentProviderPort {
  chargeCalls = 0;

  async charge(_op: CashInOperation): Promise<ChargeResult> {
    this.chargeCalls++;
    await new Promise((r) => setTimeout(r, 300));
    return { outcome: 'APPROVED', providerRef: randomUUID() };
  }

  async verifyStatus(_id: string): Promise<VerifyStatusResult> {
    return { status: 'NOT_FOUND' };
  }
}

describe('POST /cash-in (E2E con MSSQL + Redis reales)', () => {
  let mssql: StartedMSSQLServerContainer;
  let redis: StartedRedisContainer;
  let app: INestApplication;
  let dataSource: DataSource;
  let provider: CountingProvider;

  beforeAll(async () => {
    [mssql, redis] = await Promise.all([
      new MSSQLServerContainer('mcr.microsoft.com/mssql/server:2022-latest')
        .acceptLicense()
        .start(),
      new RedisContainer('redis:7-alpine').start(),
    ]);

    process.env.DB_HOST = mssql.getHost();
    process.env.DB_PORT = String(mssql.getPort());
    process.env.DB_USER = mssql.getUsername();
    process.env.DB_PASSWORD = mssql.getPassword();
    process.env.DB_NAME = mssql.getDatabase();
    process.env.DB_ENCRYPT = 'false';
    process.env.DB_TRUST_SERVER_CERT = 'true';
    process.env.LOCK_DRIVER = 'redis';
    process.env.REDIS_URL = redis.getConnectionUrl();
    process.env.RECONCILIATION_ENABLED = 'false';
    process.env.NODE_ENV = 'test'; // synchronize: true crea el schema

    provider = new CountingProvider();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PAYMENT_PROVIDER_PORT)
      .useValue(provider)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    dataSource = app.get(DataSource);
  });

  afterAll(async () => {
    await app?.close();
    await Promise.all([mssql?.stop(), redis?.stop()]);
  });

  it('3 requests simultáneos con el mismo Idempotency-Key: un solo cobro real', async () => {
    const idempotencyKey = randomUUID();
    const payload = { userId: 'user-race-1', amount: 250.5 };

    const responses = await Promise.all(
      [1, 2, 3].map(() =>
        request(app.getHttpServer())
          .post('/cash-in')
          .set('Idempotency-Key', idempotencyKey)
          .send(payload),
      ),
    );

    const statuses = responses.map((r) => r.status).sort();
    const created = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);

    // Todas las respuestas son 201 (procesada o estado cacheado) o 409.
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    // Al menos una procesó; ninguna respuesta inesperada.
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(created.length + conflicts.length).toBe(3);
    // Toda 201 refiere a la MISMA operación.
    const ids = new Set(created.map((r) => r.body.id));
    expect(ids.size).toBe(1);

    // La aserción que importa: el provider cobró EXACTAMENTE una vez.
    expect(provider.chargeCalls).toBe(1);

    // Y en la BD hay una sola fila para la key, actualizada una sola vez
    // (COMPLETED; sin duplicados que inflarían el saldo del usuario).
    const rows = await dataSource.query(
      `SELECT id, status, amount FROM cash_in_operations WHERE idempotency_key = @0`,
      [idempotencyKey],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe(CashInStatus.COMPLETED);
    expect(Number(rows[0].amount)).toBe(payload.amount);
  });

  it('retry secuencial con la misma key: respuesta cacheada, sin segundo cobro', async () => {
    const idempotencyKey = randomUUID();
    const payload = { userId: 'user-retry-1', amount: 99.9 };
    const before = provider.chargeCalls;

    const first = await request(app.getHttpServer())
      .post('/cash-in')
      .set('Idempotency-Key', idempotencyKey)
      .send(payload)
      .expect(201);

    const second = await request(app.getHttpServer())
      .post('/cash-in')
      .set('Idempotency-Key', idempotencyKey)
      .send(payload)
      .expect(201);

    expect(second.body.id).toBe(first.body.id);
    expect(provider.chargeCalls).toBe(before + 1);
  });

  it('misma key con payload distinto: 422 sin tocar al provider', async () => {
    const idempotencyKey = randomUUID();
    const before = provider.chargeCalls;

    await request(app.getHttpServer())
      .post('/cash-in')
      .set('Idempotency-Key', idempotencyKey)
      .send({ userId: 'user-reuse-1', amount: 100 })
      .expect(201);

    await request(app.getHttpServer())
      .post('/cash-in')
      .set('Idempotency-Key', idempotencyKey)
      .send({ userId: 'user-reuse-1', amount: 999 })
      .expect(422);

    expect(provider.chargeCalls).toBe(before + 1);
  });
});
