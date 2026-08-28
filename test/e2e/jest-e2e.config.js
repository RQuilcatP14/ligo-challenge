/**
 * Suite E2E: levanta MSSQL y Redis reales con Testcontainers.
 * Requiere Docker corriendo. Ejecutar con: npm run test:e2e
 */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  rootDir: '../..',
  testMatch: ['<rootDir>/test/e2e/**/*.e2e-spec.ts'],
  // Los contenedores tardan en arrancar (imagen MSSQL ~1.5GB la primera vez)
  testTimeout: 180_000,
  // Un solo worker: los tests comparten contenedores vía globalSetup del describe
  maxWorkers: 1,
};
