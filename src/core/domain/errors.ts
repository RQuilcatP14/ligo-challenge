/**
 * Errores de dominio. El adapter HTTP los traduce a códigos de estado;
 * el core no conoce HTTP.
 */

/** Otro pod está procesando esta misma idempotencyKey en este momento. */
export class IdempotencyConflictError extends Error {
  constructor(public readonly idempotencyKey: string) {
    super(
      `Operation with idempotency key ${idempotencyKey} is being processed concurrently`,
    );
    this.name = 'IdempotencyConflictError';
  }
}

/** La key existe pero con un payload distinto (amount/userId): uso inválido. */
export class IdempotencyKeyReuseError extends Error {
  constructor(public readonly idempotencyKey: string) {
    super(
      `Idempotency key ${idempotencyKey} was already used with a different payload`,
    );
    this.name = 'IdempotencyKeyReuseError';
  }
}
