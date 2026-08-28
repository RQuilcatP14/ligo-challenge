# Ligo Challenge — Cash-In Service

Servicio de Cash-In construido con **NestJS + TypeScript**, **Arquitectura Hexagonal estricta**, **MSSQL** (TypeORM) y **Redis** (lock distribuido).

## Cómo correr

```bash
npm install
cp .env.example .env        # ajustar credenciales de MSSQL/Redis
npm run start:dev

npm test                    # suite unitaria (sin Docker, ~10s)
npm run test:e2e            # E2E con Testcontainers (requiere Docker)
npm run lint && npm run format
```

## Arquitectura propuesta

Hexagonal estricta: el `core` no importa nada de `adapters` ni de infraestructura. La entidad de dominio `CashInOperation` es TypeScript puro (la entidad TypeORM vive en el adapter de persistencia con un mapper explícito), y toda dependencia externa entra por un puerto.

```mermaid
flowchart LR
    subgraph in["adapters/in (driving)"]
        HTTP["CashInController<br/>POST /cash-in<br/>POST /cash-in/webhook"]
        CRON["ReconciliationScheduler<br/>(cron cada 1 min)"]
    end

    subgraph core["core (dominio puro)"]
        UC1["ProcessCashInUseCase"]
        UC2["HandleProviderWebhookUseCase"]
        UC3["ReconcileStaleOperationsUseCase"]
        DOM["CashInOperation<br/>máquina de estados +<br/>tabla de resolución compartida"]
    end

    subgraph out["adapters/out (driven)"]
        REPO["CashInTypeOrmRepository<br/>MSSQL · UPDLOCK · unique index"]
        LOCK["RedisLockAdapter<br/>SET NX PX + Lua release"]
        PROV["PaymentProviderAdapter<br/>charge / verifyStatus"]
    end

    HTTP -->|CreateCashInPort| UC1
    HTTP -->|HandleWebhookPort| UC2
    CRON -->|ReconcilePort| UC3
    UC1 & UC2 & UC3 --> DOM
    UC1 & UC2 & UC3 -->|CashInRepositoryPort| REPO
    UC1 & UC3 -->|LockServicePort| LOCK
    UC1 & UC3 -->|PaymentProviderPort| PROV
```

### Máquina de estados

```mermaid
stateDiagram-v2
    [*] --> PENDING : POST /cash-in (persistido)
    PENDING --> PROCESSING : persistido ANTES de llamar al provider
    PROCESSING --> COMPLETED : provider APPROVED
    PROCESSING --> FAILED : provider DECLINED
    PROCESSING --> UNCERTAIN : timeout (¿cobró o no?)
    UNCERTAIN --> COMPLETED : webhook / verifyStatus = APPROVED
    UNCERTAIN --> FAILED : webhook / verifyStatus = DECLINED o NOT_FOUND
    COMPLETED --> [*]
    FAILED --> [*]
```

`PROCESSING` se persiste **antes** de llamar al provider: si el pod muere a mitad de la llamada, al reiniciar cualquier fila en `PROCESSING` con `updatedAt` viejo es sospechosa de haber quedado a medias y entra a reconciliación. Las transiciones inválidas lanzan excepción en la entidad (p. ej. `PENDING → UNCERTAIN` es imposible: si nunca llamamos al provider, no hay incertidumbre). El estado se guarda como `varchar` (enum de TS como fuente de verdad, sin tabla catálogo — TypeORM además no soporta `type: 'enum'` en MSSQL).

## Estrategia de idempotencia

Cuatro capas, de la más rápida a la más infalible:

1. **Lock Redis por `Idempotency-Key`** — serializa requests *concurrentes* entre pods. Si no se obtiene el lock: se devuelve el estado actual si la operación ya existe en BD, o `409 Conflict` si aún no se persistió.
2. **Lookup en MSSQL bajo el lock** — detecta requests *pasados*: una key ya procesada devuelve la operación original (respuesta cacheada) sin tocar al provider.
3. **Validación de payload** — misma key con `amount`/`userId` distinto es un mal uso del cliente, no idempotencia: `422 Unprocessable Entity`.
4. **Unique index en `idempotency_key`** — la red de seguridad final. Si el lock fallara (TTL expirado por un GC pause), MSSQL rechaza el insert duplicado (errores 2601/2627) y el repositorio devuelve la fila existente en vez de fallar.

