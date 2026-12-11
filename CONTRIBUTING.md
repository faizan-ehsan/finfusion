# Working on FinFusion

## Branches

- `main` always builds and runs.
- Work on a branch named after the change, for example `feat/m08-order-book` or `fix/send-limit`.
- Open a pull request into `main` and ask a teammate to review it.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org):

```
feat(payments): add scheduled bank transfers
fix(web): keep the Urdu layout right-to-left on the cards page
docs(adr): record the card vault decision
```

## Before you push

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## Definition of done for a module

- Its features work end to end on the web and on mobile.
- Unit and integration tests pass, and money movements keep the ledger balanced.
- English and Urdu, light and dark themes work.
- The service README and the relevant docs are updated.

## Never commit

- `.env` or any real secret (the `.gitignore` already blocks `.env`, `*.pem` and `*.key`)
- `node_modules`, build output (`dist`, `.next`, `build`) or logs
