import { ConfigService } from '@nestjs/config';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { CashInOperationOrmEntity } from '../adapters/out/persistence/cash-in-operation.orm-entity';

export const typeOrmConfig = (config: ConfigService): TypeOrmModuleOptions => ({
  type: 'mssql',
  host: config.get<string>('DB_HOST', 'localhost'),
  port: config.get<number>('DB_PORT', 1433),
  username: config.get<string>('DB_USER'),
  password: config.get<string>('DB_PASSWORD'),
  database: config.get<string>('DB_NAME', 'cashin'),
  entities: [CashInOperationOrmEntity],
  // synchronize solo en dev; en prod, migraciones siempre.
  synchronize: config.get<string>('NODE_ENV') !== 'production',
  options: {
    // Azure SQL requiere encrypt: true.
    encrypt: config.get<string>('DB_ENCRYPT', 'true') === 'true',
    // true solo para SQL Server local con certificado self-signed.
    trustServerCertificate:
      config.get<string>('DB_TRUST_SERVER_CERT', 'false') === 'true',
  },
  pool: {
    max: config.get<number>('DB_POOL_MAX', 10),
    min: config.get<number>('DB_POOL_MIN', 1),
    idleTimeoutMillis: 30_000,
  },
  retryAttempts: 3,
  retryDelay: 3_000,
  logging: config.get<string>('NODE_ENV') !== 'production',
});
