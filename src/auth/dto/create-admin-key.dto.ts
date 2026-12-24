import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength, MinLength, Matches } from 'class-validator';

/**
 * DTO for issuing a new admin-scoped API key.
 *
 * The `name` field is validated to:
 *   - Be a non-empty string (1–128 chars)
 *   - Contain NO characters in the Unicode "Control" category (Cc), which
 *     includes C0 controls (U+0000–U+001F, covering CR U+000D and LF U+000A),
 *     DEL (U+007F), and C1 controls (U+0080–U+009F).  This prevents
 *     log-injection: the name appears in audit log lines and HTTP responses.
 *
 * Scope is intentionally omitted — it is forced to 'admin' server-side and
 * NEVER accepted from the client body.  The global ValidationPipe runs with
 * `forbidNonWhitelisted: true`, so an extra `scope` field in the request body
 * will be rejected with 400 before the controller runs.
 */
export class CreateAdminKeyDto {
  @ApiProperty({
    description: 'Human-readable label for this admin key (1–128 chars, no control characters)',
    example: 'ci-deploy-2026',
    minLength: 1,
    maxLength: 128,
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(1)
  @MaxLength(128)
  // \P{Cc} is the Unicode property "not a Control character", covering C0
  // (U+0000–U+001F including CR/LF), DEL (U+007F), and C1 (U+0080–U+009F).
  // Using a Unicode property escape avoids literal control bytes, which would
  // trigger the no-control-regex ESLint rule.
  @Matches(/^\P{Cc}+$/u, {
    message: 'name must not contain control characters (including CR/LF)',
  })
  name!: string;
}
