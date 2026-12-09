// Joystick's REST API, one method per documented endpoint (https://support.joystick.tv/developer_support/), for one
// channel. Every call uses that channel's install token and needs the scope its section names; without it Joystick
// answers 403 and the call rejects with a JoystickApiError.
//
// Request bodies are typed from Joystick's docs. Joystick documents few response shapes, so responses are typed only
// where it does; the rest are `unknown` for the caller to check.
import type { JoystickApi } from "./http";

export type Page = { page?: number; perPage?: number };
export type Paginated<T> = {
  items: T[];
  pagination: { next_page: string | null; previous_page: string | null; total_items: number; total_pages: number };
};

/** `GET /me`: what this install is and which scopes the streamer granted. */
export type Installation = { channel: unknown; bot: unknown; permissions: string[] };
export type Identity = { channel_id: string; username: string; nickname: string | null; photo_url: string | null; live: boolean };
export type Stream = {
  channel_id: string;
  live: boolean;
  live_at: string | null;
  stream_title: string | null;
  view_count: number;
  tags: string[];
  online_photo_url: string | null;
  offline_photo_url: string | null;
};
export type StreamUpdate = { stream_title?: string; chat_welcome_message?: string; tags?: string[] };

export type TipMenuItemInput = { title: string; amount?: number; cooldown?: number; single_use?: boolean; active?: boolean; position?: number };
export type TipMenuInput = { title: string; active?: boolean; subscriber_only?: boolean; position?: number; items?: TipMenuItemInput[] };
export type MilestoneInput = { title: string; amount?: number; active?: boolean };
export type TipGoalInput = { title: string; active?: boolean; amount?: number; milestones?: MilestoneInput[] };

/** A socket action for the channel (`unmute_user` has no REST endpoint). Returns false when the gateway isn't connected. */
export type SendAction = (data: Record<string, unknown>) => boolean;

const seg = (v: string | number) => encodeURIComponent(String(v));
const paged = (path: string, p: Page = {}) => {
  const q = new URLSearchParams();
  if (p.page !== undefined) q.set("page", String(p.page));
  if (p.perPage !== undefined) q.set("per_page", String(p.perPage));
  const s = q.toString();
  return s ? `${path}?${s}` : path;
};

