# Supply chain and stores platform

Runs the two systems behind stock, orders and store data for Trent Retail's
120 stores and three depots (Leeds, Bristol, Glasgow), plus the glue that
keeps them in step:

- **Apache OFBiz** (`erp.retail.internal`): orders, inventory and procurement.
  Buyers, depot ops and store managers work here. Every store and depot is an
  OFBiz facility.
- **Directus** (`data.trentretail.example`): the store and product data the
  store apps, tills and the website read: stores, products, shelf prices,
  stock levels. Pricing edits shelf prices here; everything else is synced in.
- **stock-sync** (`services/stock-sync`): pulls products and per-store stock
  from OFBiz into Directus on a timer, and takes signed delivery notices from
  the depot WMS so a store's stock figure moves the minute the lorry is tipped.

Staff sign in to both systems with the company Keycloak (`sso.trentretail.example`,
realm `trent-retail`).

## Architecture

```
                       Internet / store VPN
                               |
                        +------+------+
                        |   Traefik   |  :80 :443  (Let's Encrypt for public hosts,
                        +--+---+---+--+             company CA for *.retail.internal)
   erp.retail.internal     |   |   |     data.trentretail.example
        +------------------+   |   +--------------------+
        v                      v                        v
  +-----------+        +--------------+          +-------------+      +-------+
  |  OFBiz    |        |  stock-sync  |          |  Directus   |----->| Redis |
  | :8443     |<-------|  :8080       |--------->|  :8055      |      +-------+
  | rest-api  |  JWT   |              |  static  |             |
  +-----+-----+        +------+-------+  token   +------+------+
        |                     ^                         |
        v                     |  HMAC-signed            v
  +-----------+               |  delivery notices  +-----------+
  | Postgres  |        +------+-------+            | Postgres  |
  | ofbiz     |        |  Depot WMS   |            | directus  |
  +-----------+        | (3 depots)   |            +-----------+
                       +--------------+

  Keycloak (sso.trentretail.example) ---- OIDC ----> OFBiz, Directus
```

Networks: `edge` (Traefik and anything it routes to), `erp` (OFBiz and its
database), `data` (Directus, its database and Redis). stock-sync sits on all
three. Only Traefik publishes host ports in prod.

## Data flow

```
 OFBiz                                   stock-sync                           Directus
 ------                                  ----------                           --------
 trentListProducts  ---- every 15 min ---->  mapProduct  ---- POST/PATCH ---->  products
 (paged, export=true)                        planUpsert       /items/products

 stores (status open) <------------------------------------- GET /items/stores
 trentListFacilityInventory(facilityId=store.code)
                    ---- per store ------->  mapInventory ---- POST/PATCH ---->  stock_levels
                                             planUpsert       /items/stock_levels

 Depot WMS ---- POST /webhooks/delivery-notice ---->  verify HMAC
                (X-Depot-Signature, X-Depot-Timestamp) notice_id seen?  ---->  delivery_notices
                                                      quantity += line  ---->  stock_levels
```

- Products and stock are **owned by OFBiz**. The sync only writes to Directus;
  nothing flows back. A product edited in the Data Studio is overwritten on
  the next run.
- Shelf prices are **owned by Directus** (pricing team) and never touch OFBiz.
- Stock figures are quantity on hand, not available-to-promise, because store
  picking does not reserve stock in OFBiz.
- A delivery notice is applied once. The depot WMS retries on anything but a
  2xx, and a replay answers `{"status":"duplicate"}`.

### OFBiz side

Only services marked `export="true"` are reachable over the OFBiz REST plugin,
so the two reads we need live in our own component,
`ofbiz/plugins/trentretail` (Groovy, no build step), mounted into the OFBiz
container:

| Service | Route | Returns |
| --- | --- | --- |
| `trentListProducts` | `GET /rest/services/trentListProducts?inParams={"viewIndex":0,"viewSize":500}` | sellable products with name, category, UOM, VAT code |
| `trentListFacilityInventory` | `GET /rest/services/trentListFacilityInventory?inParams={"facilityId":"LS-001"}` | QOH and ATP per product in one facility |

