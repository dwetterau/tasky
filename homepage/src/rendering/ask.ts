// "Ask Claude" chat. This script is fetched only after the first click on the
// Ask Claude tooltip, so it adds nothing to page loads. It carries its own
// styles for the same reason. It contains no user-specific data.
export const ASK_LIMITS = {
  question: 2000,
  contextLabel: 120,
  contextText: 6000,
  body: 16_384,
} as const;

export const askScript = `(() => {
  const storageKey = "tasky-ask-chat";
  const pollMs = 5000;
  const giveUpMs = 15 * 60000;
  const el = (tag, props, children) => {
    const node = Object.assign(document.createElement(tag), props || {});
    for (const child of children || []) node.append(child);
    return node;
  };
  const link = (url, text) =>
    el("a", {
      href: url,
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: text,
    });
  const newKey = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  const post = (path, body) =>
    fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  // A turn: { q, t, k (thread), id, url, a (answer), e (error), key }.
  let turns = [];
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || "[]");
    if (Array.isArray(stored)) turns = stored.filter((turn) => turn && turn.q);
    localStorage.removeItem("tasky-ask-recent");
  } catch {}
  const save = () => {
    turns = turns.slice(-12);
    try {
      localStorage.setItem(storageKey, JSON.stringify(turns));
    } catch {}
  };
  document.head.append(
    el("style", {
      textContent:
        ".ask-dialog{width:min(560px,calc(100vw - 24px));max-height:min(640px,calc(100vh - 24px));padding:0;border:1px solid var(--rule);border-radius:14px;background:var(--paper);color:var(--ink);font:14px/1.45 system-ui,sans-serif;box-shadow:0 12px 40px rgba(36,40,32,.25)}" +
        ".ask-dialog[open]{display:flex;flex-direction:column}" +
        ".ask-dialog::backdrop{background:rgba(36,40,32,.3)}" +
        ".ask-dialog a{color:var(--accent);text-decoration:underline}" +
        ".ask-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:12px 16px;border-bottom:1px solid var(--rule)}" +
        ".ask-head strong{font:600 17px Georgia,serif}" +
        ".ask-head span{flex:1;color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
        ".ask-head button{font-size:20px;line-height:1;color:var(--muted);padding:0 4px}" +
        ".ask-log{flex:1;min-height:140px;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:8px}" +
        ".ask-log p{margin:0;max-width:85%;padding:8px 12px;border-radius:14px;white-space:pre-wrap;overflow-wrap:anywhere}" +
        ".ask-log .ask-q{align-self:flex-end;background:var(--accent);color:#fff;border-bottom-right-radius:4px}" +
        ".ask-log .ask-a{align-self:flex-start;background:#fff;border:1px solid var(--rule);border-bottom-left-radius:4px}" +
        ".ask-log .ask-wait{color:var(--muted)}" +
        ".ask-log .ask-wait::before{content:'';display:inline-block;width:6px;height:6px;margin-right:8px;border-radius:50%;background:var(--accent);animation:ask-pulse 1.2s infinite}" +
        ".ask-log small{align-self:flex-start;margin:-4px 0 4px 6px;color:var(--muted);font-size:11px}" +
        ".ask-log .ask-empty{align-self:center;margin:auto;background:none;color:var(--muted);text-align:center}" +
        "@keyframes ask-pulse{50%{opacity:.25}}" +
        ".ask-form{display:flex;gap:8px;align-items:flex-end;padding:10px 12px;border-top:1px solid var(--rule)}" +
        ".ask-form textarea{flex:1;min-height:38px;max-height:120px;padding:8px 12px;border:1px solid var(--rule);border-radius:18px;background:#fff;color:inherit;font:inherit;resize:none}" +
        ".ask-form button{height:38px;padding:0 16px;border-radius:19px;background:var(--accent);color:#fff}" +
        ".ask-form button[disabled]{opacity:.5;cursor:default}",
    }),
  );
  let context = { text: "", label: "" };
  let setupUrl = "";
  let pollTimer = 0;
  const about = el("span");
  const log = el("div", { className: "ask-log" });
  log.setAttribute("aria-live", "polite");
  const question = el("textarea", {
    name: "question",
    rows: 1,
    required: true,
    maxLength: ${ASK_LIMITS.question},
    placeholder: "Ask about what you highlighted",
  });
  question.setAttribute("aria-label", "Question");
  const send = el("button", { type: "submit", textContent: "Send" });
  const form = el("form", { className: "ask-form" }, [question, send]);
  const dialog = el("dialog", { className: "ask-dialog" }, [
    el("div", { className: "ask-head" }, [
      el("strong", { textContent: "Ask Claude" }),
      about,
      el("button", {
        type: "button",
        textContent: "×",
        ariaLabel: "Close",
        onclick: () => dialog.close(),
      }),
    ]),
    log,
    form,
  ]);
  document.body.append(dialog);
  const waiting = (turn) =>
    Boolean(turn.id && !turn.a && Date.now() - turn.t < giveUpMs);
  const render = () => {
    const nodes = [];
    for (const turn of turns) {
      nodes.push(el("p", { className: "ask-q", textContent: turn.q }));
      if (turn.a) {
        nodes.push(el("p", { className: "ask-a", textContent: turn.a }));
      } else if (turn.e === "setup") {
        nodes.push(
          el("p", { className: "ask-a" }, [
            "Ask Claude is not set up yet. ",
            el("a", { href: setupUrl, textContent: "Set it up in Tasky" }),
          ]),
        );
      } else if (turn.e) {
        nodes.push(el("p", { className: "ask-a", textContent: turn.e }));
      } else {
        nodes.push(
          el("p", {
            className:
              "ask-a" + (!turn.id || waiting(turn) ? " ask-wait" : ""),
            textContent: !turn.id
              ? "Starting a session…"
              : waiting(turn)
                ? "Claude is working on it…"
                : "No answer was sent back.",
          }),
        );
      }
      if (turn.url)
        nodes.push(
          el("small", null, [link(turn.url, "Open the session to follow up")]),
        );
    }
    if (!nodes.length)
      nodes.push(
        el("p", {
          className: "ask-empty",
          textContent: "Answers appear here a minute or two after you ask.",
        }),
      );
    log.replaceChildren(...nodes);
    log.scrollTop = log.scrollHeight;
  };
  // Runs only while the chat is open and an answer is outstanding.
  const poll = async () => {
    clearTimeout(pollTimer);
    const ids = turns.filter(waiting).slice(-5).map((turn) => turn.id);
    if (!dialog.open || !ids.length) return;
    try {
      const response = await post("/api/ask/status", { ids });
      if (response.status === 401) {
        location.assign("/auth/renew");
        return;
      }
      const result = await response.json();
      let changed = false;
      for (const ask of result.asks || []) {
        const turn = turns.find((candidate) => candidate.id === ask.id);
        if (turn && typeof ask.answer === "string" && ask.answer) {
          turn.a = ask.answer;
          changed = true;
        }
      }
      if (changed) {
        save();
        render();
      }
    } catch {}
    pollTimer = setTimeout(poll, pollMs);
  };
  const ask = async (turn) => {
    // Earlier turns about the same highlight give a follow-up its context.
    const earlier = turns
      .filter((other) => other !== turn && other.k === turn.k && other.a)
      .slice(-3)
      .map((other) => "Q: " + other.q + "\\nA: " + other.a)
      .join("\\n\\n");
    const contextText = (
      context.text + (earlier ? "\\n\\nEarlier in this chat:\\n" + earlier : "")
    ).slice(0, ${ASK_LIMITS.contextText});
    let result = null;
    try {
      const response = await post("/api/ask", {
        question: turn.q,
        contextLabel: context.label,
        contextText,
        clientKey: turn.key,
      });
      if (response.status === 401) {
        location.assign("/auth/renew");
        return;
      }
      result = await response.json();
    } catch {}
    const state = result && result.status;
    if (state === "started" && /^https:\\/\\/claude\\.ai\\//.test(result.sessionUrl)) {
      turn.id = result.askId;
      turn.url = result.sessionUrl;
    } else {
      turn.e =
        state === "not_configured"
          ? "setup"
          : state === "rate_limited"
            ? "Hourly limit reached. Try again later."
            : "Claude could not be reached. Try again.";
    }
    delete turn.key;
    save();
    render();
    poll();
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const q = question.value.trim();
    if (!q) return;
    const turn = {
      q,
      t: Date.now(),
      k: (context.label + "|" + context.text).slice(0, 200),
      key: newKey(),
    };
    turns.push(turn);
    question.value = "";
    render();
    ask(turn);
  });
  question.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => clearTimeout(pollTimer));
  window.taskyAsk = (next, button) => {
    context = { text: next.text || "", label: next.label || "" };
    setupUrl = button.dataset.askSetup || "";
    about.textContent = context.label ? "about " + context.label : "";
    // A turn left mid-send by a reload never got a session.
    for (const turn of turns)
      if (!turn.id && !turn.e && !turn.key)
        turn.e = "Claude could not be reached. Try again.";
    render();
    if (!dialog.open) dialog.showModal();
    question.focus();
    poll();
  };
  if (window.taskyAskPending) {
    const [next, button] = window.taskyAskPending;
    window.taskyAskPending = null;
    window.taskyAsk(next, button);
  }
})();
`;

/** Content-derived cache key for a public script. */
export function scriptVersion(script: string) {
  return (
    Array.from(script).reduce(
      (hash, character) => Math.imul(hash ^ character.charCodeAt(0), 16777619),
      2166136261,
    ) >>> 0
  ).toString(16);
}
export const askScriptVersion = scriptVersion(askScript);
