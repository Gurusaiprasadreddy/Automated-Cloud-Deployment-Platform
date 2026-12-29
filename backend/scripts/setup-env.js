// Creates backend/.env from .env.example with fresh random secrets. Never overwrites.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const target = new URL('../.env', import.meta.url);
const text = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  .replace(/^JWT_SECRET=$/m, `JWT_SECRET=${randomBytes(48).toString('hex')}`)
  .replace(/^ENCRYPTION_KEY=$/m, `ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`);

try {
  writeFileSync(target, text, { flag: 'wx' });
  console.log('Created backend/.env');
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
  console.log('backend/.env already exists, leaving it unchanged');
}
