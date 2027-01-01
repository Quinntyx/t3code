import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  PreparedConnection,
} from "./model.ts";
import { ConnectionTransientError } from "./model.ts";
import { isHostCredentialRefusal } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  routeEntry,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
    };

export interface RouteConnection {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export interface EnvironmentConnectionLease extends RouteConnection {
  /** Saved routes whose host refused this device's credential before another route connected. */
  readonly refusedRouteIds: ReadonlyArray<string>;
  /** Saved routes that were dialed during this attempt. */
  readonly attemptedRouteIds?: ReadonlyArray<string>;
}

export type RouteCheck = "answered" | "silent" | "unchecked";
/**
 * "unprepared" means the route answered its check but could not be prepared;
 * "refused" means its host refused this device's credential.
 */
export type RoutePreflight = "ready" | "refused" | "unprepared" | "silent" | "unchecked";

const ROUTE_CHECK_TIMEOUT_MS = 2_500;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades with a second reconnect.
const ROUTE_CHECK_HEAD_START_MS = 500;

export interface ConnectionDriverConnectOptions {
  /**
   * When set and the first usable route has this route ID, try it directly without
   * pre-checking routes or waiting out the head start. Used when replacing a silent
   * socket whose host just answered a fresh check on that route.
   */
  readonly skipRouteCheckForId?: string;
  /** Cooled-down routes attempted only after every non-cooled route fails. */
  readonly cooledDownRouteIds?: ReadonlySet<string>;
  /** Zero-based retry offset rotating silent fallback attempts so no silent route starves. */
  readonly silentRouteOffset?: number;
  /** Remembered or switch-target route that keeps its own head start ahead of same-kind peers. */
  readonly prioritizedRouteId?: string;
}

export type ConnectionConnectOptions = ConnectionDriverConnectOptions;

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
      options?: ConnectionDriverConnectOptions,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RoutePreflight>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<RouteCheck>;
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

export const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  options?: ConnectionDriverConnectOptions,
) {
  const allRoutes = usableRoutes(entry);
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  const refusedRouteIds: Array<string> = [];
  const attemptedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute) {
    attemptedRouteIds.push(connectionRouteId(route.target));
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route).pipe(
      Scope.provide(routeScope),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(routeScope, exit))),
      Effect.result,
    );
    if (result._tag === "Failure") {
      if (result.failure._tag === "ConnectionTransientError") transient ??= result.failure;
      else blocked ??= result.failure;
      if (isHostCredentialRefusal(result.failure))
        refusedRouteIds.push(connectionRouteId(route.target));
    }
    return result;
  });

  const tryTier = Effect.fnUntraced(function* (
    tierRoutes: ReadonlyArray<ConnectionRoute>,
    initialHasTransient = false,
  ): Effect.fn.Return<EnvironmentConnectionLease | undefined, ConnectionAttemptError, R> {
    if (tierRoutes.length === 0) return undefined;
    // Scoped to this tier so a transient error in the non-cooled tier never skips silent fallbacks
    // in the cooled tier.
    let tierHasTransient = initialHasTransient;
    const attemptInTier = (route: ConnectionRoute) =>
      attempt(route).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result._tag === "Failure" && result.failure._tag === "ConnectionTransientError") {
              tierHasTransient = true;
            }
          }),
        ),
      );
    if (
      tierRoutes.length === 1 &&
      !initialHasTransient &&
      (blocked === undefined || transient !== undefined)
    ) {
      const result = yield* attemptInTier(tierRoutes[0]!);
      if (result._tag === "Success")
        return { ...result.success, refusedRouteIds, attemptedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      return undefined;
    }
    const checks = yield* Effect.forEach(tierRoutes, (route) =>
      Effect.forkChild(checkRoute(route)),
    );
    const headStart = yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS));
    const silent: Array<{ readonly route: ConnectionRoute; readonly index: number }> = [];
    const stillSilent: typeof silent = [];
    for (let start = 0; start < tierRoutes.length;) {
      const kind = connectionRouteKind(tierRoutes[start]!);
      let end = start + 1;
      const isPrioritized =
        options?.prioritizedRouteId !== undefined &&
        connectionRouteId(tierRoutes[start]!.target) === options.prioritizedRouteId;
      if (!isPrioritized) {
        while (end < tierRoutes.length && connectionRouteKind(tierRoutes[end]!) === kind) {
          end += 1;
        }
      }
      if (end - start === 1) {
        const route = tierRoutes[start]!;
        const checked = Fiber.join(checks[start]!);
        const check = yield* Effect.raceFirst(
          checked,
          Fiber.join(headStart).pipe(Effect.as<RouteCheck>("silent")),
        );
        if (check === "silent") {
          silent.push({ route, index: start });
        } else {
          const result = yield* attemptInTier(route);
          if (result._tag === "Success") {
            return { ...result.success, refusedRouteIds, attemptedRouteIds };
          }
          // An incompatible server is the same server on every route.
          if (result.failure.reason === "unsupported") return yield* result.failure;
        }
      } else {
        // Multiple routes share the same tier (e.g. work LAN and home LAN): race their checks so a
        // reachable peer connects immediately instead of waiting out a silent peer's head start.
        const pending = Array.from({ length: end - start }, (_, offset) => ({
          route: tierRoutes[start + offset]!,
          index: start + offset,
        }));
        while (pending.length > 0) {
          const raced = yield* Effect.raceAllFirst([
            ...pending.map((candidate, position) =>
              Fiber.join(checks[candidate.index]!).pipe(
                Effect.map((check) => ({ _tag: "Checked" as const, candidate, position, check })),
              ),
            ),
            Fiber.join(headStart).pipe(Effect.as({ _tag: "HeadStartExpired" as const })),
          ]);
          if (raced._tag === "HeadStartExpired") {
            silent.push(...pending);
            break;
          }
          pending.splice(raced.position, 1);
          if (raced.check === "silent") {
            silent.push(raced.candidate);
            continue;
          }
          const result = yield* attemptInTier(raced.candidate.route);
          if (result._tag === "Success") {
            return { ...result.success, refusedRouteIds, attemptedRouteIds };
          }
          if (result.failure.reason === "unsupported") return yield* result.failure;
        }
      }
      start = end;
    }
    while (silent.length > 0) {
      const { candidate, position, check } = yield* Effect.raceAllFirst(
        silent.map((candidate, position) =>
          Fiber.join(checks[candidate.index]!).pipe(
            Effect.map((check) => ({ candidate, position, check })),
          ),
        ),
      );
      silent.splice(position, 1);
      if (check === "silent") {
        stillSilent.push(candidate);
        continue;
      }
      const result = yield* attemptInTier(candidate.route);
      if (result._tag === "Success")
        return { ...result.success, refusedRouteIds, attemptedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
    }
    stillSilent.sort((left, right) => left.index - right.index);
    const offset =
      stillSilent.length > 1 ? (options?.silentRouteOffset ?? 0) % stillSilent.length : 0;
    const orderedSilent =
      offset === 0 ? stillSilent : [...stillSilent.slice(offset), ...stillSilent.slice(0, offset)];
    for (const { route } of orderedSilent) {
      // A route still silent after its whole check can hold the attempt open far
      // longer than the check did. Once another route in this tier failed in a way
      // that retries, the retry reaches the next rotated silent route sooner than waiting here.
      if (tierHasTransient) break;
      const hadTransientBefore = transient !== undefined;
      const result = yield* attemptInTier(route);
      if (result._tag === "Success")
        return { ...result.success, refusedRouteIds, attemptedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      // A route that never answered cannot explain why a host that answered refused,
      // but it must not discard a transient error already recorded before this silent attempt.
      if (!hadTransientBefore && blocked !== undefined) transient = undefined;
      if (!hadTransientBefore && blocked !== undefined) tierHasTransient = false;
    }
    return undefined;
  });

  let routes: ReadonlyArray<ConnectionRoute> = allRoutes;
  let skippedFirstFailedTransient = false;
  if (
    options?.skipRouteCheckForId !== undefined &&
    allRoutes.length > 0 &&
    connectionRouteId(allRoutes[0]!.target) === options.skipRouteCheckForId
  ) {
    const first = allRoutes[0]!;
    const result = yield* attempt(first);
    if (result._tag === "Success") return { ...result.success, refusedRouteIds, attemptedRouteIds };
    if (result.failure.reason === "unsupported") return yield* result.failure;
    skippedFirstFailedTransient = result.failure._tag === "ConnectionTransientError";
    routes = allRoutes.slice(1);
  }
  const cooledIds = options?.cooledDownRouteIds;
  const tiers: ReadonlyArray<ReadonlyArray<ConnectionRoute>> =
    cooledIds === undefined || cooledIds.size === 0 || routes.length <= 1
      ? [routes]
      : (() => {
          const ready = routes.filter((route) => !cooledIds.has(connectionRouteId(route.target)));
          const cooled = routes.filter((route) => cooledIds.has(connectionRouteId(route.target)));
          return ready.length === 0 || cooled.length === 0 ? [routes] : [ready, cooled];
        })();

  for (const [tierIndex, tier] of tiers.entries()) {
    const connected = yield* tryTier(tier, tierIndex === 0 && skippedFirstFailedTransient);
    if (connected !== undefined) return connected;
  }

  return yield* (
    transient ??
      blocked ??
      new ConnectionTransientError({
        reason: "endpoint-unavailable",
        ...translatableDetail(
          msg("{host} did not answer on any saved route.", { host: entry.target.label }),
        ),
      })
  );
});

