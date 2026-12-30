import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { requestPath } from './shared/request-path.js';

interface ErrorEnvelope {
  statusCode: number;
  code: string;
  message: string;
}

interface CodedError extends Error {
  code: string;
  userMessage?: string;
  statusCode?: number;
}

function isCodedError(err: unknown): err is CodedError {
  return (
    err instanceof Error &&
    typeof (err as { code?: unknown }).code === 'string' &&
    !(err instanceof HttpException) &&
    typeof (err as { statusCode?: unknown }).statusCode === 'number'
  );
}

function codeFromStatus(status: number): string {
  return HttpStatus[status] ?? `HTTP_${status}`;
}

function messageFromBody(body: Record<string, unknown>): string {
  const m = body.message;
  if (typeof m === 'string') return m;
  if (Array.isArray(m)) return m.join('; ');
  return 'Request failed';
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);
  private readonly isDev = process.env.NODE_ENV !== 'production';

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType<string>() !== 'http') {
      throw exception;
    }
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const path = requestPath(request);
    const where = `${request.method} ${path}`;

    if (isCodedError(exception)) {
      const status = exception.statusCode ?? HttpStatus.INTERNAL_SERVER_ERROR;
      this.log(status, `${where} [${exception.code}] ${exception.message}`);
      const envelope: ErrorEnvelope = {
        statusCode: status,
        code: exception.code,
        message: exception.userMessage ?? exception.message,
      };
      response.status(status).json(envelope);
      return;
    }

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    if (exception instanceof HttpException) {
      const resp = exception.getResponse();
      // Nest puts the whole URL into the message for a route that is not there.
      const withoutQuery = (text: string): string => text.replaceAll(request.originalUrl, path);
      // Before it becomes JSON, which writes a quote in the URL in another way.
      const said = typeof resp === 'string' ? withoutQuery(resp) : JSON.stringify(resp, (_key, value: unknown) => (typeof value === 'string' ? withoutQuery(value) : value));
      this.log(status, `${where} ${said}`);

      if (typeof resp === 'string') {
        response.status(status).json({ statusCode: status, code: codeFromStatus(status), message: resp } satisfies ErrorEnvelope);
        return;
      }

      const body = (resp ?? {}) as Record<string, unknown>;
      const envelope: ErrorEnvelope & Record<string, unknown> = {
        ...body,
        statusCode: status,
        code: typeof body.code === 'string' ? body.code : codeFromStatus(status),
        message: messageFromBody(body),
      };
      response.status(status).json(envelope);
      return;
    }

    if (exception instanceof Error) {
      this.logger.error(`${request.method} ${request.path}`, { err: exception });
    }
    response.status(status).json({
      statusCode: status,
      code: codeFromStatus(status),
      message: 'Internal server error',
    } satisfies ErrorEnvelope);
  }

  private log(status: number, line: string): void {
    if (status >= 500) this.logger.error(`${status} ${line}`);
    else if (this.isDev) this.logger.warn(`${status} ${line}`);
  }
}
