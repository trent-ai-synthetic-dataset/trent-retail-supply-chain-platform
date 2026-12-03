COMPOSE      = docker compose
COMPOSE_DEV  = $(COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml
SYNC_DIR     = services/stock-sync

.PHONY: help up down dev dev-down logs ps build test lint config schema-apply schema-snapshot backup

help:
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-16s %s\n", $$1, $$2}'

up: ## Start the prod-shaped stack
	$(COMPOSE) up -d

down: ## Stop the prod-shaped stack
	$(COMPOSE) down

dev: ## Start the stack with the dev override (host ports, no TLS)
	$(COMPOSE_DEV) up -d

dev-down: ## Stop the dev stack
	$(COMPOSE_DEV) down

logs: ## Tail logs (SERVICE=name to narrow)
	$(COMPOSE) logs -f --tail=200 $(SERVICE)

ps: ## Show container state
	$(COMPOSE) ps

config: ## Validate both compose files
	$(COMPOSE) config -q
	$(COMPOSE_DEV) config -q

build: ## Build the stock-sync image
	$(COMPOSE) build stock-sync

test: ## Unit tests for stock-sync
	cd $(SYNC_DIR) && npm ci && npm test

lint: ## Lint and type-check stock-sync
	cd $(SYNC_DIR) && npm ci && npm run lint && npm run typecheck

schema-apply: ## Apply directus/snapshot.yaml to the running Directus
	$(COMPOSE) exec directus npx directus schema apply --yes /directus/snapshot/snapshot.yaml

schema-snapshot: ## Write the running Directus schema back to directus/snapshot.yaml
	$(COMPOSE) exec directus npx directus schema snapshot --yes /directus/snapshot/snapshot.yaml

backup: ## Dump both Postgres databases to ./backups/<date>/
	@mkdir -p backups/$$(date +%F)
	$(COMPOSE) exec -T ofbiz-db pg_dumpall -U ofbiz | gzip > backups/$$(date +%F)/ofbiz.sql.gz
	$(COMPOSE) exec -T directus-db pg_dump -U directus directus | gzip > backups/$$(date +%F)/directus.sql.gz
	@echo "written to backups/$$(date +%F)/"
