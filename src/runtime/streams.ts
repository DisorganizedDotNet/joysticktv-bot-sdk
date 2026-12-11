// Stream sessions: each channel's streams, numbered from 1 and kept in the database, opened and closed by Joystick's
// start and end events and, for ones the bot didn't hear (it was restarting, or the event was lost), by Joystick's
// stream status. A bot uses them for anything "per stream": limits, recaps, "this stream" counts.
import type { Store } from "../storage/store";
import type { Tuning } from "./tuning";

/** One stream. `endedAt` is null while it's on. */
export type StreamSession = { number: number; startedAt: number; endedAt: number | null };


type Change = { started?: StreamSession; ended?: StreamSession };

/**
 * `sameStreamMs`: a second start within this long of the first is the same stream (Joystick can send more than one
 * start-like event). `statusLagMs`: for this long after an end event, Joystick's status saying "live" is taken as lag,
 * not a new stream (a start event always counts). `streamGraceMs`: a start this soon after the end resumes the stream
 * that ended (a dropped connection, OBS restarted): same number, no longer ended.
 */
export function createStreams(store: Store, now: () => number, t: Pick<Tuning, "sameStreamMs" | "statusLagMs" | "streamGraceMs">) {
  const shape = (r: { number: number; startedAt: number; endedAt: number | null }): StreamSession => ({
    number: r.number,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
  });

  function start(channelId: string, from: "event" | "status"): Change {
    const at = now();
    const latest = store.streams.latest(channelId);
    if (latest && latest.endedAt === null) {
      // Already on. A start event long after this one opened means its end was missed: that stream is over.
      if (from === "status" || at - latest.startedAt < t.sameStreamMs) return {};
      const ended = store.streams.close(channelId, at);
      return { ended: ended && shape(ended), started: shape(store.streams.open(channelId, at)) };
    }
    if (from === "status" && latest?.endedAt != null && at - latest.endedAt < t.statusLagMs) return {};
    if (latest?.endedAt != null && at - latest.endedAt <= t.streamGraceMs) {
      const resumed = store.streams.reopen(channelId, latest.number);
      if (resumed) return { started: shape(resumed) };
    }
    return { started: shape(store.streams.open(channelId, at)) };
  }

  function end(channelId: string): Change {
    const ended = store.streams.close(channelId, now());
    return ended ? { ended: shape(ended) } : {};
  }

  return {
    start,
    end,
    /** The channel's current stream, or the last one if none is on; null before its first. */
    current(channelId: string): StreamSession | null {
      const r = store.streams.latest(channelId);
      return r ? shape(r) : null;
    },
    /** The stream on, or the last one if it ended within `streamGraceMs`; null otherwise. */
    forActivity(channelId: string): StreamSession | null {
      const r = store.streams.latest(channelId);
      if (!r) return null;
      return r.endedAt === null || now() - r.endedAt <= t.streamGraceMs ? shape(r) : null;
    },
  };
}

export type Streams = ReturnType<typeof createStreams>;
