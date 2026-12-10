import type { ControlResult, ControlView, SettingField } from "../types";
import { controlClient, isDeadLink, openControl } from "./theme";

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string; dataset?: Record<string, string> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { class: cls, dataset, ...rest } = props;
  if (cls) el.className = cls;
  if (dataset) Object.assign(el.dataset, dataset);
  Object.assign(el, rest);
  for (const c of children) if (c) el.append(c);
  return el;
}

export function mountControl(root: HTMLElement) {
  const controlCommand = root.dataset.controlCommand ?? "the bot's control command";
  // The SDK's client: the secret goes in a header, never in the request URL.
  const control = controlClient();

  let view: ControlView | null = null;
  let resetArmed = false;
  const status = h("p", { class: "status" });

  const say = (text: string, error = false) => {
    status.textContent = text;
    status.className = error ? "status error" : "status";
    if (!error && text) setTimeout(() => status.textContent === text && (status.textContent = ""), 2500);
  };

  /** Runs an action; its answer's view (when it has one) redraws the page, and its message is shown. */
  async function act(p: Promise<ControlResult<unknown>>, ok: string) {
    const r = await p;
    if (!r.ok) return say(r.message, true);
    if (r.data && typeof r.data === "object" && "channelId" in r.data) view = r.data as ControlView;
    render();
    say(r.message ?? ok);
  }

  /** Options that each come with a preview page show as cards with it playing live in each, not as a dropdown. */
  type SelectField = Extract<SettingField, { type: "select" }>;
  const hasPreviews = (f: SettingField): boolean =>
    f.type === "select" && f.options.length > 0 && f.options.every((o) => typeof o.preview === "string" && o.preview.startsWith("/"));

  function previewCards(f: SelectField, value: string) {
    const { width, height } = f.previewSize ?? { width: 900, height: 260 };
    return h(
      "div",
      { class: "look-cards", role: "radiogroup", id: `f-${f.key}` },
      ...f.options.map((o) => {
        // The bot's own preview page, playing made-up sample data by itself (it fetches nothing). Not sandboxed: a
        // sandboxed frame has no origin, so the page's module script would be refused. Not clickable either, so a
        // click anywhere on the card picks it.
        const frame = h("iframe", { src: o.preview!, title: `${o.label} preview`, tabIndex: -1, loading: "lazy", width: String(width), height: String(height) });
        frame.setAttribute("aria-hidden", "true");
        const screen = h("div", { class: "look-screen" }, frame);
        screen.style.aspectRatio = `${width} / ${height}`;
        new ResizeObserver(() => (frame.style.transform = `scale(${screen.clientWidth / width})`)).observe(screen);
        return h(
          "label",
          { class: "look-card" },
          screen,
          h(
            "span",
            { class: "look-pick" },
            h("input", { type: "radio", name: f.key, value: o.value, checked: o.value === value }),
            h("span", { textContent: o.label }),
          ),
        );
      }),
    );
  }

  function fieldInput(f: SettingField, value: number | boolean | string) {
    const id = `f-${f.key}`;
    if (hasPreviews(f)) return previewCards(f as SelectField, String(value));
    if (f.type === "boolean") return h("input", { id, type: "checkbox", checked: Boolean(value), name: f.key });
    if (f.type === "select")
      return h(
        "select",
        { id, name: f.key },
        ...f.options.map((o) => h("option", { value: o.value, selected: o.value === value, textContent: o.label })),
      );
    if (f.type === "color") return h("input", { id, type: "color", name: f.key, value: String(value) });
    if (f.type === "text") return h("input", { id, type: "text", name: f.key, value: String(value), maxLength: f.maxLength, autocomplete: "off" });
    return h("input", {
      id,
      type: "number",
      name: f.key,
      value: String(value),
      min: String(f.min),
      max: String(f.max),
      step: String(f.step ?? 1),
    });
  }

  /** The bot's icon tile, from the <template id="bot-icon"> the control page renders. */
  const icon = () => {
    const t = document.getElementById("bot-icon") as HTMLTemplateElement | null;
    return t ? t.content.cloneNode(true) : null;
  };

  function render() {
    if (!view) return;
    const v = view;
    root.replaceChildren();

    root.append(
      h(
        "header",
        {},
        icon(),
        h("h1", { textContent: v.bot.name }),
        h("span", { class: `badge ${v.paused ? "paused" : "live"}` }, h("span", { class: "dot" }), v.paused ? "Paused" : "Live"),
      ),
      status,
    );

    // Pause
    const pauseBtn = h("button", {
      type: "button",
      className: v.paused ? "" : "ghost",
      textContent: v.paused ? "Resume bot" : "Pause bot",
      onclick: () => act(control.run(v.paused ? "resume" : "pause"), v.paused ? "Resumed." : "Paused."),
    });
    root.append(
      h(
        "section",
        { class: "panel" },
        h("h3", { textContent: "On / off" }),
        h("p", {
          class: "muted",
          textContent: v.paused
            ? "Paused: the bot posts nothing in chat and ignores commands. Tips still count."
            : "The bot is live in your chat. Pausing stops all its chat messages; tips still count.",
        }),
        pauseBtn,
      ),
    );

    // Links (overlay etc.)
    if (v.links.length)
      root.append(
        h(
          "section",
          { class: "panel" },
          h("h3", { textContent: "Links" }),
          ...v.links.map((l) =>
            h(
              "div",
              {},
              h("strong", { textContent: l.label }),
              l.help ? h("p", { class: "muted", textContent: l.help }) : null,
              h(
                "div",
                { class: "linkbox" },
                h("code", { textContent: l.url }),
                h("button", {
                  type: "button",
                  className: "ghost",
                  textContent: "Copy",
                  onclick: async (e: MouseEvent) => {
                    await navigator.clipboard.writeText(l.url);
                    (e.target as HTMLButtonElement).textContent = "Copied!";
                  },
                }),
              ),
            ),
          ),
        ),
      );

    // Settings, grouped
    const groups = new Map<string, SettingField[]>();
    for (const f of v.fields) groups.set(f.group, [...(groups.get(f.group) ?? []), f]);
    const form = h("form", { class: "panel" }, h("h3", { textContent: "Settings" }));
    for (const [group, fields] of groups) {
      form.append(h("h4", { textContent: group }));
      for (const f of fields) {
        const input = fieldInput(f, v.values[f.key]!);
        // A card group is named by its title (a <label> can't point at a group of radios).
        const title = hasPreviews(f)
          ? h("span", { class: "label", id: `f-${f.key}-label`, textContent: f.label })
          : h("label", { htmlFor: `f-${f.key}`, textContent: f.label });
        if (hasPreviews(f)) input.setAttribute("aria-labelledby", `f-${f.key}-label`);
        form.append(
          h(
            "div",
            { class: hasPreviews(f) ? "field wide" : f.type === "text" ? "field text" : "field" },
            title,
            input,
            f.help ? h("div", { class: "help", textContent: f.help }) : null,
          ),
        );
      }
    }
    form.append(h("button", { type: "submit", textContent: "Save settings" }));
    form.onsubmit = (e) => {
      e.preventDefault();
      const values: Record<string, string | number | boolean> = {};
      for (const f of v.fields) {
        const el = form.elements.namedItem(f.key) as HTMLInputElement | HTMLSelectElement | null;
        if (!el) continue;
        // An emptied number field is sent as it is (the bot answers "enter a number"), not as 0.
        values[f.key] = f.type === "boolean" ? (el as HTMLInputElement).checked : f.type === "number" && el.value.trim() !== "" ? Number(el.value) : el.value;
      }
      act(control.run("settings.set", { values }), "Settings saved.");
    };
    root.append(form);

    // Blocked viewers
    const nameInput = h("input", { type: "text", placeholder: "username", maxLength: 40, autocomplete: "off" });
    const blockForm = h(
      "form",
      { class: "row" },
      nameInput,
      h("button", { type: "submit", className: "secondary", textContent: "Block" }),
    );
    blockForm.onsubmit = (e) => {
      e.preventDefault();
      if (nameInput.value.trim()) act(control.run("block", { username: nameInput.value }), "Blocked.");
    };
    root.append(
      h(
        "section",
        { class: "panel" },
        h("h3", { textContent: "Blocked viewers" }),
        h("p", { class: "muted", textContent: "Blocked viewers can't use any of this bot's commands in your channel." }),
        blockForm,
        v.blocked.length
          ? h(
              "ul",
              { class: "blocked" },
              ...v.blocked.map((b) =>
                h(
                  "li",
                  {},
                  h("span", { textContent: b.username }),
                  h("button", {
                    type: "button",
                    className: "ghost",
                    textContent: "Unblock",
                    onclick: () => act(control.run("unblock", { username: b.username }), "Unblocked."),
                  }),
                ),
              ),
            )
          : h("p", { class: "muted", textContent: "Nobody is blocked." }),
      ),
    );

    // Support code
    root.append(
      h(
        "section",
        { class: "panel" },
        h("h3", { textContent: "Support code" }),
        h("p", { class: "muted", textContent: "If something goes wrong, include this code when you report it, so the problem can be traced to your channel." }),
        h(
          "div",
          { class: "linkbox" },
          h("code", { textContent: v.supportCode }),
          h("button", {
            type: "button",
            className: "ghost",
            textContent: "Copy",
            onclick: async (e: MouseEvent) => {
              await navigator.clipboard.writeText(v.supportCode);
              (e.target as HTMLButtonElement).textContent = "Copied!";
            },
          }),
        ),
      ),
    );

    // Reset link
    const resetBtn = h("button", {
      type: "button",
      className: "danger",
      textContent: resetArmed ? "Click again to reset" : "Reset control link",
      onclick: async () => {
        if (!resetArmed) {
          resetArmed = true;
          render();
          setTimeout(() => ((resetArmed = false), render()), 4000);
          return;
        }
        const r = await control.run("access.replace");
        if (r.ok) openControl((r.data as { secret: string }).secret);
        else say(r.message, true);
      },
    });
    root.append(
      h(
        "section",
        { class: "panel danger-zone" },
        h("h3", { textContent: "Control link" }),
        h("p", {
          class: "muted",
          textContent: `If this link was ever shown on stream or shared with someone who shouldn't have it, reset it. The old link stops working, and ${controlCommand} gives you the new one.`,
        }),
        !v.canWhisper
          ? h("p", {
              class: "muted",
              textContent: `Note: ${controlCommand} can't whisper you the link until you approve the "Send whispers" permission (Joystick emails you about it, or reinstall from this bot's site).`,
            })
          : null,
        resetBtn,
      ),
    );
  }

  const load = async (): Promise<void> => {
    const r = await control.view();
    // Only the bot's own answer means the link is dead; a proxy's 404 while the bot restarts is just a retry.
    if (isDeadLink(r)) {
      root.replaceChildren(
        h("h1", { textContent: "Link not found" }),
        h("p", { textContent: `This control link doesn't work anymore. Type ${controlCommand} in your chat to get the current one.` }),
      );
      return;
    }
    if (!r.ok || !r.data) {
      root.replaceChildren(h("p", { class: "status error", textContent: "Couldn't load the control page. Trying again…" }));
      setTimeout(load, 5000);
      return;
    }
    view = r.data;
    render();
  };
  void load();
}
