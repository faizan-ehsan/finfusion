// Isolates whether a failing step-up is the password or the client.
//   node scripts/probe-stepup.mjs [email]
const GW = process.env.GW ?? 'http://localhost:8080/api/v1';
const PW = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const EMAIL = process.argv[2] ?? 'ayesha@finfusion.local';

const login = await fetch(`${GW}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: EMAIL, password: PW }),
});
console.log(`login ${EMAIL}: ${login.status}`);
if (!login.ok) {
  console.log('  -> the seed password does not open this account');
  process.exit(1);
}
const { accessToken } = await login.json();

const ch = await fetch(`${GW}/auth/step-up`, {
  headers: { authorization: `Bearer ${accessToken}` },
});
const challenge = await ch.json();
console.log(`challenge: ${ch.status} ${JSON.stringify(challenge)}`);

const up = await fetch(`${GW}/auth/step-up`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
  body: JSON.stringify({ password: PW }),
});
const body = await up.text();
console.log(`step-up POST: ${up.status}`);
console.log(`  ${body.slice(0, 200)}`);
console.log(
  up.ok
    ? '\n  VERDICT: server accepts this password. A failure in the UI is the client.\n'
    : '\n  VERDICT: server refuses it too. The password or account is wrong.\n',
);
