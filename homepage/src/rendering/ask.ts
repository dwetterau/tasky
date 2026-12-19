// "Ask Claude" dialog. This script is fetched only after the first click on the
// Ask button, so it adds nothing to page loads. It carries its own styles for
// the same reason. It contains no user-specific data.
export const ASK_LIMITS = {
  question: 2000,
  contextLabel: 120,
  contextText: 6000,
  body: 16_384,
} as const;

export const askScript = `(() => {
  const storageKey = "tasky-ask-recent";
  const el = (tag, props, children) => {
    const node = Object.assign(document.createElement(tag), props || {});
    for (const child of children || []) node.append(child);
    return node;
  };
  const recent = () => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || "[]");
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  };
  const sessionLink = (url, text) =>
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
  document.head.append(
    el("style", {
      textContent:
        ".ask-dialog{width:min(520px,calc(100vw - 32px));border:1px solid var(--ink);padding:20px;background:var(--paper);color:var(--ink);font:14px/1.45 system-ui,sans-serif}" +
        ".ask-dialog::backdrop{background:rgba(36,40,32,.35)}" +
        ".ask-dialog a{color:var(--accent);text-decoration:underline}" +
        ".ask-dialog h2{margin:0 0 12px;font:600 20px Georgia,serif}" +
        ".ask-dialog select,.ask-dialog textarea{width:100%;margin:4px 0 12px;padding:8px;border:1px solid var(--rule);background:#fff;color:inherit;font:inherit}" +
        ".ask-dialog blockquote{margin:0 0 12px;padding:6px 10px;border-left:2px solid var(--accent);color:var(--muted);max-height:96px;overflow:auto;white-space:pre-wrap}" +
        ".ask-actions{display:flex;gap:16px;align-items:center}" +
        ".ask-actions button{padding:7px 14px;border:1px solid var(--ink)}" +
        ".ask-actions button[disabled]{opacity:.5;cursor:default}" +
        ".ask-status{flex:1;color:var(--muted)}" +
        ".ask-recent{margin:16px 0 0;padding:12px 0 0;border-top:1px solid var(--rule);list-style:none;color:var(--muted)}" +
        ".ask-recent li{display:flex;gap:10px;justify-content:space-between;margin:4px 0}" +
        ".ask-recent span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    }),
  );
  let dialog;
  window.taskyAsk = (context, button) => {
    dialog?.remove();
    let key = newKey();
    const modules = Array.from(
      document.querySelectorAll(".module[aria-label]"),
    );
    const about = el("select", { name: "about" }, [
      el("option", { value: "", textContent: "The whole page" }),
      ...modules.map((module, index) =>
        el("option", {
          value: String(index),
          textContent: module.getAttribute("aria-label"),
          selected: module.getAttribute("aria-label") === context.label,
        }),
      ),
    ]);
    const question = el("textarea", {
      name: "question",
      rows: 4,
      required: true,
      maxLength: ${ASK_LIMITS.question},
      placeholder: "What do you want to know?",
    });
    const status = el("span", { className: "ask-status" });
    status.setAttribute("role", "status");
    const submit = el("button", { type: "submit", textContent: "Ask" });
    const history = el("ul", { className: "ask-recent" });
    const showRecent = () => {
      const items = recent();
      history.hidden = items.length === 0;
      history.replaceChildren(
        ...items.map((item) =>
          el("li", null, [
            el("span", { textContent: String(item.q) }),
            sessionLink(String(item.url), "Open"),
          ]),
        ),
      );
    };
    const form = el("form", { method: "dialog" }, [
      el("h2", { textContent: "Ask Claude" }),
      el("label", null, ["About", about]),
      ...(context.text
        ? [el("blockquote", { textContent: context.text })]
        : []),
      el("label", null, ["Question", question]),
      el("div", { className: "ask-actions" }, [
        submit,
        status,
        el("button", {
          type: "button",
          textContent: "Close",
          onclick: () => dialog.close(),
        }),
      ]),
      history,
    ]);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const module = about.value === "" ? null : modules[Number(about.value)];
      const label = module ? module.getAttribute("aria-label") : "";
      // Without a selection, send what the chosen widget currently shows.
      const text =
        context.text && label === context.label
          ? context.text
          : module
            ? module.innerText
            : context.text;
      submit.disabled = true;
      status.textContent = "Starting a Claude session…";
      let result = null;
      try {
        const response = await fetch("/api/ask", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            question: question.value,
            contextLabel: label || "",
            contextText: (text || "").slice(0, ${ASK_LIMITS.contextText}),
            clientKey: key,
          }),
        });
        if (response.status === 401) {
          location.assign("/auth/renew");
          return;
        }
        result = await response.json();
      } catch {}
      submit.disabled = false;
      const state = result && result.status;
      // Keep the retry key only while the first attempt may still be running.
      if (state && state !== "pending") key = newKey();
      if (state === "started" && /^https:\\/\\/claude\\.ai\\//.test(result.sessionUrl)) {
        try {
          localStorage.setItem(
            storageKey,
            JSON.stringify(
              [
                { q: question.value.slice(0, 120), url: result.sessionUrl },
                ...recent(),
              ].slice(0, 8),
            ),
          );
        } catch {}
        status.replaceChildren(
          "Session started. ",
          sessionLink(result.sessionUrl, "Open it in Claude"),
        );
        question.value = "";
        showRecent();
      } else if (state === "not_configured") {
        status.replaceChildren(
          "Ask Claude is not set up yet. ",
          el("a", {
            href: button.dataset.askSetup,
            textContent: "Set it up in Tasky",
          }),
        );
      } else {
        status.textContent =
          state === "rate_limited"
            ? "Hourly limit reached. Try again later."
            : state === "pending"
              ? "Still starting. Try again in a moment."
              : "Claude could not be reached. Try again.";
      }
    });
    dialog = el("dialog", { className: "ask-dialog" }, [form]);
    document.body.append(dialog);
    showRecent();
    dialog.showModal();
    question.focus();
  };
  if (window.taskyAskPending) {
    const [context, button] = window.taskyAskPending;
    window.taskyAskPending = null;
    window.taskyAsk(context, button);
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
