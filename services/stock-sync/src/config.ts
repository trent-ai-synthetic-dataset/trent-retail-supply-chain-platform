export interface Config {
  environment: string;
  port: number;
  logLevel: string;
  ofbiz: {
    baseUrl: string;
    username: string;
    password: string;
    rejectUnauthorized: boolean;
    pageSize: number;
  };
  directus: {
    url: string;
    token: string;
    batchSize: number;
  };
  sync: {
    intervalMinutes: number;
    runOnStart: boolean;
  };
  deliveryWebhookSecret: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function integer(name: string, fallback: number): number {
  const raw = optional(name, String(fallback));
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  return optional(name, String(fallback)).toLowerCase() === "true";
}

export function loadConfig(): Config {
  return {
    environment: optional("ENVIRONMENT", "dev"),
    port: integer("PORT", 8080),
    logLevel: optional("LOG_LEVEL", "info"),
    ofbiz: {
      baseUrl: required("OFBIZ_BASE_URL").replace(/\/+$/, ""),
      username: required("OFBIZ_USERNAME"),
      password: required("OFBIZ_PASSWORD"),
      rejectUnauthorized: bool("OFBIZ_TLS_REJECT_UNAUTHORIZED", true),
      pageSize: integer("OFBIZ_PAGE_SIZE", 500),
    },
    directus: {
      url: required("DIRECTUS_URL").replace(/\/+$/, ""),
      token: required("DIRECTUS_TOKEN"),
      batchSize: integer("DIRECTUS_BATCH_SIZE", 100),
    },
    sync: {
      intervalMinutes: integer("SYNC_INTERVAL_MINUTES", 15),
      runOnStart: bool("SYNC_RUN_ON_START", true),
    },
    deliveryWebhookSecret: required("DELIVERY_WEBHOOK_SECRET"),
  };
}
