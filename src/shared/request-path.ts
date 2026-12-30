/** The path a request asked for, for the logs: a query can hold the signature of a download link. */
export function requestPath(req: { originalUrl?: string; url?: string }): string {
  return (req.originalUrl ?? req.url ?? '').split('?')[0];
}
