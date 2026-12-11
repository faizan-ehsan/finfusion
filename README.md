<div align="center">

# FinFusion

**A Next-Gen FinTech App: one account, one dashboard and one ledger for fiat money and cryptocurrency.**

Final Year Project · BS Computer Science · COMSATS University Islamabad, Lahore Campus · Session 2023–2027

</div>

> **Sandbox mode, no real money.** Banks, the card network, billers and KYC checks are simulated.
> Every balance is demo money.

## Team

| Name | Registration no. |
|---|---|
| Muhammad Hussain | FA23-BCS-120 |
| Faizan Ehsan (group leader) | FA23-BCS-183 |
| Muhammad Ahad Usman | FA23-BCS-204 |

**Supervisor:** Mr. Abdul Qayyum, Lecturer, Department of Computer Science

## What is built (FYP-I, modules M00–M07)

| Module | What it does |
|---|---|
| M00 Platform foundation | Monorepo, service template, API gateway, design tokens, Docker Compose |
| M01 Identity and trust | Sign-up with a one-time code, passwords, two-step sign-in (TOTP), passkeys, sessions, tiered KYC, profiles, notifications |
| M02 Money core | Double-entry ledger, fiat and crypto wallets, currency conversion with locked quotes, live balances |
| M03 Payments I | Send money by @tag, phone or QR, money requests, bank transfers, payment links, scheduled payments, receipts |
| M04 Payments II | Bills, auto-pay, mobile top-ups, remittance, mass payouts, savings, spending insights |
| M05 Cards | Virtual cards, encrypted card vault, spending controls, simulated card network, 3-D Secure |
| M06 Merchant suite | Merchant onboarding (KYB), hosted checkout, SDK, invoices, subscriptions, T+2 settlement, disputes, webhooks |
| M07 Agents and engagement | Cash agents (cash-in and cash-out), cashback and rewards, monthly statements, nano-loans and credit score |

Everything runs on the web (customer app, merchant portal, agent portal and admin console) and on mobile
(Flutter), in English and Urdu (right-to-left), in light and dark themes.

**Planned for FYP-II:** crypto trading engine (M08), blockchain wallets on an Ethereum test network (M09),
AI fraud detection (M12), admin and compliance tools (M13), hardening and deployment (M15).

## Tech stack

| Area | Technology |
|---|---|
| Backend | Node.js 22, NestJS, TypeScript; nine services behind an API gateway |
| Web | Next.js (React), Tailwind CSS |
| Mobile | Flutter (Dart), Riverpod, go_router |
| Data | PostgreSQL (ledger and all service data), Redis, MinIO (receipts and statements) |
| Security | argon2id, JWT, TOTP, passkeys (WebAuthn), AES-256-GCM, HMAC-SHA256 |
| Testing | Vitest, Playwright, flutter test, k6 |
| Tooling | pnpm workspaces, Turborepo, Docker Compose, Prometheus, Grafana |

## Repository layout

```
finfusion/
├── apps/
│   ├── web/         Next.js: customer app, merchant portal (/m), agent portal (/a), admin console (/admin)
│   ├── mobile/      Flutter: customer app and agent app
│   └── demo-shop/   a small shop on another origin that pays through the SDK
├── services/        auth, identity-kyc, user-profile, notification, money, payments,
│                    card-issuing, merchant, engagement, api-gateway, and the service template
├── packages/        shared code: config, dto, events, ledger-kit, persistence, testing, ui, sdk-js
├── infra/           Docker Compose (PostgreSQL, Redis, MinIO, MailHog, ...), Grafana, Prometheus
├── k6/              load tests
├── docs/            architecture, API standards, decisions (ADRs), threat models, sequence diagrams, ERDs
└── scripts/         start/stop scripts, seed data and verification scripts
```

## Run it on Windows

### 1. Install once

