/** Business-rule failure with a stable machine-readable code and HTTP status. */
export class DomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export const notFound = (entity: string, id: string) =>
  new DomainError(404, `${entity.toUpperCase()}_NOT_FOUND`, `${entity} ${id} not found`);
