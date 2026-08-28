import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CashInController } from './adapters/in/http/cash-in.controller';
import { ReconciliationScheduler } from './adapters/in/scheduler/reconciliation.scheduler';
import { CashInOperationOrmEntity } from './adapters/out/persistence/cash-in-operation.orm-entity';
import { CashInTypeOrmRepository } from './adapters/out/persistence/cash-in.typeorm-repository';
import { InMemoryLockAdapter } from './adapters/out/lock/in-memory-lock.adapter';
import { RedisLockAdapter } from './adapters/out/lock/redis-lock.adapter';
import { FakePaymentProviderAdapter } from './adapters/out/provider/fake-payment-provider.adapter';
import {
  HANDLE_WEBHOOK_PORT,
  HandleProviderWebhookUseCase,
} from './core/use-cases/handle-provider-webhook.use-case';
import { ProcessCashInUseCase } from './core/use-cases/process-cash-in.use-case';
import {
  RECONCILE_STALE_OPERATIONS_PORT,
  ReconcileStaleOperationsUseCase,
} from './core/use-cases/reconcile-stale-operations.use-case';
import { CREATE_CASH_IN_PORT } from './ports/in/create-cash-in.port';
import { CASH_IN_REPOSITORY_PORT } from './ports/out/cash-in-repository.port';
import { LOCK_SERVICE_PORT } from './ports/out/lock-service.port';
import { PAYMENT_PROVIDER_PORT } from './ports/out/payment-provider.port';

/**
 * Composición: aquí (y solo aquí) se conectan puertos con adapters.
 * El core nunca importa nada de adapters/.
 */
@Module({
  imports: [TypeOrmModule.forFeature([CashInOperationOrmEntity])],
  controllers: [CashInController],
  providers: [
    { provide: CREATE_CASH_IN_PORT, useClass: ProcessCashInUseCase },
    { provide: HANDLE_WEBHOOK_PORT, useClass: HandleProviderWebhookUseCase },
    {
      provide: RECONCILE_STALE_OPERATIONS_PORT,
      useClass: ReconcileStaleOperationsUseCase,
    },
    ReconciliationScheduler,
    { provide: CASH_IN_REPOSITORY_PORT, useClass: CashInTypeOrmRepository },
    { provide: PAYMENT_PROVIDER_PORT, useClass: FakePaymentProviderAdapter },
    {
      provide: LOCK_SERVICE_PORT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        config.get<string>('LOCK_DRIVER', 'memory') === 'redis'
          ? new RedisLockAdapter(config)
          : new InMemoryLockAdapter(),
    },
  ],
})
export class CashInModule {}
