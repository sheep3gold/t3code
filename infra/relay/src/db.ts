import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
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

export function externalHyperdriveOrigin(urlText: string): Cloudflare.Hyperdrive.Origin {
  const url = new URL(urlText);
  // An origin fronted by Cloudflare Access (e.g. a database tunneled from a self-hosted
  // server) needs its service token, or every Hyperdrive connection is rejected.
  const accessClientId = process.env.RELAY_HYPERDRIVE_ACCESS_CLIENT_ID?.trim();
  const accessClientSecret = process.env.RELAY_HYPERDRIVE_ACCESS_CLIENT_SECRET?.trim();
  const base: Cloudflare.Hyperdrive.PublicOrigin = {
    scheme: "postgres",
    host: url.hostname,
    ...(url.port ? { port: Number(url.port) } : {}),
    database: url.pathname.replace(/^\//, ""),
    user: decodeURIComponent(url.username),
    password: Redacted.make(decodeURIComponent(url.password)),
  };
  if (accessClientId && accessClientSecret) {
    return {
      ...base,
      accessClientId: Redacted.make(accessClientId),
      accessClientSecret: Redacted.make(accessClientSecret),
    };
  }
  return base;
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
          clusterSize: "PS_1280",
          migrations: { dir: schema.out, table: "relay_migrations" },
          replicas: 2,
        }).pipe(RemovalPolicy.protect())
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

export const RelayHyperdrive = Effect.gen(function* () {
  // Resolved lazily: self-hosted relays (RELAY_DATABASE_URL) never provision PlanetScale.
  if (externalDatabaseUrl) {
    return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
      origin: externalHyperdriveOrigin(externalDatabaseUrl),
      caching: {
        disabled: true,
      },
      // Free Cloudflare plans cap Hyperdrive origins at 20 connections.
      originConnectionLimit: 20,
    });
  }
  const { stage } = yield* Alchemy.Stack;
  const { runtimeRole } = yield* PlanetscaleDatabase;
  return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
    // Hyperdrive pools connections itself, so a PgBouncer in front of Postgres only adds work.
    // It splits the limit across regional pools, and a query holds its connection for the whole
    // round trip, so too low a limit queues clients while Postgres is idle. More backends cost
    // CPU, and Hyperdrive can briefly exceed this: stay well under max_connections (250).
    origin: runtimeRole.origin,
    caching: {
      disabled: true,
    },
    originConnectionLimit: relayDatabaseMode(stage) === "shared-database" ? 180 : 40,
  });
});
