/**
 * Lock distribuido entre pods. acquire devuelve un token opaco (o
 * null); release exige el token (compare-and-delete) para no liberar
 * el lock de otro pod. El TTL garantiza auto-recuperación.
 */
export interface LockServicePort {
  acquire(key: string, ttlMs: number): Promise<string | null>;
  release(key: string, token: string): Promise<void>;
}

export const LOCK_SERVICE_PORT = Symbol('LockServicePort');