Redis serializa; **la base de datos decide**. El lock es optimización de concurrencia, nunca fuente de verdad.

## Manejo de concurrencia

**Entre requests de cobro:** lock distribuido token-based (`SET key token NX PX ttl`; release con Lua compare-and-delete para que un pod no libere el lock de otro tras expirar su TTL). El TTL garantiza auto-recuperación si un pod muere con el lock tomado.

**Entre webhooks (y entre webhook y reconciliación):** transacción + `SELECT ... WITH (UPDLOCK, ROWLOCK)` sobre la fila. El primer actor bloquea, transiciona y commitea; el segundo espera el lock, **relee** el estado ya final y hace no-op. El check `isFinal` es tan importante como el lock: el UPDLOCK serializa, pero es `isFinal` quien evita que un webhook tardío pise `COMPLETED` con `FAILED`.

```mermaid
sequenceDiagram
    participant W1 as Webhook A (success)
    participant W2 as Webhook B (failure)
    participant DB as MSSQL

    W1->>DB: BEGIN TX + SELECT WITH (UPDLOCK)
    W2->>DB: BEGIN TX + SELECT WITH (UPDLOCK)
    Note over W2,DB: espera el lock de fila…
    W1->>DB: UPDATE status = COMPLETED + COMMIT
    DB-->>W2: fila liberada → relee: COMPLETED
    Note over W2: isFinal → no-op (no pisa el estado)
    W2->>DB: COMMIT (sin cambios)
```

El E2E de race condition (3 POST simultáneos con la misma key contra MSSQL y Redis reales) verifica que el provider cobra exactamente una vez y la BD termina con una sola fila.

## Estrategia de retry

**Regla de oro: una operación en `PROCESSING` o `UNCERTAIN` jamás se re-cobra.** Toda resolución pasa por `provider.verifyStatus(id)` — consulta de solo lectura — y una tabla de decisión única compartida (`core/domain/cash-in-resolution.ts`) entre el retry del cliente y el job de reconciliación:

| `verifyStatus` dice | Resultado |
|---|---|
| `APPROVED` | `COMPLETED` (el cobro sí había ocurrido) |
| `DECLINED` | `FAILED` |
| `NOT_FOUND` | `FAILED` — el intento nunca llegó al provider. Política conservadora: no re-cobrar; el cliente reintenta con una key nueva |
| `PENDING` / timeout de verify | Sigue sin certeza: `PROCESSING` pasa a `UNCERTAIN`; `UNCERTAIN` queda igual para el próximo ciclo |

Único caso donde el retry sí cobra: la fila existe en `PENDING`, lo que prueba que `PROCESSING` nunca se escribió y por tanto el provider nunca fue llamado (crash entre ambos saves).

**Job de reconciliación** (cron cada minuto, `RECONCILIATION_ENABLED`): toma un lock de job en Redis (un solo pod escanea por tick — eficiencia; la corrección la da el UPDLOCK por fila), busca hasta 50 operaciones `PROCESSING`/`UNCERTAIN` sin actualizar hace >60s y las resuelve una por una, cada una en su propia transacción corta. Una fila que falla no aborta el batch. Pendiente para producción: contador de intentos con backoff y alerta operativa para operaciones que persisten en `UNCERTAIN` (dinero en limbo es un evento, no solo un estado).

## Manejo de webhooks

`POST /cash-in/webhook` es el camino **push**; la reconciliación es el **pull** para cuando el webhook se pierde. Ambos convergen en la misma fila bajo el mismo UPDLOCK:

- Cada webhook se procesa en transacción con lock de fila y releyendo el estado.
- **Idempotente:** un webhook duplicado sobre un estado final responde 200 sin efectos.
- **Orden-seguro:** un webhook tardío que contradice el estado final no lo pisa (`isFinal`).
- La carrera scan-del-job vs webhook está cubierta: el job relee bajo lock y cuenta `skipped`.
- Pendiente para producción: validación de firma HMAC del provider (anotado en el controller).

