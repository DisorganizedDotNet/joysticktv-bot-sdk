// Counts since the last heartbeat line: numbers only, never a name or text. Every part of the runtime adds to the same
// counts; the heartbeat takes them and starts again from zero.

const blank = () => ({
  gateway_errors: 0,
  tips: 0,
  tips_dup: 0,
  tips_test: 0,
  tips_unreadable: 0,
  tips_retried: 0,
  tips_abandoned: 0,
  chats: 0,
  chats_dup: 0,
  chats_not_public: 0,
  chat_edits: 0,
  commands: 0,
  presence: 0,
  stream_events: 0,
  unknown_events: 0,
  handler_errors: 0,
});

export type Counts = ReturnType<typeof blank>;

export type Stats = {
  /** Adds one to a count. */
  add(key: keyof Counts): void;
  /** The counts since the last call, then starts again from zero (for the heartbeat line). */
  take(): Counts;
};

export function createStats(): Stats {
  let counts = blank();
  return {
    add: (key) => void counts[key]++,
    take() {
      const out = counts;
      counts = blank();
      return out;
    },
  };
}