export const preflightRoute = (
  check: Effect.Effect<RouteCheck>,
  prepare: Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  check.pipe(
    Effect.filterOrElse(
      (check): check is Exclude<RouteCheck, "answered"> => check !== "answered",
      () =>
        prepare.pipe(
          Effect.as<RoutePreflight>("ready"),
          Effect.catch((error) =>
            Effect.succeed<RoutePreflight>(
              isHostCredentialRefusal(error) ? "refused" : "unprepared",
            ),
          ),
        ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const httpClient = yield* HttpClient.HttpClient;

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (httpBaseUrl: string, environmentId: string, keepsItsHost: boolean) =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
      // Probe timeout is 2.5s while hedging waits 2s; a second request would only run for 500ms.
      hedge: false,
    }).pipe(
      Effect.option,
      // The connect this check leads to skips its own read. Every answer, even a
      // failure, replaces what an older check remembered.
      Effect.tap((descriptor) =>
        remote.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost),
      ),
      Effect.map((descriptor): RouteCheck =>
        Option.exists(descriptor, (value) => value.environmentId === environmentId)
          ? "answered"
          : "silent",
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(httpBaseUrl, entry.target.environmentId, routeKeepsItsHost(route)).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection) =>
    checkDescriptor(
      prepared.httpBaseUrl,
      prepared.environmentId,
      prepared.httpBaseUrl.startsWith("https:"),
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    options?: ConnectionDriverConnectOptions,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    yield* reportProgress({ stage: "preparing" });
    return yield* connectOverRoutes(
      entry,
      (route) => checkRoute(entry, route),
      Effect.fnUntraced(function* (route) {
        yield* reportProgress({ stage: "preparing" });
        const prepared = yield* resolver.prepare(routeEntry(entry, route));
        yield* reportProgress({ stage: "opening", prepared });
        const session = yield* sessions.connect(prepared);
        yield* reportProgress({ stage: "synchronizing", prepared });
        yield* session.ready;
        // The server closes a socket when its session expires, unless the same key renewed it.
        if (prepared.httpAuthorization?._tag === "Dpop") {
          yield* remote
            .renewDpopBeforeExpiry({
              expectedEnvironmentId: prepared.environmentId,
              expiresAtEpochMs: prepared.httpAuthorization.expiresAtEpochMs,
              ...(prepared.httpAuthorization.directConnection
                ? { directConnection: prepared.httpAuthorization.directConnection }
                : {}),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not renew the connection's credential.", { error }),
              ),
              Effect.forkScoped,
            );
        }
        return { prepared, session } satisfies RouteConnection;
      }),
      options,
    );
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed("silent" as const)
        : checkRoute(entry, route),
      resolver.prepare(routeEntry(entry, route)),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({ connect, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
