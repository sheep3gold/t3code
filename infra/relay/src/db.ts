import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { relayDatabaseMode } from "./dbConfig.ts";

// Self-hosted deployments point at their own Postgres (e.g. Neon free tier)
// instead of provisioning the shared PlanetScale cluster.
export const externalDatabaseUrl = process.env.RELAY_DATABASE_URL?.trim();

export function externalHyperdriveOrigin(urlText: string): Cloudflare.Hyperdrive.PublicOrigin {
  const url = new URL(urlText);
  return {
    scheme: "postgres",
    host: url.hostname,
    ...(url.port ? { port: Number(url.port) } : {}),
    database: url.pathname.replace(/^\//, ""),
    user: decodeURIComponent(url.username),
    password: Redacted.make(decodeURIComponent(url.password)),
  };
}

export class RelayDb extends Context.Service<
  RelayDb,
  EffectPgDatabase & {
    readonly $client: PgClient;
  }
>()("t3code-relay/db/RelayDb") {}

export class RelayTransactions extends Context.Service<
  RelayTransactions,
  {
    readonly withTransaction: RelayDb["Service"]["$client"]["withTransaction"];
  }
>()("t3code-relay/db/RelayTransactions") {
  static readonly layer = Layer.effect(
    RelayTransactions,
    Effect.gen(function* () {
      const db = yield* RelayDb;
      return RelayTransactions.of({
        withTransaction: db.$client.withTransaction,
      });
    }),
  );
}

export const PlanetscaleDatabase = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const schema = yield* Drizzle.Schema("RelaySchema", {
    schema: "./src/persistence/schema.ts",
    out: "./migrations/postgres",
    dialect: "postgres",
  });

  const mode = relayDatabaseMode(stage);
  const database =
    mode === "shared-database"
      ? yield* Planetscale.PostgresDatabase("RelayPostgresDatabase", {
          name: "t3coderelay",
          region: { slug: "us-west" },
          clusterSize: "PS_320",
          migrations: { dir: schema.out, table: "relay_migrations" },
          replicas: 2,
        }).pipe(RemovalPolicy.retain())
      : yield* Planetscale.PostgresDatabase.ref("RelayPostgresDatabase", {
          stage: "prod",
        });
  const branch =
    mode === "stage-branch"
      ? yield* Planetscale.PostgresBranch("RelayPostgresBranch", {
          database,
          migrations: { dir: schema.out, table: "relay_migrations" },
        })
      : undefined;

  const runtimeRole = yield* Planetscale.PostgresRole("RelayPostgresRuntimeRole", {
    database,
    ...(branch ? { branch } : {}),
    inheritedRoles: ["pg_read_all_data", "pg_write_all_data"],
  });

  return { branch, database, runtimeRole };
});

// Created in the PlanetScale dashboard on prod's main branch; Alchemy has no resource for it.
// A dedicated bouncer runs off the primary node, so pooling no longer competes with Postgres for CPU.
const RELAY_DEDICATED_PGBOUNCER = "relay";

export const RelayHyperdrive = Effect.gen(function* () {
  // Resolved lazily: self-hosted relays (RELAY_DATABASE_URL) never provision PlanetScale.
  const planetscaleOrigin = Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const { runtimeRole } = yield* PlanetscaleDatabase;
    // Through PgBouncer: direct connections cap Hyperdrive at Postgres's max_connections (100).
    // PlanetScale routes `user|bouncer` on port 6432 to that dedicated bouncer.
    return relayDatabaseMode(stage) === "shared-database"
      ? Output.map(runtimeRole.pooledOrigin, (origin) => ({
          ...origin,
          user: `${origin.user}|${RELAY_DEDICATED_PGBOUNCER}`,
        }))
      : runtimeRole.pooledOrigin;
  });
  return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
    origin: externalDatabaseUrl
      ? externalHyperdriveOrigin(externalDatabaseUrl)
      : yield* planetscaleOrigin,
    caching: {
      disabled: true,
    },
    // Free Cloudflare plans cap Hyperdrive origins at 20 connections.
    originConnectionLimit: externalDatabaseUrl ? 20 : 200,
  });
});
