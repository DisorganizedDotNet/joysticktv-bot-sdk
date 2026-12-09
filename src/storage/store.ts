import { and, asc, desc, eq, isNotNull, lt, lte, sql } from "drizzle-orm";
import type { SdkDb } from "./db";
import { blockedUsers, channelSettings, installs, pendingEvents, seenEvents } from "./schema";

export type Install = typeof installs.$inferSelect;
export type Tokens = Pick<Install, "accessToken" | "refreshToken" | "expiresAt">;
/** How time is read (tests pass a fake). */
export type Clock = { now(): number };
export type ChannelRow = typeof channelSettings.$inferSelect;

export const newSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const userKey = (u: string) => u.trim().toLowerCase();

const SEEN_KEEP_MS = 7 * 86_400_000;

/**
 * `channelOf` reads the channel an access token belongs to. The store doesn't know how tokens are made: whoever creates
 * it says.
 */
export function createStore(db: SdkDb, clock: Clock, channelOf: (accessToken: string) => string | null = () => null) {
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
      if (clock.now() - lastPrune > 3_600_000) store.pruneSeen();
      return inserted.length > 0;
    },

    /**
     * Events that must not be lost (tips): written before the handler runs, removed when it has finished.
     */
    pending: {
      /**
       * Takes an event in: records its id as seen and stores it as pending, together or not at all. False if the id
       * was seen before (nothing is stored). `leaseMs` is how long the first run has before a retry may pick it up.
       */
      accept(id: string, type: string, channelId: string, payload: Record<string, unknown>, leaseMs: number): boolean {
        const now = clock.now();
        return db.transaction((tx) => {
          const fresh = tx.insert(seenEvents).values({ id, at: now }).onConflictDoNothing().returning({ id: seenEvents.id }).all().length > 0;
          if (fresh) tx.insert(pendingEvents).values({ id, type, channelId, payload, receivedAt: now, nextAttemptAt: now + leaseMs }).run();
          return fresh;
        });
      },
      /** Handled: remove it. */
      done: (id: string) => void db.delete(pendingEvents).where(eq(pendingEvents.id, id)).run(),
      /** The handler failed: count it and say when to try again. Returns how many times it has failed now. */
      failed(id: string, error: string, retryInMs: number): number {
        const row = db
          .update(pendingEvents)
          .set({ attempts: sql`${pendingEvents.attempts} + 1`, nextAttemptAt: clock.now() + retryInMs, lastError: error.slice(0, 300) })
          .where(eq(pendingEvents.id, id))
          .returning({ attempts: pendingEvents.attempts })
          .get();
        return row?.attempts ?? 0;
      },
      /** Events whose next attempt is due and that haven't failed `maxAttempts` times, oldest first. */
      due: (maxAttempts: number, limit = 50) =>
        db
          .select()
          .from(pendingEvents)
          .where(and(lte(pendingEvents.nextAttemptAt, clock.now()), lt(pendingEvents.attempts, maxAttempts)))
          .orderBy(asc(pendingEvents.receivedAt))
          .limit(limit)
          .all(),
      /** Everything still waiting, including what was given up on (for an operator to look at). */
      all: () => db.select().from(pendingEvents).orderBy(asc(pendingEvents.receivedAt)).all(),
    },

    /** Deletes event ids older than a week (also run hourly by the bot, so a quiet bot forgets them too). */
    pruneSeen() {
      lastPrune = clock.now();
      db.delete(seenEvents).where(lt(seenEvents.at, clock.now() - SEEN_KEEP_MS)).run();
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
