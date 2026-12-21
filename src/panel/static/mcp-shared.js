// The MCP tab's sharing pieces (docs/MCP-SHARED.md): on the machine that runs a server, the "Share with" choice in its
// editor and a line saying who has it; on a machine that is only shared a server, the "From <home>" groups. A shared
// server's settings, Test and Sign In live on its home (the panel's machine picker shows that machine's own list), so a
// card here offers only what is this machine's: the profiles that have it.
import { api, badge, h, loadState, restartNote, run, state, toast } from "./core.js";

/** The machines a server on `base` may be shared with: every other machine of the network, as seen from here. */
async function candidates(base) {
	const net = await api("GET", "/network");
	const home = base ? decodeURIComponent(base.slice("/remote/".length)) : net.self.name;
	return [net.self.name, ...net.members.map((m) => m.name)].filter((n, i, all) => n !== home && all.indexOf(n) === i);
}

/** "Share with": a box per machine and "All my machines". `value()` is `"all"`, a list, `null` (not shared), or undefined while the machines are loading. */
export function shareField(s, base) {
	const box = h("div", {}, h("div", { class: "muted small" }, "Loading the machines…"));
	let ready = false;
	const all = h("input", { type: "checkbox", checked: s?.share === "all" });
	const boxes = new Map();
	const sync = () => { for (const b of boxes.values()) b.disabled = all.checked; };
	all.addEventListener("change", sync);
	candidates(base).then((names) => {
		const known = Array.isArray(s?.share) ? s.share : [];
		for (const n of [...names, ...known.filter((k) => !names.includes(k))]) {
			const b = h("input", { type: "checkbox", checked: known.includes(n) });
			boxes.set(n, b);
			box.append(h("label", {}, b, n, !names.includes(n) && h("span", { class: "warn-text small" }, " (not a machine on this network)")));
		}
		box.firstChild.remove();
		box.prepend(h("label", {}, all, "All my machines (including ones that join later)"));
		if (names.length === 0 && boxes.size === 0) box.append(h("div", { class: "muted small" }, "There are no other machines on this network yet."));
		sync();
		ready = true;
	}).catch((e) => { box.firstChild.textContent = `The machines could not be listed: ${e.message}`; });
	const value = () => {
		if (!ready) return undefined;
		if (all.checked) return "all";
		const names = [...boxes].filter(([, b]) => b.checked).map(([n]) => n);
		return names.length ? names : null;
	};
	return { el: h("div", { class: "field checks" }, h("div", { class: "small muted" }, "Share with"), box, h("div", { class: "hint" }, "A machine you share it with can turn it on for its own profiles. This machine makes the calls, and keeps the URL, headers and sign-in.")), value };
}

/** Who a server is shared with, for its card. */
export function shareLine(s) {
	if (!s.share) return null;
	return h("div", { class: "small" }, badge("Shared", "ok"), " ", s.share === "all" ? "with all my machines" : `with ${s.share.join(", ")}`);
}

/** A profile on this machine that has (or may be given) a shared server, toggled here because it is this machine's setting. */
function profileToggles(s, redo) {
	const profiles = state?.profiles ?? [];
	return h("div", { class: "field checks" }, h("div", { class: "small muted" }, "Profiles on this machine"),
		profiles.length === 0 ? h("div", { class: "muted small" }, "No profiles.") : profiles.map((b) => {
			const box = h("input", { type: "checkbox", checked: b.effective.tools.includes(s.group) });
			box.addEventListener("change", () => run(async () => {
				const rest = b.effective.tools.filter((g) => g !== s.group);
				restartNote(await api("PATCH", `/profiles/${encodeURIComponent(b.name)}`, { tools: box.checked ? [...rest, s.group] : rest }));
				toast(`${b.name}: ${s.name} ${box.checked ? "on" : "off"}`);
				await loadState();
				await redo();
			}));
			return h("label", {}, box, b.effective.displayName || b.name);
		}));
}

function sharedCard(s, redo, base, tools) {
	const where = s.home.node;
	const readOnly = s.toolList.filter((t) => t.readOnly).length;
	const away = !s.reachable;
	return h("div", { class: "card" },
		h("div", { class: "row" }, h("strong", {}, s.name), h("span", { class: "muted small mono" }, s.group)),
		s.description && h("div", { class: "small" }, s.description),
		h("div", { class: "row" }, badge(away ? `${where} is not answering` : s.status.state.replace(/_/g, " "), s.status.state === "online" ? "ok" : "warn"),
			h("span", { class: "small" }, s.toolCount ? `${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}${readOnly ? `, ${readOnly} read-only` : ""}` : "no tools known yet")),
		h("div", { class: "muted small" }, `Runs on ${where}. Its settings, Test and Sign In are on ${where}${base ? "." : ": open it under Other machines below, when that machine allows changes from here."}`),
		tools && h("details", {}, h("summary", { class: "muted small" }, "Tools"), s.toolList.map((t) => h("div", { class: "small mono" }, t.name, " ", t.readOnly ? badge("read-only", "ok") : badge("asks first", "warn")))),
		base ? h("div", { class: "muted small" }, s.profiles.length ? `Profiles: ${s.profiles.join(", ")}` : `No profile has it yet: add ${s.group} to a profile's tools on that machine.`) : profileToggles(s, redo));
}

/** The shared servers of a machine, one group per home ("From hermes"), and a warning for ones left out for want of a free name. */
export function sharedGroups(servers, collisions, redo, base = "") {
	const homes = [...new Set(servers.filter((s) => s.home).map((s) => s.home.node))];
	return [
		...homes.flatMap((home) => [h("h3", {}, `From ${home}`), servers.filter((s) => s.home?.node === home).map((s) => sharedCard(s, redo, base, true))]),
		(collisions ?? []).map((c) => h("div", { class: "small warn-text" }, c.reason === "taken" ? `${c.home}'s ${c.server} is not used: a server named ${c.localName} is already here.` : `${c.home}'s ${c.server} is not used: ${c.localName} is not a name a server can have.`)),
	].flat(Infinity);
}
