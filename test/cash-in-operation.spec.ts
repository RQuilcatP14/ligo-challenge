import { CashInOperation } from '../src/core/domain/cash-in-operation.entity';
import { CashInStatus } from '../src/core/domain/cash-in-status.enum';

const newOp = () =>
  CashInOperation.create({
    idempotencyKey: '5f0b6f0a-1111-4222-8333-444455556666',
    userId: 'user-1',
    amount: 150.5,
  });

describe('CashInOperation state machine', () => {
  it('PENDING: estado inicial al crear la operación (POST /cash-in)', () => {
    expect(newOp().status).toBe(CashInStatus.PENDING);
  });

  it('PENDING -> PROCESSING (antes de llamar al provider)', () => {
    const op = newOp();
    op.markAsProcessing();
    expect(op.status).toBe(CashInStatus.PROCESSING);
  });

  it('PROCESSING -> UNCERTAIN (timeout del provider)', () => {
    const op = newOp();
    op.markAsProcessing();
    op.markAsUncertain();
    expect(op.status).toBe(CashInStatus.UNCERTAIN);
  });

  it('UNCERTAIN solo puede venir de PROCESSING (nunca de PENDING: aún no llamamos al provider)', () => {
    const op = newOp();
    expect(() => op.markAsUncertain()).toThrow(/Invalid status transition/);
  });

  it('PROCESSING -> COMPLETED y PROCESSING -> FAILED', () => {
    const ok = newOp();
    ok.markAsProcessing();
    ok.markAsCompleted();
    expect(ok.status).toBe(CashInStatus.COMPLETED);

    const ko = newOp();
    ko.markAsProcessing();
    ko.markAsFailed();
    expect(ko.status).toBe(CashInStatus.FAILED);
  });

  it('UNCERTAIN se resuelve a COMPLETED o FAILED (webhook / reconciliación)', () => {
    const a = newOp();
    a.markAsProcessing();
    a.markAsUncertain();
    a.markAsCompleted();
    expect(a.status).toBe(CashInStatus.COMPLETED);

    const b = newOp();
    b.markAsProcessing();
    b.markAsUncertain();
    b.markAsFailed();
    expect(b.status).toBe(CashInStatus.FAILED);
  });

  it('COMPLETED y FAILED son finales: ninguna transición sale de ellos', () => {
    const done = newOp();
    done.markAsProcessing();
    done.markAsCompleted();
    expect(done.isFinal).toBe(true);
    expect(() => done.markAsProcessing()).toThrow(/Invalid status transition/);
    expect(() => done.markAsFailed()).toThrow(/Invalid status transition/);
    expect(() => done.markAsUncertain()).toThrow(/Invalid status transition/);

    const failed = newOp();
    failed.markAsProcessing();
    failed.markAsFailed();
    expect(failed.isFinal).toBe(true);
    expect(() => failed.markAsCompleted()).toThrow(/Invalid status transition/);
  });

  it('no permite saltar PENDING -> COMPLETED (siempre pasa por PROCESSING)', () => {
    const op = newOp();
    expect(() => op.markAsCompleted()).toThrow(/Invalid status transition/);
  });

  it('rechaza montos <= 0', () => {
    expect(() =>
      CashInOperation.create({
        idempotencyKey: 'k',
        userId: 'u',
        amount: 0,
      }),
    ).toThrow(/greater than zero/);
  });
});
