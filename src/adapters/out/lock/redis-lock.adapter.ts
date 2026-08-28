import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { LockServicePort } from '../../../ports/out/lock-service.port';

/**
 * Lock distribuido sobre Redis: SET NX PX para adquirir,
 * compare-and-delete en Lua para liberar solo el lock propio.
 */
@Injectable()
export class RedisLockAdapter implements LockServicePort, OnModuleDestroy {
  private static readonly RELEASE_SCRIPT = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end`;

  private readonly redis: Redis;

  constructor(config: ConfigService) {
    this.redis = new Redis(
      config.get<string>('REDIS_URL', 'redis://localhost:6379'),
      { maxRetriesPerRequest: 2 },
    );
  }

  async acquire(key: string, ttlMs: number): Promise<string | null> {
    const token = randomUUID();
    const result = await this.redis.set(key, token, 'PX', ttlMs, 'NX');
    return result === 'OK' ? token : null;
  }

  async release(key: string, token: string): Promise<void> {
    await this.redis.eval(RedisLockAdapter.RELEASE_SCRIPT, 1, key, token);
  }

  onModuleDestroy(): Promise<unknown> {
    return this.redis.quit();
  }
}
