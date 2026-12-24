import type { Response } from 'supertest';

/**
 * Typed accessor for a supertest response body.
 *
 * supertest/superagent type `Response.body` as `any` (the parsed JSON shape is
 * not knowable to the library), which cascades into no-unsafe-* on every
 * `res.body.<field>` read in e2e specs. This helper performs the single
 * I/O-boundary assertion in one place: the caller supplies the response's
 * known JSON shape `T` and reads it type-safely afterwards.
 *
 * It is the test analogue of "Zod at I/O boundaries" — these specs already
 * assert the shape via `expect(...)`, so a structural type annotation here is
 * the honest contract, not a silencing cast.
 */
export function jsonBody<T>(res: Response): T {
  return res.body as T;
}
