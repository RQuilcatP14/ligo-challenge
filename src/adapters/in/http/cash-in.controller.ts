import {
  Body,
  ConflictException,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  IdempotencyConflictError,
  IdempotencyKeyReuseError,
} from '../../../core/domain/errors';
import { IsNumber, IsPositive, IsString, IsUUID } from 'class-validator';
import { IsIn } from 'class-validator';
import {
  CREATE_CASH_IN_PORT,
  CreateCashInPort,
} from '../../../ports/in/create-cash-in.port';
import {
  HANDLE_WEBHOOK_PORT,
  HandleWebhookPort,
} from '../../../core/use-cases/handle-provider-webhook.use-case';

export class CreateCashInDto {
  @IsString()
  userId: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amount: number;
}

export class ProviderWebhookDto {
  @IsUUID()
  operationId: string;

  @IsIn(['success', 'failure'])
  outcome: 'success' | 'failure';
}

@Controller('cash-in')
export class CashInController {
  constructor(
    @Inject(CREATE_CASH_IN_PORT)
    private readonly createCashIn: CreateCashInPort,
    @Inject(HANDLE_WEBHOOK_PORT)
    private readonly handleWebhook: HandleWebhookPort,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Headers('idempotency-key') idempotencyKey: string,
    @Body() dto: CreateCashInDto,
  ) {
    let operation;
    try {
      operation = await this.createCashIn.execute({
        idempotencyKey,
        userId: dto.userId,
        amount: dto.amount,
      });
    } catch (error) {
      if (error instanceof IdempotencyConflictError) {
        throw new ConflictException(error.message); // 409
      }
      if (error instanceof IdempotencyKeyReuseError) {
        throw new UnprocessableEntityException(error.message); // 422
      }
      throw error;
    }

    return {
      id: operation.id,
      status: operation.status,
      amount: operation.amount,
      createdAt: operation.createdAt,
    };
  }

  /**
   * Callback del Payment Provider. En producción: validar firma HMAC
   * del provider antes de procesar.
   */
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async webhook(@Body() dto: ProviderWebhookDto) {
    const operation = await this.handleWebhook.execute({
      operationId: dto.operationId,
      outcome: dto.outcome,
    });
    return { id: operation.id, status: operation.status };
  }
}
