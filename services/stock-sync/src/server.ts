import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.ts";
import type { DirectusClient } from "./directus.ts";
import { DeliveryHandler, deliveryNoticeSchema, type DeliveryNotice } from "./delivery.ts";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from "./signature.ts";
import type { SyncSummary } from "./sync.ts";

export interface SyncState {
  running: boolean;
  last: SyncSummary | undefined;
  lastError: string | undefined;
  runNow: () => Promise<SyncSummary>;
}

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export interface BuildServerOptions {
  config: Pick<Config, "environment" | "logLevel" | "deliveryWebhookSecret">;
  directus: DirectusClient;
  syncState: SyncState;
  delivery?: DeliveryHandler;
  logger?: boolean;
  now?: () => number;
}

export function buildServer(options: BuildServerOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger === false ? false : { level: options.config.logLevel },
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });
  const delivery = options.delivery ?? new DeliveryHandler(options.directus, app.log);

  // Keep the raw body: the HMAC is over the bytes the depot sent, not our re-serialisation.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    request.rawBody = body as string;
    try {
      done(null, JSON.parse(body as string));
    } catch (error) {
      done(error as Error, undefined);
    }
  });

  app.get("/healthz", async (_request, reply) => {
    const directusUp = await options.directus.health();
    const body = {
      status: directusUp ? "ok" : "degraded",
      environment: options.config.environment,
      directus: directusUp ? "up" : "down",
      sync: {
        running: options.syncState.running,
        lastFinishedAt: options.syncState.last?.finishedAt ?? null,
        lastError: options.syncState.lastError ?? null,
      },
    };
    return reply.code(directusUp ? 200 : 503).send(body);
  });

  app.post<{ Body: DeliveryNotice }>(
    "/webhooks/delivery-notice",
    { schema: { body: deliveryNoticeSchema } },
    async (request, reply) => {
      const verdict = verifySignature({
        secret: options.config.deliveryWebhookSecret,
        signatureHeader: headerValue(request.headers[SIGNATURE_HEADER]),
        timestampHeader: headerValue(request.headers[TIMESTAMP_HEADER]),
        rawBody: request.rawBody ?? "",
        now: (options.now ?? Date.now)(),
      });
      if (!verdict.ok) {
        request.log.warn({ reason: verdict.reason, ip: request.ip }, "delivery notice rejected");
        return reply.code(401).send({ error: "invalid signature" });
      }

      const outcome = await delivery.apply(request.body);
      request.log.info({ noticeId: request.body.notice_id, store: request.body.store_code, outcome: outcome.status }, "delivery notice");
      switch (outcome.status) {
        case "duplicate":
          return reply.code(200).send({ status: "duplicate", notice_id: request.body.notice_id });
        case "unknown_store":
          return reply.code(422).send({ error: `unknown store ${request.body.store_code}` });
        case "applied":
          return reply.code(200).send({ ...outcome, notice_id: request.body.notice_id });
      }
    },
  );

  // Operator-triggered run; only reachable on the internal network via Traefik.
  app.post("/sync/run", async (_request, reply) => {
    if (options.syncState.running) {
      return reply.code(409).send({ error: "sync already running" });
    }
    const summary = await options.syncState.runNow();
    return reply.code(200).send(summary);
  });

  return app;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