export function joystickClient(api: JoystickApi, channelId: string, sendAction?: SendAction) {
  const get = <T>(path: string) => api<T>(channelId, "GET", path);
  const post = <T>(path: string, body?: unknown) => api<T>(channelId, "POST", path, body);
  const put = <T>(path: string, body?: unknown) => api<T>(channelId, "PUT", path, body);
  const del = <T>(path: string, body?: unknown) => api<T>(channelId, "DELETE", path, body);

  return {
    /** The install and its granted scopes. No scope needed. */
    me: () => get<Installation>("/me"),
    /** Scope `identity:read`. */
    identity: () => get<Identity>("/me/identity"),

    stream: {
      /** Scope `stream:read`. */
      get: () => get<Stream>("/me/stream"),
      /** Scope `stream:manage`. */
      update: (changes: StreamUpdate) => put<Stream>("/me/stream", changes),
    },

    chat: {
      /** Posts in chat and says whether Joystick accepted it. Scope `chat:write`. */
      send: (text: string) => post<{ sent: boolean; send_mode?: string; text?: string }>("/chat/messages", { text }),
      /** Scope `chat:whisper:write`. Joystick sends whispers as the streamer. */
      whisper: (username: string, text: string) => post<{ sent: boolean; username?: string }>("/chat/whispers", { username, text }),
      /** Removes a message (`chat.eventId`). Scope `chat:moderate`. */
      deleteMessage: (messageId: string) => del<unknown>(`/chat/messages/${seg(messageId)}`),
    },

    /** The streamer's emotes (the only ones a bot may use). Scope `chat:write`. */
    emotes: (page?: Page) => get<Paginated<unknown>>(paged("/emotes", page)),

    /** Scope `chat:moderate`, except the moderator list changes (`moderators:manage`). */
    moderation: {
      /** Bans whoever wrote the message (`chat.eventId`). Joystick alerts its staff on every ban. */
      ban: (messageId: string) => post<unknown>(`/chat/messages/${seg(messageId)}/ban`),
      unban: (username: string) => del<unknown>(`/chat/users/${seg(username)}/ban`),
      /** Times out whoever wrote the message (`chat.eventId`). */
      mute: (messageId: string) => post<unknown>(`/chat/messages/${seg(messageId)}/mute`),
      /**
       * Ends a time-out. Joystick offers this only as a gateway action, so it needs the live connection and gives no
       * answer: false means it couldn't be sent.
       */
      unmute: (username: string) => (sendAction ? sendAction({ action: "unmute_user", username, channel_id: channelId }) : false),
      addModerator: (username: string) => post<unknown>("/moderators", { username }),
      removeModerator: (username: string) => del<unknown>(`/moderators/${seg(username)}`),
    },

    /** Usernames only. Scope `followers:read`. */
    followers: (page?: Page) => get<Paginated<{ username: string }>>(paged("/followers", page)),
    /** Usernames only. Scope `moderators:read`. */
    moderators: (page?: Page) => get<Paginated<{ username: string }>>(paged("/moderators", page)),
    /** Usernames only. Scope `subscribers:read`. */
    subscribers: (page?: Page) => get<Paginated<{ username: string }>>(paged("/subscribers", page)),

    /** Scope `stream:manage`. */
    bannedWords: {
      list: () => get<{ banned_words: string[] }>("/banned-words"),
      add: (word: string) => post<unknown>("/banned-words", { word }),
      remove: (word: string) => del<unknown>("/banned-words", { word }),
    },

    /** Scope `tip_menus:manage`. */
    tipMenus: {
      list: (page?: Page) => get<Paginated<unknown>>(paged("/tip-menus", page)),
      get: (id: string | number) => get<unknown>(`/tip-menus/${seg(id)}`),
      create: (menu: TipMenuInput) => post<unknown>("/tip-menus", menu),
      update: (id: string | number, menu: Partial<TipMenuInput>) => put<unknown>(`/tip-menus/${seg(id)}`, menu),
      remove: (id: string | number) => del<unknown>(`/tip-menus/${seg(id)}`),
      addItem: (menuId: string | number, item: TipMenuItemInput) => post<unknown>(`/tip-menus/${seg(menuId)}/items`, item),
      updateItem: (menuId: string | number, itemId: string | number, item: Partial<TipMenuItemInput>) =>
        put<unknown>(`/tip-menus/${seg(menuId)}/items/${seg(itemId)}`, item),
      removeItem: (menuId: string | number, itemId: string | number) => del<unknown>(`/tip-menus/${seg(menuId)}/items/${seg(itemId)}`),
    },

    /** Scope `tip_goals:manage`. */
    tipGoals: {
      list: (page?: Page) => get<Paginated<unknown>>(paged("/tip-goals", page)),
      get: (id: string | number) => get<unknown>(`/tip-goals/${seg(id)}`),
      create: (goal: TipGoalInput) => post<unknown>("/tip-goals", goal),
      update: (id: string | number, goal: Partial<TipGoalInput>) => put<unknown>(`/tip-goals/${seg(id)}`, goal),
      remove: (id: string | number) => del<unknown>(`/tip-goals/${seg(id)}`),
      /** Sets the goal's amount back to zero and unlocks its milestones. */
      reset: (id: string | number) => post<unknown>(`/tip-goals/${seg(id)}/reset`),
      addMilestone: (goalId: string | number, milestone: MilestoneInput) => post<unknown>(`/tip-goals/${seg(goalId)}/milestones`, milestone),
      updateMilestone: (goalId: string | number, milestoneId: string | number, milestone: Partial<MilestoneInput>) =>
        put<unknown>(`/tip-goals/${seg(goalId)}/milestones/${seg(milestoneId)}`, milestone),
      removeMilestone: (goalId: string | number, milestoneId: string | number) =>
        del<unknown>(`/tip-goals/${seg(goalId)}/milestones/${seg(milestoneId)}`),
    },
  };
}

export type JoystickClient = ReturnType<typeof joystickClient>;
