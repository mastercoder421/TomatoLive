import pino, { type Logger } from 'pino';

export function createLogger(level: string = process.env['LOG_LEVEL'] ?? 'info'): Logger {
  return pino({
    level,
    base: { service: 'tomato-live' },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-signature"]',
        'password',
        'password_hash',
        'token',
      ],
      censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export const logger = createLogger();
