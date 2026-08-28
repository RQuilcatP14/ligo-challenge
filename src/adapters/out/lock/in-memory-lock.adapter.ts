import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { LockServicePort } from '../../../ports/out/lock-service.port';

/**
 * Lock in-memory para desarrollo single-pod. Replica la semántica
 * token+TTL de RedisLockAdapter para que el swap sea 1:1.
 */
@Injectable()
export class InMemoryLockAdapter implements LockServicePort {
  private readonly locks = new Map<
    string,
    { token: string; expiresAt: number }
  >();

  async acquire(key: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const current = this.locks.get(key);
    if (current && current.expiresAt > now) {
      return null;
    }
    const token = randomUUID();
    this.locks.set(key, { token, expiresAt: now + ttlMs });
    return token;
  }

  async release(key: string, token: string): Promise<void> {
    const current = this.locks.get(key);
    // Compare-and-delete: solo libera si el token coincide.
    if (current && current.token === token) {
      this.locks.delete(key);
    }
  }
}