- **Git** – https://git-scm.com
- **Node.js 22 LTS** – https://nodejs.org
- **pnpm 9** – after installing Node, run `corepack enable`
- **Docker Desktop** – https://www.docker.com/products/docker-desktop (WSL 2 backend)
- **VS Code** – https://code.visualstudio.com
- **Flutter** – only needed to rebuild the mobile app

### 2. First-time setup (after cloning)

Open the folder in VS Code, then open a terminal (**Terminal → New Terminal**) and run:

```powershell
pnpm install                         # install all dependencies
node scripts/generate-keys.mjs       # create .env and the development keys
pnpm build                           # build all services, packages and the web app
```

Optional, for the mobile app in the browser:

```powershell
cd apps/mobile; flutter pub get; flutter build web; cd ../..
```

### 3. Start everything

1. Start **Docker Desktop** and wait until it says *Engine running*.
2. In the VS Code terminal:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1
```

The script starts PostgreSQL, Redis, MinIO and MailHog in Docker, the nine services and the
gateway, the web app and the mobile preview. Each service creates its own database tables on first start.

3. The first time only, create the demo accounts and data:

```powershell
pnpm seed
```

### 4. Open it

| What | Address |
|---|---|
| Web app (customer) | http://localhost:3000 |
| Merchant portal | http://localhost:3000/m |
| Agent portal | http://localhost:3000/a |
| Admin console | http://localhost:3000/admin/login |
| Mobile app (in the browser) | http://localhost:8090 |
| API gateway | http://localhost:8080/api/v1 |
| API documentation (per service) | http://localhost:3002/api/docs … http://localhost:3010/api/docs |
| MailHog (emails and codes) | http://localhost:8025 |
| MinIO console | http://localhost:9001 |

### 5. Demo accounts (created by `pnpm seed`)

All four use the password **`Sup3rSecret!23`**.

| Email | Role in the demo |
|---|---|
| ayesha@finfusion.local | Customer; also reviews KYC cases in the admin console |
| bilal@finfusion.local | Customer and owner of the merchant *Lahore Coffee Roasters* |
| usman@finfusion.local | Super-agent: *Raza General Store* |
| sana@finfusion.local | Agent under Usman: *Malik Mobile & Easyload* |

### 6. Stop everything

```powershell
powershell -ExecutionPolicy Bypass -File scripts\shutdown.ps1
```

## Services and ports

| Service | Port | Owns |
|---|---|---|
| api-gateway | 8080 | single entry point, routes `/api/v1/*` by path |
| auth | 3002 | accounts, passwords, sessions, two-step sign-in, passkeys |
| identity-kyc | 3003 | KYC cases, tiers and limits |
| user-profile | 3004 | profiles, @tags, contacts |
| notification | 3005 | email, in-app notifications |
| money | 3006 | double-entry ledger, wallets, currency conversion |
| payments | 3007 | P2P, bank transfers, bills, remittance, savings, insights |
| card-issuing | 3008 | virtual cards, card vault, simulated card network, 3-D Secure |
| merchant | 3009 | merchants, checkout, invoices, subscriptions, settlement, disputes |
| engagement | 3010 | agents, rewards, statements, nano-loans |

## Development

```powershell
pnpm lint        # lint every package
pnpm typecheck   # strict type check
pnpm test        # unit tests
pnpm build       # build everything
```

The integration test suites use a real PostgreSQL database and refuse to run while the stack is up:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\test-all.ps1
```

Commits follow **Conventional Commits** (`feat(scope): ...`, `fix(scope): ...`).

## Documentation

- `docs/architecture/c4-context.md` – system context and containers
- `docs/api-standards.md` – the API rules every service follows
- `docs/decisions/` – architecture decision records (ADRs)
- `docs/chart-of-accounts.md` and `docs/posting-schemes.md` – how the ledger records money
- `docs/threat-model/` – STRIDE threat models
- `docs/sequence-diagrams*.md` and `docs/erd-*.md` – diagrams
- `services/*/README.md` – one README per service

## License

Private academic project. All rights reserved by the team.
