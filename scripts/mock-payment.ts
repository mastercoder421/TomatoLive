import 'dotenv/config';
import crypto from 'node:crypto';
import { buildSignatureHeader } from '../src/modules/payments/signature.js';

function getArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const eqMatch = process.argv.find((arg) => arg.startsWith(prefix));
  if (eqMatch) return eqMatch.slice(prefix.length);

  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function run(): Promise<void> {
  const orderId = getArg('order-id');
  const amountRaw = getArg('amount');
  const eventId = getArg('event-id') ?? `evt_${crypto.randomUUID()}`;
  const url = getArg('url') ?? `http://localhost:${process.env['PORT'] ?? '3000'}/api/payments/webhook`;
  const secret = getArg('secret') ?? process.env['WEBHOOK_SECRET'];
  const timestamp = Number(getArg('timestamp') ?? Math.floor(Date.now() / 1000));

  if (!orderId || amountRaw === undefined) {
    console.error(
      'Usage: npm run mock:payment -- --order-id <uuid> --amount <number> [--event-id <id>] [--url <webhook-url>] [--secret <secret>] [--timestamp <unix>]',
    );
    process.exit(1);
  }
  if (!secret) {
    console.error('Missing webhook secret: pass --secret or set WEBHOOK_SECRET');
    process.exit(1);
  }

  const amount = Number(amountRaw);
  if (!Number.isFinite(amount) || amount < 0) {
    console.error(`Invalid amount: ${amountRaw}`);
    process.exit(1);
  }

  const payload = {
    id: eventId,
    type: 'payment.succeeded',
    data: {
      order_id: orderId,
      amount,
    },
  };

  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = buildSignatureHeader(secret, timestamp, rawBody);

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signature,
    },
    body: rawBody,
  });

  const text = await response.text();
  console.log(`POST ${url} -> ${response.status}`);
  console.log(`X-Signature: ${signature}`);
  console.log(text);

  if (!response.ok) {
    process.exit(1);
  }
}

run().catch((err: unknown) => {
  console.error('mock-payment failed:', err);
  process.exit(1);
});
