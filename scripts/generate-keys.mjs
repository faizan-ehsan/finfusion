/**
 * Generates local development secrets and writes/updates them in .env:
 *   - RS256 JWT keypair (JWT_PRIVATE_KEY / JWT_PUBLIC_KEY, PEM base64-encoded)
 *   - AES-256-GCM field-encryption key (FIELD_ENCRYPTION_KEY)
 *
 * These are DEV-ONLY secrets. Production uses KMS/External Secrets.
 * Cross-platform (Windows/macOS/Linux). Run: `node scripts/generate-keys.mjs`.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
const examplePath = join(root, '.env.example');

if (!existsSync(envPath)) {
  if (existsSync(examplePath)) {
    copyFileSync(examplePath, envPath);
    console.log('Created .env from .env.example');
  } else {
    writeFileSync(envPath, '');
    console.log('Created empty .env');
  }
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

const values = {
  JWT_PRIVATE_KEY: b64(privateKey),
  JWT_PUBLIC_KEY: b64(publicKey),
  FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
};

let env = readFileSync(envPath, 'utf8');
for (const [key, val] of Object.entries(values)) {
  const line = `${key}=${val}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  env = re.test(env) ? env.replace(re, line) : `${env.trimEnd()}\n${line}\n`;
}
writeFileSync(envPath, env);

console.log('✓ Generated RS256 JWT keypair and AES field-encryption key into .env');
console.log('  (dev-only secrets — never commit .env)');
