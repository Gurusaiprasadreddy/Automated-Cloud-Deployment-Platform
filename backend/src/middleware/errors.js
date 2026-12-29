export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Parses a value with a Zod schema or throws a 400 listing each bad field. */
export function parse(schema, value) {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
  throw new HttpError(400, 'Some fields are not valid', details);
}

// eslint-disable-next-line no-unused-vars -- Express identifies error handlers by their four arguments
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return res.destroy();
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }
  // Errors raised by body parsing carry a 4xx status and a safe message.
  if (err.expose && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server' });
}
