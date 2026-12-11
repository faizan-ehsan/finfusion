# FinFusion developer commands.
# On Windows, run these from Git Bash / WSL2, or use the equivalent pnpm scripts / scripts/*.ps1.

COMPOSE = docker compose -f infra/docker-compose/docker-compose.yml

.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

.PHONY: install
install: ## Install all workspace dependencies
	pnpm install

.PHONY: up
up: ## Start the full local infrastructure (databases, Kafka, observability)
	$(COMPOSE) --profile infra up -d

.PHONY: up-all
up-all: ## Start infrastructure + local HTTPS (profile all), then every service and the web app
	$(COMPOSE) --profile all up -d
	# The services run as Node processes, not containers: there is no `apps`
	# profile until container images arrive with M15 (ADR-024). `pnpm dev`
	# starts every service and the web app in watch mode; Caddy serves them on
	# https://localhost:8443.
	pnpm dev

.PHONY: up-tls
up-tls: ## Start only Caddy: https://localhost:8443 -> gateway :8080 and web :3000
	$(COMPOSE) --profile tls up -d caddy

.PHONY: new-service
new-service: ## Scaffold a service on the platform template: make new-service name=ledger-audit port=3011
	node scripts/new-service.mjs --name $(name) --port $(port)

.PHONY: replay
replay: ## Re-publish outbox events (dry run unless apply=1): make replay service=payments since=2026-11-01
	node scripts/replay-outbox.mjs --service $(service) --since $(since) $(if $(until),--until $(until)) $(if $(topic),--topic $(topic)) $(if $(apply),--apply)

.PHONY: down
down: ## Stop all containers
	$(COMPOSE) down

.PHONY: clean
clean: ## Stop containers and remove local data volumes
	$(COMPOSE) down -v

.PHONY: logs
logs: ## Tail infrastructure logs
	$(COMPOSE) logs -f

.PHONY: ps
ps: ## Show running containers
	$(COMPOSE) ps

.PHONY: keys
keys: ## Generate local dev secrets (RS256 JWT keypair + AES field key) into .env
	node scripts/generate-keys.mjs

.PHONY: seed
seed: ## Seed demo users, money, cards and a verified shop (needs the services running)
	pnpm run seed

.PHONY: lint
lint: ## Lint all packages
	pnpm lint

.PHONY: typecheck
typecheck: ## Typecheck all packages
	pnpm typecheck

.PHONY: test
test: ## Run all tests
	pnpm test

.PHONY: build
build: ## Build all packages
	pnpm build

.PHONY: format
format: ## Format the codebase
	pnpm format
