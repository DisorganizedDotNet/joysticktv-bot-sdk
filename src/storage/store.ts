import { and, asc, desc, eq, gt, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { SdkDb } from "./db";
import { blockedUsers, channelSettings, installs, outgoingMessages, pendingEvents, sdkMeta, seenEvents, streamSessions, viewerPresence } from "./schema";

export type Install = typeof installs.$inferSelect;
export type Tokens = Pick<Install, "accessToken" | "refreshToken" | "expiresAt">;
/** How time is read (tests pass a fake). */
export type Clock = { now(): number };
export type ChannelRow = typeof channelSettings.$inferSelect;

export const newSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const userKey = (u: string) => u.trim().toLowerCase();

/** The `nextAttemptAt` of a pending row that will never be run again. */
export const NEVER = Number.MAX_SAFE_INTEGER;

/**
 * `channelOf` reads the channel an access token belongs to. The store doesn't know how tokens are made: whoever creates
 * it says.
 */
/** How long event ids are remembered, and how often they're cleaned up: the bot's tuning. */
export type StoreOptions = { seenKeepMs: number; housekeepingMs: number };

export function createStore(db: SdkDb, clock: Clock, channelOf: (accessToken: string) => string | null = () => null, o: StoreOptions = { seenKeepMs: 7 * 86_400_000, housekeepingMs: 3_600_000 }) {
  /** Last streamer username saved per channel, so noteStreamer only touches the database when it changes. */
  const streamerSeen = new Map<string, string>();
  let lastPrune = 0;
  const store = {
    installs: {
      all: () => db.select().from(installs).all(),
      /** Saves a new install, or refreshes the channel's existing one so a channel never has two. */
      save(t: Tokens): Install {
        const channelId = channelOf(t.accessToken);
        const existing = channelId
          ? db.select().from(installs).where(eq(installs.channelId, channelId)).orderBy(desc(installs.id)).get()
          : undefined;
        if (existing) {
          store.installs.update(existing.id, t);
          return { ...existing, ...t };
        }
        return db.insert(installs).values({ ...t, channelId }).returning().get();
      },
      /** The channel's install (newest), if it has one. */
      byChannel: (channelId: string): Install | undefined =>
        db.select().from(installs).where(eq(installs.channelId, channelId)).orderBy(desc(installs.id)).get(),
      update: (id: number, t: Tokens) => db.update(installs).set(t).where(eq(installs.id, id)).run(),
      /**
       * Stores the tokens a refresh returned, but only if the stored refresh token is still the one that refresh used.
       * If the install was approved again meanwhile, its newer tokens stay. Returns whether anything was written.
       */
      rotate(id: number, t: Tokens, usedRefreshToken: string): boolean {
        return (
          db
            .update(installs)
            .set(t)
            .where(and(eq(installs.id, id), eq(installs.refreshToken, usedRefreshToken)))
            .returning({ id: installs.id })
            .all().length > 0
        );
      },
      remove: (id: number) => db.delete(installs).where(eq(installs.id, id)).run(),
      /** Fills channel_id on older rows and drops duplicate installs of a channel, keeping the newest. */
      tidy() {
        for (const r of store.installs.all().filter((r) => !r.channelId)) {
          const ch = channelOf(r.accessToken);
          if (ch) db.update(installs).set({ channelId: ch }).where(eq(installs.id, r.id)).run();
        }
        db.run(
          sql`DELETE FROM installs WHERE channel_id IS NOT NULL AND id NOT IN (SELECT MAX(id) FROM installs WHERE channel_id IS NOT NULL GROUP BY channel_id)`,
        );
      },
    },

    /** Returns true the first time an event id is seen. */
    seen(id: string | undefined): boolean {
      if (!id) return true;
      const inserted = db
        .insert(seenEvents)
        .values({ id, at: clock.now() })
        .onConflictDoNothing()
        .returning({ id: seenEvents.id })
        .all();
      if (clock.now() - lastPrune > o.housekeepingMs) store.pruneSeen();
      return inserted.length > 0;
    },

    /**
     * Events that must not be lost (tips): written before the handler runs, removed when it has finished.
     *
     * A row is always owned by at most one runner. `nextAttemptAt` is the time before which nobody else may touch it:
     * while a handler runs it is a lease held by that runner, after a failure it is the wait before the next try.
     * `attempts` counts how many times a handler run has started, so a run that never reports back (a crash, a hang)
     * still counts.
     */
    pending: {
      /**
       * Takes an event in: records its id as seen and stores it as pending with its first run started and leased to
       * the caller, together or not at all. False if the id was seen before (nothing is stored).
       *
       * `held`: no run is started. The row waits `leaseMs` (for something that completes it, see `release`), then is
       * due like any other and gets its first run from the retry pass.
       */
      accept(id: string, type: string, channelId: string, payload: Record<string, unknown>, leaseMs: number, held = false): boolean {
        const now = clock.now();
        return db.transaction(
          (tx) => {
            const fresh = tx.insert(seenEvents).values({ id, at: now }).onConflictDoNothing().returning({ id: seenEvents.id }).all().length > 0;
            if (!fresh) return false;
            // A row may be there although the id is no longer remembered as seen: one given up on is kept longer than
            // seen ids are. Then this is a repeat of it, not a new event.
            return (
              tx
                .insert(pendingEvents)
                .values({ id, type, channelId, payload, receivedAt: now, attempts: held ? 0 : 1, nextAttemptAt: now + leaseMs })
                .onConflictDoNothing()
                .returning({ id: pendingEvents.id })
                .all().length > 0
            );
          },
          { behavior: "immediate" },
        );
      },
      /**
       * Starts the first run of a held row with its payload completed. It succeeds for exactly one caller, and only
       * while no run has started: once the retry pass has taken the row, it runs as it was stored.
       */
      release(id: string, payload: Record<string, unknown>, leaseMs: number): boolean {
        return (
          db
            .update(pendingEvents)
            .set({ payload, attempts: 1, nextAttemptAt: clock.now() + leaseMs })
            .where(and(eq(pendingEvents.id, id), eq(pendingEvents.attempts, 0), ne(pendingEvents.nextAttemptAt, NEVER)))
            .returning({ id: pendingEvents.id })
            .all().length > 0
        );
      },
      /**
       * Takes a due row for another run. It succeeds for exactly one caller: the row must still be exactly as the
       * caller read it, so a second process (or a second pass) that read the same row loses.
       */
      claim(row: { id: string; attempts: number; nextAttemptAt: number }, leaseMs: number): boolean {
        return (
          db
            .update(pendingEvents)
            .set({ attempts: row.attempts + 1, nextAttemptAt: clock.now() + leaseMs })
            .where(and(eq(pendingEvents.id, row.id), eq(pendingEvents.attempts, row.attempts), eq(pendingEvents.nextAttemptAt, row.nextAttemptAt)))
            .returning({ id: pendingEvents.id })
            .all().length > 0
        );
      },
      // What follows a run is fenced by which run it was (`run`: the row's `attempts` when that run started). A run
      // that reports after another run has taken the tip, or after the tip was given up on, changes nothing.
      /** Extends the hold of a run that is still going. False if that run no longer holds the tip. */
      renew: (id: string, run: number, leaseMs: number): boolean =>
        db
          .update(pendingEvents)
          .set({ nextAttemptAt: clock.now() + leaseMs })
          .where(and(eq(pendingEvents.id, id), eq(pendingEvents.attempts, run), ne(pendingEvents.nextAttemptAt, NEVER)))
          .returning({ id: pendingEvents.id })
          .all().length > 0,
      /**
       * Handled: remove it. With `run`, only if that run still holds the tip. False if nothing was removed.
       */
      done: (id: string, run?: number): boolean =>
        db
          .delete(pendingEvents)
          .where(run === undefined ? eq(pendingEvents.id, id) : and(eq(pendingEvents.id, id), eq(pendingEvents.attempts, run), ne(pendingEvents.nextAttemptAt, NEVER)))
          .returning({ id: pendingEvents.id })
          .all().length > 0,
      /** The run failed: say why and when the next one may start. False if that run no longer holds the tip. */
      failed: (id: string, run: number, error: string, retryInMs: number): boolean =>
        db
          .update(pendingEvents)
          .set({ nextAttemptAt: clock.now() + retryInMs, lastError: error.slice(0, 300) })
          .where(and(eq(pendingEvents.id, id), eq(pendingEvents.attempts, run), ne(pendingEvents.nextAttemptAt, NEVER)))
          .returning({ id: pendingEvents.id })
          .all().length > 0,
      /**
       * The run never got as far as the handler (the database couldn't be locked for it): it doesn't count as one of
       * the tip's runs, and the tip may be started again after `retryInMs`.
       */
      unstart: (id: string, run: number, retryInMs: number) =>
        void db
          .update(pendingEvents)
          .set({ attempts: run - 1, nextAttemptAt: clock.now() + retryInMs })
          .where(and(eq(pendingEvents.id, id), eq(pendingEvents.attempts, run), ne(pendingEvents.nextAttemptAt, NEVER)))
          .run(),
      /** Looked at and left for later (an event this bot has no handler for): no run is counted. */
      postpone: (id: string, note: string, retryInMs: number) =>
        void db
          .update(pendingEvents)
          .set({ nextAttemptAt: clock.now() + retryInMs, lastError: note.slice(0, 300) })
          .where(and(eq(pendingEvents.id, id), ne(pendingEvents.nextAttemptAt, NEVER)))
          .run(),
      /**
       * Given up on: kept for whoever runs the bot to look at, never run again. Only while run `run` still holds the
       * tip; with `nextAttemptAt`, only if the row is also exactly as the caller read it (so a run that has just
       * renewed its hold isn't given up on under it). False if nothing changed: somebody else already settled it.
       */
      abandon: (id: string, run: number, o: { error?: string; nextAttemptAt?: number } = {}): boolean =>
        db
          .update(pendingEvents)
          .set({ nextAttemptAt: NEVER, ...(o.error === undefined ? {} : { lastError: o.error.slice(0, 300) }) })
          .where(and(eq(pendingEvents.id, id), eq(pendingEvents.attempts, run), o.nextAttemptAt === undefined ? ne(pendingEvents.nextAttemptAt, NEVER) : eq(pendingEvents.nextAttemptAt, o.nextAttemptAt)))
          .returning({ id: pendingEvents.id })
          .all().length > 0,
      /** Rows nobody holds right now and whose wait is over, longest-waiting first. */
      due: (limit = 50) => db.select().from(pendingEvents).where(lte(pendingEvents.nextAttemptAt, clock.now())).orderBy(asc(pendingEvents.nextAttemptAt)).limit(limit).all(),
      /** Everything still stored, including what was given up on. */
      all: () => db.select().from(pendingEvents).orderBy(asc(pendingEvents.receivedAt)).all(),
      /** A channel the bot was removed from: its unhandled events go with it. Returns how many. */
      removeChannel: (channelId: string): number => db.delete(pendingEvents).where(eq(pendingEvents.channelId, channelId)).returning({ id: pendingEvents.id }).all().length,
      /**
       * Deletes rows that arrived more than `olderThanMs` ago and will never be handled: given up on, or of a kind
       * this bot has had no handler for all that time (they name a viewer). Returns how many.
       */
      prune: (olderThanMs: number, unhandledNote: string): number =>
        db
          .delete(pendingEvents)
          .where(and(lt(pendingEvents.receivedAt, clock.now() - olderThanMs), or(eq(pendingEvents.nextAttemptAt, NEVER), eq(pendingEvents.lastError, unhandledNote))))
          .returning({ id: pendingEvents.id })
          .all().length,
    },

    /**
     * Outgoing chat that is waiting to be sent, kept so a restart doesn't lose it. Written when a message is queued
     * (inside the caller's transaction, if there is one), deleted when it is sent or dropped.
     */
    outgoing: {
      /** Records a queued message. Returns its row id. */
      add(channelId: string, msg: { kind: string; text: string; to?: string; important?: boolean }, at: number): number {
        return db
          .insert(outgoingMessages)
          .values({ channelId, kind: msg.kind, recipient: msg.to ?? null, text: msg.text, important: !!msg.important, at })
          .returning({ id: outgoingMessages.id })
          .get().id;
      },
      /**
       * Takes a message to send it (or to drop it): deletes its row. True for exactly one caller; false if the row is
       * gone (sent or dropped elsewhere, its channel was removed, or the transaction that wrote it was rolled back),
       * and then it must not be sent. The row must still hold that very message: ids come round again after a
       * rollback, and another message may have the id by now.
       */
      take: (id: number, channelId: string, msg: { kind: string; text: string; to?: string; important?: boolean }, at: number): boolean =>
        db
          .delete(outgoingMessages)
          .where(
            and(
              eq(outgoingMessages.id, id),
              eq(outgoingMessages.channelId, channelId),
              eq(outgoingMessages.at, at),
              eq(outgoingMessages.text, msg.text),
              // Who it is for and how it is sent are part of what the message is: the same words may have been
              // meant as a whisper to someone else, or for the whole chat.
              eq(outgoingMessages.kind, msg.kind),
              msg.to ? eq(outgoingMessages.recipient, msg.to) : or(isNull(outgoingMessages.recipient), eq(outgoingMessages.recipient, "")),
              eq(outgoingMessages.important, !!msg.important),
            ),
          )
          .returning({ id: outgoingMessages.id })
          .all().length > 0,
      /** What is waiting for a channel, oldest first. */
      forChannel: (channelId: string) => db.select().from(outgoingMessages).where(eq(outgoingMessages.channelId, channelId)).orderBy(asc(outgoingMessages.id)).all(),
      /** A channel the bot was removed from: what was waiting for it goes too. Returns how many. */
      removeChannel: (channelId: string): number => db.delete(outgoingMessages).where(eq(outgoingMessages.channelId, channelId)).returning({ id: outgoingMessages.id }).all().length,
      /** Deletes what was queued more than `olderThanMs` ago: too stale to say. Returns how many. */
      prune: (olderThanMs: number): number => db.delete(outgoingMessages).where(lt(outgoingMessages.at, Date.now() - olderThanMs)).returning({ id: outgoingMessages.id }).all().length,
      count: (): number => db.select({ n: sql<number>`count(*)` }).from(outgoingMessages).get()!.n,
    },

    /** Deletes event ids older than a week (also run hourly by the bot, so a quiet bot forgets them too). */
    pruneSeen() {
      lastPrune = clock.now();
      db.delete(seenEvents).where(lt(seenEvents.at, clock.now() - o.seenKeepMs)).run();
    },

    channels: {
      /** The channel's settings row if it has one. Never creates one: use this for reads. */
      find: (channelId: string): ChannelRow | undefined =>
        db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get(),
      /** The channel's settings row, created (with a fresh control secret) on first use. */
      get(channelId: string): ChannelRow {
        const row = db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
        if (row) return row;
        return db
          .insert(channelSettings)
          .values({ channelId, controlSecret: newSecret(), updatedAt: clock.now() })
          .onConflictDoNothing()
          .returning()
          .get() ?? db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get()!;
      },
      /** Records the channel owner's username when it changes (cached, so chat doesn't write on every message). */
      noteStreamer(channelId: string, name: string) {
        if (streamerSeen.get(channelId) === name) return;
        if (store.channels.find(channelId)?.streamerName !== name) {
          store.channels.get(channelId);
          db.update(channelSettings).set({ streamerName: name }).where(eq(channelSettings.channelId, channelId)).run();
        }
        streamerSeen.set(channelId, name);
      },
      bySecret: (secret: string) =>
        db.select().from(channelSettings).where(eq(channelSettings.controlSecret, secret)).get(),
      setPaused: (channelId: string, paused: boolean) =>
        store.channels.get(channelId) &&
        db.update(channelSettings).set({ paused, updatedAt: clock.now() }).where(eq(channelSettings.channelId, channelId)).run(),
      setScope: (channelId: string, scope: string | null) => {
        store.channels.get(channelId);
        db.update(channelSettings).set({ scope, updatedAt: clock.now() }).where(eq(channelSettings.channelId, channelId)).run();
      },
      setValues: (channelId: string, values: Record<string, unknown>) =>
        store.channels.get(channelId) &&
        db.update(channelSettings).set({ values, updatedAt: clock.now() }).where(eq(channelSettings.channelId, channelId)).run(),
      resetSecret(channelId: string): string {
        const secret = newSecret();
        db.update(channelSettings)
          .set({ controlSecret: secret, updatedAt: clock.now() })
          .where(eq(channelSettings.channelId, channelId))
          .run();
        return secret;
      },
      all: () => db.select().from(channelSettings).where(isNotNull(channelSettings.channelId)).all(),
    },

    /** Who is in each channel's stream (see `viewerPresence`). `staleMs`: a last sign older than this no longer counts. */
    presence: {
      /** Someone arrived: present from now, or from when they arrived before if their presence hadn't gone stale. Returns since when. */
      enter(channelId: string, username: string, at: number, staleMs: number): number {
        const key = username.trim().toLowerCase();
        const row = db.select().from(viewerPresence).where(and(eq(viewerPresence.channelId, channelId), eq(viewerPresence.userKey, key))).get();
        const since = row && row.lastSeenAt > at - staleMs ? row.since : at;
        db.insert(viewerPresence)
          .values({ channelId, userKey: key, username, since, lastSeenAt: at })
          .onConflictDoUpdate({ target: [viewerPresence.channelId, viewerPresence.userKey], set: { username, since, lastSeenAt: at } })
          .run();
        return since;
      },
      /** Someone left: their presence ends. Returns since when they were here (null if they weren't, or it had gone stale). */
      leave(channelId: string, username: string, at: number, staleMs: number): number | null {
        const key = username.trim().toLowerCase();
        const row = db.delete(viewerPresence).where(and(eq(viewerPresence.channelId, channelId), eq(viewerPresence.userKey, key))).returning().get();
        return row && row.lastSeenAt > at - staleMs ? row.since : null;
      },
      /** A sign they're still here (they chatted or tipped): renews their presence, if they're here. */
      seen(channelId: string, username: string, at: number, staleMs: number) {
        db.update(viewerPresence)
          .set({ lastSeenAt: at })
          .where(and(eq(viewerPresence.channelId, channelId), eq(viewerPresence.userKey, username.trim().toLowerCase()), gt(viewerPresence.lastSeenAt, at - staleMs)))
          .run();
      },
      /** Everyone present in the channel (not gone stale), earliest arrival first. */
      here: (channelId: string, at: number, staleMs: number) =>
        db
          .select({ username: viewerPresence.username, since: viewerPresence.since, lastSeenAt: viewerPresence.lastSeenAt })
          .from(viewerPresence)
          .where(and(eq(viewerPresence.channelId, channelId), gt(viewerPresence.lastSeenAt, at - staleMs)))
          .orderBy(asc(viewerPresence.since))
          .all(),
      of: (channelId: string, username: string, at: number, staleMs: number) =>
        db
          .select({ username: viewerPresence.username, since: viewerPresence.since, lastSeenAt: viewerPresence.lastSeenAt })
          .from(viewerPresence)
          .where(and(eq(viewerPresence.channelId, channelId), eq(viewerPresence.userKey, username.trim().toLowerCase()), gt(viewerPresence.lastSeenAt, at - staleMs)))
          .get() ?? null,
      /** The channel's presence goes with it (the bot was removed). */
      removeChannel: (channelId: string) => db.delete(viewerPresence).where(eq(viewerPresence.channelId, channelId)).run(),
      /** Clears presence gone stale (kept no longer than it can count). Returns how many. */
      prune: (at: number, staleMs: number): number => db.delete(viewerPresence).where(lte(viewerPresence.lastSeenAt, at - staleMs)).returning({ k: viewerPresence.userKey }).all().length,
    },

    /** The SDK's own facts that outlive a run, by key. */
    meta: {
      get: (key: string): number | undefined => db.select({ v: sdkMeta.value }).from(sdkMeta).where(eq(sdkMeta.key, key)).get()?.v,
      set: (key: string, value: number) => db.insert(sdkMeta).values({ key, value }).onConflictDoUpdate({ target: sdkMeta.key, set: { value } }).run(),
    },

    streams: {
      /** The channel's latest stream (open or ended), or undefined before its first. */
      latest: (channelId: string) =>
        db.select().from(streamSessions).where(eq(streamSessions.channelId, channelId)).orderBy(desc(streamSessions.number)).limit(1).get(),
      /** Opens the channel's stream `number` again (it ended moments ago, and the stream came back). */
      reopen: (channelId: string, number: number) =>
        db
          .update(streamSessions)
          .set({ endedAt: null })
          .where(and(eq(streamSessions.channelId, channelId), eq(streamSessions.number, number)))
          .returning()
          .get(),
      /** Opens the channel's next stream at `at`. */
      open: (channelId: string, at: number) =>
        db
          .insert(streamSessions)
          .values({
            channelId,
            number: sql`coalesce((select max(${streamSessions.number}) from ${streamSessions} where ${streamSessions.channelId} = ${channelId}), 0) + 1`,
            startedAt: at,
          })
          .returning()
          .get(),
      /** Ends the channel's open stream at `at`; undefined if none was open. */
      close: (channelId: string, at: number) =>
        db
          .update(streamSessions)
          .set({ endedAt: at })
          .where(and(eq(streamSessions.channelId, channelId), isNull(streamSessions.endedAt)))
          .returning()
          .get(),
    },

    blocks: {
      list: (channelId: string) =>
        db
          .select({ username: blockedUsers.username, blockedAt: blockedUsers.blockedAt })
          .from(blockedUsers)
          .where(eq(blockedUsers.channelId, channelId))
          .orderBy(blockedUsers.username)
          .all(),
      has: (channelId: string, username: string) =>
        !!db
          .select({ k: blockedUsers.userKey })
          .from(blockedUsers)
          .where(and(eq(blockedUsers.channelId, channelId), eq(blockedUsers.userKey, userKey(username))))
          .get(),
      add: (channelId: string, username: string) =>
        db
          .insert(blockedUsers)
          .values({ channelId, userKey: userKey(username), username: username.trim(), blockedAt: clock.now() })
          .onConflictDoNothing()
          .run(),
      remove: (channelId: string, username: string) =>
        db
          .delete(blockedUsers)
          .where(and(eq(blockedUsers.channelId, channelId), eq(blockedUsers.userKey, userKey(username))))
          .run(),
    },
  };
  return store;
}

export type Store = ReturnType<typeof createStore>;
