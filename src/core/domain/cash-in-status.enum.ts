/**
 * Estado de una operación de Cash-In.
 * Se persiste como string plano (varchar) — sin tabla catálogo.
 *
 * UNCERTAIN: el proveedor externo no respondió de forma concluyente
 * (timeout / 5xx ambiguo). Requiere reconciliación antes de resolver
 * a COMPLETED o FAILED.
 */
export enum CashInStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  UNCERTAIN = 'UNCERTAIN',
}
