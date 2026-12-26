import { OmitType, PartialType } from '@nestjs/swagger';
import { CreateOrgDto } from './create-org.dto.js';

// `id` is the primary key — never allow a PATCH body to rewrite it (BOC-2).
// `currency` is immutable post-creation: changing it mid-stream would mix
// currencies in historical cost rows and break billing invariants (BOC-2).
// `parentOrgId` moves through POST :id/reparent so closure rows & cycles are handled atomically.
export class UpdateOrgDto extends PartialType(OmitType(CreateOrgDto, ['id', 'currency', 'parentOrgId'] as const)) {}
