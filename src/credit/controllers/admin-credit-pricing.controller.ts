import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  CreditRateCardStatusENUM,
  type CreditRateCardDTO,
  type CreditRateCardMarginReadoutDTO,
  type PageResultDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { AdminApiKeyGuard } from '../../auth/guards/admin-api-key.guard.js';
import { ApiKeyThrottlerGuard } from '../../auth/throttler/api-key-throttler.guard.js';
import {
  CreateCreditRateCardDto,
  PublishCreditRateCardDto,
  toCreditRateCardDTO,
  UpdateCreditRateCardDto,
} from '../dto/credit-rate-card.dto.js';
import { SetPegDTO } from '../dto/set-peg.dto.js';
import { CreditPricingService } from '../services/credit-pricing.service.js';
import { CreditRateCardService } from '../services/credit-rate-card.service.js';
import { CreditReconService, type CreditReconciliationWithUnknownCostDTO } from '../services/credit-recon.service.js';

@ApiTags('admin · credit pricing')
@ApiSecurity('adminKey')
@UseGuards(AdminApiKeyGuard, ApiKeyThrottlerGuard)
@SkipThrottle({ org: true })
@Controller('v1/admin/credit')
export class AdminCreditPricingController {
  constructor(
    private readonly pricing: CreditPricingService,
    private readonly rateCards: CreditRateCardService,
    private readonly recon: CreditReconService,
  ) {}

  @Post('peg')
  @ApiOperation({ summary: 'Set a new effective-dated credit peg (append-only — never updates an existing row).' })
  async setPeg(@Body() dto: SetPegDTO) {
    const row = await this.pricing.setPeg(BigInt(dto.creditValueMicroCents), new Date(dto.effectiveFrom), dto.createdBy ?? 'admin');
    return { ...row, creditValueMicroCents: row.creditValueMicroCents.toString() };
  }

  @Get('peg')
  @ApiOperation({ summary: 'Currently-effective credit peg. 404 when none has been set yet.' })
  async getPeg(): Promise<{ creditValueMicroCents: string }> {
    const value = await this.pricing.currentOrNull();
    if (value === null) throw new NotFoundException('no credit peg configured — set one via POST /v1/admin/credit/peg');
    return { creditValueMicroCents: value.toString() };
  }

  @Get('rate-cards')
  @ApiOperation({ summary: 'List token-to-credit rate cards with optional status/model filters.' })
  @ApiQuery({ name: 'status', required: false, enum: CreditRateCardStatusENUM })
  @ApiQuery({ name: 'llmSlug', required: false, type: String })
  @ApiQuery({ name: 'modelSlug', required: false, type: String })
  async listRateCards(
    @Query('status') status?: CreditRateCardStatusENUM,
    @Query('llmSlug') llmSlug?: string,
    @Query('modelSlug') modelSlug?: string,
  ): Promise<PageResultDTO<CreditRateCardDTO>> {
    const rows = await this.rateCards.list({ status, llmSlug, modelSlug });
    return { items: rows.map(toCreditRateCardDTO), nextCursor: null };
  }

  @Get('rate-cards/:id')
  @ApiOperation({ summary: 'Fetch a single token-to-credit rate card.' })
  async getRateCard(@Param('id', new ParseUUIDPipe()) id: string): Promise<CreditRateCardDTO> {
    return toCreditRateCardDTO(await this.rateCards.getById(id));
  }

  @Post('rate-cards')
  @ApiOperation({ summary: 'Create a DRAFT token-to-credit rate card.' })
  @ApiResponse({ status: 201 })
  async createRateCard(@Body() dto: CreateCreditRateCardDto): Promise<CreditRateCardDTO> {
    return toCreditRateCardDTO(await this.rateCards.createDraft(dto));
  }

  @Patch('rate-cards/:id')
  @ApiOperation({ summary: 'Update a DRAFT token-to-credit rate card (optimistic revision check).' })
  async updateRateCard(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCreditRateCardDto,
  ): Promise<CreditRateCardDTO> {
    return toCreditRateCardDTO(await this.rateCards.updateDraft(id, dto));
  }

  @Delete('rate-cards/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a DRAFT token-to-credit rate card.' })
  async deleteRateCard(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.rateCards.deleteDraft(id);
  }

  @Post('rate-cards/:id/publish')
  @ApiOperation({ summary: 'Publish a DRAFT rate card after margin-floor verification; retires any prior published card with the same slug.' })
  async publishRateCard(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: PublishCreditRateCardDto,
  ): Promise<CreditRateCardDTO> {
    return toCreditRateCardDTO(await this.rateCards.publish(id, dto));
  }

  @Post('rate-cards/:id/retire')
  @ApiOperation({ summary: 'Retire a PUBLISHED token-to-credit rate card.' })
  async retireRateCard(@Param('id', new ParseUUIDPipe()) id: string): Promise<CreditRateCardDTO> {
    return toCreditRateCardDTO(await this.rateCards.retire(id));
  }

  @Get('rate-cards/:id/margin-readout')
  @ApiOperation({ summary: 'Compute per-token-type and blended margin readout against active model price and credit peg.' })
  async getRateCardMarginReadout(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CreditRateCardMarginReadoutDTO> {
    return this.rateCards.marginReadout(id);
  }

  @Get('reconciliation')
  @ApiOperation({ summary: 'Realized margin reconciliation (revenue at credit peg vs actual provider cost). unknownCostEventCount: events of a model without a price, whose cost is missing from costMicroCents.' })
  @ApiQuery({ name: 'orgId', required: false, type: String })
  @ApiQuery({ name: 'from', required: true, type: String })
  @ApiQuery({ name: 'to', required: true, type: String })
  @ApiQuery({ name: 'groupBy', required: false, enum: ['org', 'model', 'period'] })
  async getReconciliation(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('orgId') orgId?: string,
    @Query('groupBy') groupBy?: 'org' | 'model' | 'period',
  ): Promise<CreditReconciliationWithUnknownCostDTO> {
    const fromDate = new Date(from);
    if (Number.isNaN(fromDate.getTime())) throw new BadRequestException(`from must be ISO-8601 (got '${from}')`);
    const toDate = new Date(to);
    if (Number.isNaN(toDate.getTime())) throw new BadRequestException(`to must be ISO-8601 (got '${to}')`);
    if (fromDate >= toDate) throw new BadRequestException('from must be before to');
    if (groupBy !== undefined && groupBy !== 'org' && groupBy !== 'model' && groupBy !== 'period') {
      throw new BadRequestException(`groupBy must be one of org, model, period (got '${groupBy}')`);
    }
    return this.recon.reconcile({ from, to, orgId, groupBy });
  }
}