Both require a JWT from `POST /rest/auth/token` (Basic auth with the
`stock-sync` userLogin) and the `TRENT_STOCK_SYNC` permission, which the
component seeds as a security group.

### Directus side

Schema is in `directus/snapshot.yaml` (`stores`, `products`, `shelf_prices`,
`stock_levels`, `delivery_notices`). stock-sync authenticates with the static
token of the `stock-sync` user, whose role has read on `stores` and `products`
and create/read/update on `products`, `stock_levels` and `delivery_notices`.
Store apps and the website use their own read-only roles.

## Ports

| Service | Container port | Host port (dev only) | Public name |
| --- | --- | --- | --- |
| Traefik | 80, 443 | 80, 443 (dev: 80, dashboard 8090) | |
| OFBiz | 8443 (https) | 8443 | `erp.retail.internal` |
| OFBiz Postgres | 5432 | 5432 | |
| Directus | 8055 | 8055 | `data.trentretail.example` |
| Directus Postgres | 5432 | 5433 | |
| Directus Redis | 6379 | | |
| stock-sync | 8080 | 8080 | `stock-sync.retail.internal` (webhooks + health, internal ranges only) |

## Deploy

### dev (laptop)

```sh
cp .env.example .env            # fill in the change-me values
echo "127.0.0.1 erp.retail.internal data.trentretail.example stock-sync.retail.internal" | sudo tee -a /etc/hosts
make dev                        # compose + dev override: host ports, no TLS, OFBiz demo data
make logs SERVICE=ofbiz         # first boot loads seed/demo data; allow 5-10 minutes
make schema-apply               # once Directus is healthy
```

Then:

1. Directus: sign in as the admin from `.env`, create role `Stock Sync` with the
   permissions above, create user `stock-sync` with a static token, and put
   the token in `DIRECTUS_SYNC_TOKEN`. Create the `Store Staff` role and put
   its id in `DIRECTUS_SSO_DEFAULT_ROLE_ID` (dev disables SSO registration).
2. OFBiz: in partymgr create userLogin `stock-sync`, add it to security group
   `TRENT_STOCK_SYNC`, and put the password in `OFBIZ_SYNC_PASSWORD`.
3. `make dev` again to restart stock-sync with the tokens, then
   `curl localhost:8080/healthz` and `curl -X POST localhost:8080/sync/run`.

The dev override runs stock-sync from the bind-mounted `src/` with
`node --watch`, so edits reload without a rebuild.

### prod (one VM per site)

1. Provision a VM with Docker, open 80/443, point `data.trentretail.example`
   at it and add `erp.retail.internal` / `stock-sync.retail.internal` to the
   internal DNS.
2. Clone this repo to `/opt/supply-chain`, copy `.env.example` to `.env` and
   fill every value from the password manager. `DIRECTUS_SECRET` must not
   change between deploys or every session is dropped.
3. Drop the company CA wildcard cert for `*.retail.internal` into
   `traefik/certs/retail.internal.crt` and `.key`. Let's Encrypt handles the
   public host; `traefik/acme/acme.json` is created on first start (`chmod 600`).
4. Register the Directus client in Keycloak with redirect URI
   `https://data.trentretail.example/auth/login/keycloak/callback` and put the
   secret in `KEYCLOAK_DIRECTUS_CLIENT_SECRET`.
5. `make up`, wait for `make ps` to show every service healthy, then
   `make schema-apply` and the two service-account steps from dev.
6. Set `OFBIZ_DATA_LOAD=none` in `.env` after the first boot so a restart never
   reloads seed data.

Whitelisted source ranges for the internal hosts are in
`traefik/dynamic/routers.yml` (`internal-only`). Add a site's VPN range there
when a site comes online.

## How services talk to each other