## Testing

- **36 tests unitarios** (`npm test`): máquina de estados completa, orden de persistencia (`PROCESSING` antes de `charge()` — verificado capturando el log de escrituras en el instante de la llamada), regla de no re-cobro (contadores: `charge()` = 0 en resume de `PROCESSING`/`UNCERTAIN`), carreras de webhooks con un repo que simula la semántica del UPDLOCK, y el job de reconciliación (incluida la carrera con webhooks).
- **E2E con Testcontainers** (`npm run test:e2e`, requiere Docker): MSSQL 2022 + Redis 7 efímeros, race de 3 requests simultáneos con la misma key (assert: 1 cobro real, 1 fila en BD), retry secuencial cacheado y reuso de key con payload distinto → 422.

## Pilotaje de IA

> Sección requerida por el challenge: qué se le pidió al agente (Claude) y qué hubo que corregir o redecidir manualmente.

**Prompts/specs principales (en orden):**

1. Inicializar el proyecto NestJS con arquitectura hexagonal estricta, entidad `CashInOperation` y config de TypeORM para MSSQL, con la restricción de enum-como-string sin tablas catálogo.
2. Verificar y probar la semántica de cada estado (`PENDING` inicial, `PROCESSING` pre-provider como marca de crash-safety, `UNCERTAIN` en timeout, finales vía webhook con `UPDLOCK`).
3. Implementar `ProcessCashInUseCase` con lock distribuido (`ILockService` → Redis), idempotencia multi-pod y la regla de nunca re-cobrar `PROCESSING`/`UNCERTAIN` (resolver vía `provider.verifyStatus`).
4. Construir el job de reconciliación como complemento de los webhooks.
5. Setup de E2E con Testcontainers (MSSQL + Redis), test de race condition con 3 requests simultáneos, Prettier/ESLint y este README.

**Errores y decisiones que hubo que corregir/redirigir:**

- **Bug de lógica invertida en un refactor.** Al extraer la tabla de resolución compartida, el agente escribió la condición de "no hay cambios que persistir" al revés (habría persistido de más y saltado el early-return correcto). Se detectó revisando el diff antes de correr los tests y se corrigió con un snapshot del estado previo (`before`) comparado tras la transición.
- **`tsconfig` target incompatible.** El código usaba `Error.cause` con target `ES2021` (que no lo incluye); el typecheck falló y se subió a `ES2022`.
- **Conflicto de versiones de dependencias.** `@nestjs/schedule` en su última major exige Nest 11; el proyecto usa Nest 10. Se fijó `@nestjs/schedule@^4`.
- **Paquete inexistente en la spec.** Se pidió `@testcontainers/mssql`, que no existe en npm; se verificó contra el registry y el paquete correcto es `@testcontainers/mssqlserver`.
- **`esModuleInterop` faltante.** El import default de `supertest` typecheckeaba (por `allowSyntheticDefaultImports`) pero habría fallado en runtime bajo ts-jest; se habilitó `esModuleInterop`.
- **Decisiones de negocio que la IA no debía tomar sola** y quedaron explícitas tras discusión: `NOT_FOUND` del provider se mapea a `FAILED` (conservador, en vez de re-cobrar automáticamente); el lock es token-based con release por Lua (un boolean simple permitía liberar locks ajenos); y el `verifyStatus` dentro de la transacción del UPDLOCK se aceptó como trade-off documentado (batch pequeño + timeout agresivo), con el patrón de dos fases anotado como evolución si crece el volumen.
- **Limitación de entorno declarada honestamente:** los E2E con Testcontainers se escribieron y typecheckean, pero no se ejecutaron en el entorno del agente (sin Docker); se validaron localmente.

## Estructura

```
src/
├── core/
│   ├── domain/          # entidad pura, enum, errores, resolución compartida
│   └── use-cases/       # process, webhook, reconciliación
├── ports/
│   ├── in/              # CreateCashInPort
│   └── out/             # repository, lock, payment provider
├── adapters/
│   ├── in/http/         # controller + DTOs
│   ├── in/scheduler/    # cron de reconciliación
│   └── out/{persistence,lock,provider}
└── config/              # TypeORM MSSQL
```
