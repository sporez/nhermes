// The sign-in session view shared by the Logins tab (model providers) and the MCP tab (OAuth servers): the link or
// code, instructions, the field for a pasted address, progress and the end. The session lives on the machine that
// will use the sign-in; this only shows it and sends answers. An open session is followed by polling about once a
// second until it ends or the page is left.
import { api, fill, h, run, selectable, copyText, toast } from "./core.js";

/**
 * Shows the session `id` under `path` (GET `${path}/${id}`, POST `.../answer`, DELETE) in `root`.
 * `o`: { path, id, name, mname, alive(), back(), backLabel }; `alive()` says whether the view is still the one shown.
 */
export function signInView(root, o) {
	const { path, id, name, mname, alive, back: leave, backLabel } = o;
	const body = h("div");
	let sig = "";
	let ticker = null;
	let expiresAt = 0;
	let pollTimer = null;
	let wrong = "";
	const left = h("span", { class: "mono" });
	const stop = () => { clearInterval(ticker); clearInterval(pollTimer); };
	const back = () => { stop(); leave(); };

	const cancel = () => run(async () => {
		await api("DELETE", `${path}/${encodeURIComponent(id)}`);
		poll();
	});
	const answer = (value) => run(async () => {
		try {
			wrong = "";
			draw(await api("POST", `${path}/${encodeURIComponent(id)}/answer`, { value }), true);
		} catch (e) {
			// A wrong paste leaves the prompt open: show why and keep the field.
			wrong = e.message;
			const err = body.querySelector(".prompt-err");
			if (err) err.textContent = wrong;
			else throw e;
		}
	});

	function promptView(p) {
		if (p.type === "select") {
			return h("div", { class: "card" }, h("p", {}, p.message),
				h("div", { class: "row" }, (p.options ?? []).map((o) => h("button", { title: o.description ?? "", on: { click: () => answer(o.id) } }, o.label))));
		}
		const secret = p.type === "secret";
		const input = h("input", { type: secret ? "password" : "text", autocomplete: "off", autocapitalize: "off", placeholder: p.placeholder ?? "", spellcheck: false });
		const send = () => { const v = input.value; if (secret) input.value = ""; if (!v) return toast("Enter a value first", true); answer(v); };
		input.addEventListener("keydown", (e) => { if (e.key === "Enter") send(); });
		return h("div", { class: "card" }, h("p", {}, p.message),
			p.type === "manual_code" && h("p", { class: "muted small" }, "When the sign-in page sends you to an address that doesn't load, copy that address from the browser's address bar and paste it here."),
			h("div", { class: "row" }, h("div", { class: "grow" }, input), h("button", { class: "primary", on: { click: send } }, "Send")),
			h("div", { class: "err small prompt-err" }, wrong));
	}

	function eventView(e) {
		if (e.type === "device_code") {
			expiresAt = e.expiresInSeconds ? e.at + e.expiresInSeconds * 1000 : 0;
			return h("div", { class: "card" },
				h("p", {}, `Open the link on any device and enter this code to sign ${mname} in to ${name}.`),
				selectable(e.userCode, "code mono"),
				h("div", { class: "row" },
					h("button", { on: { click: () => copyText(e.userCode, "code") } }, "Copy code"),
					h("a", { class: "btn primary", href: e.verificationUri, target: "_blank", rel: "noopener noreferrer" }, "Open the sign-in page")),
				h("div", { class: "muted small" }, e.verificationUri),
				expiresAt ? h("div", { class: "muted small" }, "Code expires in ", left) : null);
		}
		if (e.type === "auth_url") {
			return h("div", { class: "card" }, h("p", {}, e.instructions || `Open the sign-in page to sign ${mname} in to ${name}.`),
				h("a", { class: "btn primary", href: e.url, target: "_blank", rel: "noopener noreferrer" }, "Open sign-in page"));
		}
		if (e.type === "info") {
			return h("div", { class: "notice" }, e.message, (e.links ?? []).map((l) => h("div", {}, h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, l.label || l.url))));
		}
		return h("div", { class: "muted small" }, e.message);
	}

	function tick() {
		if (!alive()) return stop();
		if (expiresAt) {
			const sec = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
			left.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
		}
	}

	function draw(r, force) {
		const key = JSON.stringify([r.state, r.events.length, r.prompt?.message, r.message]);
		if (key === sig && !force) return;
		sig = key;
		expiresAt = 0;
		const open = r.state === "waiting" || r.state === "prompt";
		const final = !open && h("div", { class: r.state === "done" ? "notice" : "notice warn" },
			r.state === "done" ? `Signed in to ${name} on ${mname}.` : r.state === "cancelled" ? `Sign-in to ${name} was cancelled.` : `Sign-in to ${name} failed: ${r.message ?? "unknown error"}`);
		fill(body, 
			final,
			// Only the latest device code or link matters; the rest are shown in order.
			(open ? r.events : r.events.filter((e) => e.type === "progress" || e.type === "info")).map(eventView),
			r.prompt ? promptView(r.prompt) : null,
			open && r.state === "waiting" && !r.events.length ? h("div", { class: "muted" }, "Starting…") : null,
			h("div", { class: "row" }, open ? h("button", { on: { click: cancel } }, "Cancel sign-in") : h("button", { class: "primary", on: { click: back } }, backLabel)));
		tick();
		if (!open) stop();
	}

	async function poll() {
		if (!alive()) return stop();
		try {
			draw(await api("GET", `${path}/${encodeURIComponent(id)}`));
		} catch (e) {
			stop();
			fill(body, h("div", { class: "notice warn" }, `Lost track of the sign-in: ${e.message}`), h("button", { class: "primary", on: { click: back } }, backLabel));
		}
	}

	fill(root, h("h2", {}, `Sign in to ${name} on ${mname}`), body);
	ticker = setInterval(() => { tick(); }, 1000);
	pollTimer = setInterval(() => { if (!alive()) clearInterval(pollTimer); else if (!document.hidden && sig && !/"(done|failed|cancelled)"/.test(sig.slice(0, 14))) poll(); }, 1000);
	poll();
}