| From | To | How | Credential |
| --- | --- | --- | --- |
| Traefik | OFBiz | `https://ofbiz:8443` (self-signed, `insecureSkipVerify` on the compose network) | none |
| Traefik | Directus | `http://directus:8055` | none |
| stock-sync | OFBiz | `https://ofbiz:8443/rest/...`, JWT from `/rest/auth/token` | `OFBIZ_SYNC_USER` / `OFBIZ_SYNC_PASSWORD` |
| stock-sync | Directus | `http://directus:8055/items/...` | `DIRECTUS_SYNC_TOKEN` (Bearer) |
| Depot WMS | stock-sync | `POST https://stock-sync.retail.internal/webhooks/delivery-notice` | `DELIVERY_WEBHOOK_SECRET`, HMAC-SHA256 over `${timestamp}.${body}` in `X-Depot-Signature: sha256=<hex>`, `X-Depot-Timestamp` within 5 minutes |
| Directus | Keycloak | OIDC discovery at `KEYCLOAK_ISSUER_URL` | `KEYCLOAK_DIRECTUS_CLIENT_SECRET` |

Delivery notice body:

```json
{
  "notice_id": "DN-LEEDS-000123",
  "depot": "leeds",
  "store_code": "LS-001",
  "delivered_at": "2026-03-01T05:30:00Z",
  "lines": [{ "sku": "TR-0001", "quantity": 24 }, { "sku": "TR-0002", "quantity": 6 }]
}
```

## Operations

### Logs

Everything logs JSON to the Docker log driver (20 MB x 5 per container).
`make logs SERVICE=stock-sync`. A sync run ends with one `stock sync finished`
line carrying counts per collection and the codes of any stores that failed.
Delivery notices log `delivery notice` with the outcome; a rejected signature
logs `delivery notice rejected` with the caller's IP.

### Health

- `GET https://stock-sync.retail.internal/healthz`: 200 when Directus answers,
  503 otherwise, with the last sync's finish time and error.
- Directus: `GET /server/health`. OFBiz: `GET /rest/application.wadl` behind
  the container healthcheck.
- `POST /sync/run` forces a sync (409 if one is running). It is not routed
  through Traefik; from the VM:
  `docker compose exec stock-sync wget -qO- --post-data= http://localhost:8080/sync/run`.

### Backup

`make backup` dumps both Postgres databases to `backups/<date>/`. The site
backup job runs it nightly at 02:00 and ships the directory to the head
office NAS. Directus uploads live in the `directus-uploads` volume; we store
no files in Directus today, so they are not in the backup set. OFBiz runtime
state (`ofbiz-runtime`) is rebuildable and not backed up.

Restore: stop the stack, `docker compose up -d ofbiz-db directus-db`,
`gunzip -c ... | docker compose exec -T ofbiz-db psql -U ofbiz`, same for
Directus, then `make up`.

### Upgrade

- **Directus**: bump the tag in `docker-compose.yml`, `make up`. Directus
  migrates its own tables on start. Then `make schema-snapshot` and commit the
  diff if the snapshot format moved.
- **OFBiz**: patch releases (`24.09.x`) are a tag bump and `make up`; the
  entrypoint reapplies config. A major release needs a restore test first:
  check `ofbiz/plugins/trentretail` still loads (the Groovy script path and
  the `export="true"` attribute are the parts that have moved before).
- **stock-sync**: `make build && make up`. Changes to the mapping are covered
  by `make test`.
- **Traefik / Postgres / Redis**: tag bump. Postgres majors need a dump and
  restore.

### Routine

- A store that closes: set `status=closed` in Directus. The sync skips it and
  its stock rows stay as they were.
- A new store: create the facility in OFBiz first, then the `stores` row with
  `code` = facilityId and `status=opening`. The next run creates its stock rows.
- Unknown SKUs in a delivery notice are applied for the known lines and logged
  with `unknownSkus`; the depot gets them in the response.

## Development

```sh
cd services/stock-sync
npm ci
npm run lint && npm run typecheck && npm test
```

CI (`.github/workflows/ci.yml`) runs the same plus a Docker build and
`docker compose config` for both compose files.
