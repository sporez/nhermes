// The Profiles tab. Registers itself with the shell in core.js.
import { AuthError, MODE_LABELS, THINKING, api, ask, badge, field, h, loadState, registerTab, restartNote, run, same, select, state, toast, ui, when } from "./core.js";

const show = registerTab("profiles", profilesScreen);

// Members' profiles, as their machines report them for editing (refreshed when the Profiles screen opens).
let remoteMembers = [];

async function loadRemote() {
	try { remoteMembers = (await api("GET", "/remote")).members; } catch (e) { if (e instanceof AuthError) throw e; remoteMembers = []; }
}

/** Where a profile lives and what its editor may offer: this machine, or a member that allows edits. */
function localCtx() {
	return { node: null, base: "", models: state.models, fastModels: state.fastModels, defaultModel: state.gateway.defaults.model, toolGroups: state.toolGroups, profiles: state.profiles, reload: loadState };
}
function remoteCtx(m) {
	return { node: m.node, base: `/remote/${encodeURIComponent(m.node)}`, models: m.models, fastModels: m.fastModels, defaultModel: m.defaults.model, toolGroups: m.toolGroups, profiles: m.profiles,
		reload: async () => { await Promise.all([loadState(), loadRemote()]); } };
}
const profileKey = (ctx, name) => (ctx.node ? `${ctx.node}/${name}` : name);

/** What a profile's provider is missing, and the tab that fixes it: one with no sign-in only needs its key. */
function signInMark(need) {
	// No key is known to be missing, so no tab is named: the model's provider is not on this machine.
	if (need.reason === "provider not available") return h("div", { class: "small" }, badge(`Provider not available: ${need.name}`, "bad"));
	const [what, tab, label] = need.kind === "key" ? ["Needs a key", "keys", "Keys"] : ["Needs sign-in", "logins", "Logins"];
	return h("div", { class: "small" }, badge(`${what}: ${need.name}`, "bad"), " ", h("a", { href: `#${tab}`, on: { click: (e) => e.stopPropagation() } }, label));
}

async function profilesScreen(refresh = true) {
	if (refresh) await loadRemote();
	const local = localCtx();
	const remotes = remoteMembers.filter((m) => m.editable).map(remoteCtx);
	const ctxs = [local, ...remotes];
	const find = (key) => {
		for (const ctx of ctxs) {
			if (key === profileKey(ctx, "+new")) return { ctx, profile: "+new" };
			const profile = ctx.profiles.find((b) => profileKey(ctx, b.name) === key);
			if (profile) return { ctx, profile };
		}
		const ro = state.remoteProfiles.find((b) => `${b.node}/${b.name}` === key);
		return ro ? { ctx: null, profile: ro } : null;
	};
	if (!ui.profile || !find(ui.profile)) ui.profile = local.profiles[0]?.name ?? "+new";
	const pick = (key) => { ui.profile = key; profilesScreen(false); };
	const item = (key, kids) => h("li", { class: key === ui.profile ? "active" : "", on: { click: () => pick(key) } }, kids);
	const profileItem = (ctx, b) => item(profileKey(ctx, b.name), [
		h("div", { class: "trunc" }, b.effective.displayName || b.name),
		b.signIn && signInMark(b.signIn),
		h("div", { class: "row small muted" }, b.name, b.effective.default && badge("default"), b.effective.audience === "me" && badge("just me"), b.effective.audience === "profiles" && badge("this machine"))]);

	const list = h("ul", { class: "list" }, local.profiles.map((b) => profileItem(local, b)), item("+new", "+ New profile"));

	// Remote profiles: one group per member. Editable when that machine allows edits from this one.
	const remoteList = h("ul", { class: "list" });
	for (const m of remoteMembers) {
		remoteList.append(h("li", { class: "static group" }, h("strong", {}, `On ${m.node}`), " ", !m.reachable && badge("offline", "bad")));
		if (m.editable) {
			const ctx = remotes.find((c) => c.node === m.node);
			remoteList.append(...ctx.profiles.map((b) => profileItem(ctx, b)), item(profileKey(ctx, "+new"), `+ New profile on ${m.node}`));
			continue;
		}
		for (const b of state.remoteProfiles.filter((x) => x.node === m.node)) {
			remoteList.append(item(`${b.node}/${b.name}`, [h("div", { class: "trunc" }, b.displayName || b.name), h("div", { class: "row small muted" }, b.name, badge("view only"))]));
		}
	}

	const selected = find(ui.profile);
	let pane;
	if (!selected.ctx) pane = readOnlyProfile(selected.profile, remoteMembers.find((m) => m.node === selected.profile.node));
	else if (selected.profile === "+new") pane = newProfileForm(selected.ctx);
	else pane = profileEditor(selected.profile, selected.ctx);

	const reload = h("button", { on: { click: () => run(async () => { restartNote(await api("POST", "/reload")); await loadState(); profilesScreen(); }) } }, "Reload config.yaml");
	show(
		h("div", { class: "row between" }, h("h1", {}, "Profiles"), reload),
		h("div", { class: "layout" },
			h("div", {}, list, remoteMembers.length > 0 && h("h2", {}, "Remote profiles"), remoteMembers.length > 0 && remoteList),
			pane));
}

/** A member's profile this machine may not edit: what the roster says, and why it is view only. */
function readOnlyProfile(b, member) {
	const why = !member || !member.reachable
		? `${b.node} is offline; its profiles can be edited here again when it is back.`
		: `${b.node} doesn't let other machines manage it. Turn on "Let my other machines manage this one" in ${b.node}'s panel (Network) to manage its profiles from here.`;
	return h("div", { class: "card" },
		h("div", { class: "row" }, h("h3", {}, b.displayName || b.name), h("span", { class: "muted small" }, b.name), !b.reachable && badge("offline", "bad"), badge(b.model)),
		b.description && h("p", { class: "muted" }, b.description),
		h("div", { class: "notice warn small" }, why));
}

function newProfileForm(ctx) {
	const name = h("input", { type: "text", placeholder: "my-profile", autocapitalize: "off" });
	const err = h("div", { class: "err" });
	const create = () => run(async () => {
		if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name.value)) { err.textContent = "Use lowercase letters, digits and dashes, starting with a letter or digit (max 41 characters)."; return; }
		await api("POST", `${ctx.base}/profiles`, { name: name.value });
		ui.profile = profileKey(ctx, name.value);
		await ctx.reload();
		toast(ctx.node ? `Profile created on ${ctx.node}` : "Profile created");
		profilesScreen(false);
	});
	return h("div", { class: "card" }, h("h3", {}, ctx.node ? `New profile on ${ctx.node}` : "New profile"), field("Name", name, "Lowercase letters, digits and dashes. Cannot be changed later."), err, h("button", { class: "primary", on: { click: create } }, "Create"));
}

function profileEditor(profile, ctx) {
	const { config, effective } = profile;
	const path = `${ctx.base}/profiles/${encodeURIComponent(profile.name)}`;
	const name = h("input", { type: "text", value: effective.displayName ?? "" });
	const desc = h("input", { type: "text", value: effective.description ?? "" });
	const initModel = config.model ?? "";
	const models = ["", ...ctx.models];
	if (initModel && !models.includes(initModel)) models.push(initModel);
	const model = select(models, initModel, { "": ctx.node ? `(${ctx.node}'s default)` : "(gateway default)" });
	const thinking = select(THINKING, effective.thinking);
	// Shown only for a model that has it.
	const fast = h("input", { type: "checkbox", checked: effective.fast });
	const fastField = h("div", { class: "fast" }, h("div", { class: "checks" }, h("label", {}, fast, "Fast mode")), h("div", { class: "hint" }, "Faster answers for about twice the price. Scheduled tasks and bots stay at normal speed."));
	const showFast = () => { fastField.hidden = !(ctx.fastModels ?? []).includes(model.value || ctx.defaultModel); };
	model.addEventListener("change", showFast);
	showFast();
	const tools = ctx.toolGroups.map((g) => h("input", { type: "checkbox", value: g, checked: effective.tools.includes(g) }));
	const mode = select(["ask", "smart", "yolo"], effective.approvals, MODE_LABELS);
	// Who can use this profile: just the owner, this machine's profiles too, or the network's too.
	const audience = select(["network", "profiles", "me"], effective.audience ?? "network", { network: "My network: my profiles and my other machines' profiles", profiles: "My profiles on this machine", me: "Just me" });
	const dflt = h("input", { type: "checkbox", checked: effective.default });
	const shared = h("input", { type: "text", value: (config.sharedMemory ?? []).join(", "), placeholder: "household, work" });
	// A member on an older version has no recentChats: the field stays hidden for its profiles.
	const recent = effective.recentChats !== undefined && h("input", { type: "number", min: 0, max: 20, step: 1, value: effective.recentChats });
	const instr = h("textarea", { value: effective.instructions ?? "" });
	const check = (box, text) => h("label", {}, box, text);
	const sourceNote = { config: "config.yaml", default: "the built-in default", "soul file": "its SOUL.md file", override: "a change saved on this gateway" }[effective.instructionsFrom] ?? effective.instructionsFrom;

	const save = () => run(async () => {
		const patch = {};
		const text = (v, init, key) => { if (v.trim() !== (init ?? "")) patch[key] = v.trim() || null; };
		text(name.value, effective.displayName, "displayName");
		text(desc.value, effective.description, "description");
		if (model.value !== initModel) patch.model = model.value || null;
		if (thinking.value !== effective.thinking) patch.thinking = thinking.value;
		// Off is the default, which is left out of config.yaml.
		if (fast.checked !== effective.fast) patch.fast = fast.checked || null;
		const picked = tools.filter((t) => t.checked).map((t) => t.value);
		if (!same([...picked].sort(), [...effective.tools].sort())) patch.tools = picked;
		if (mode.value !== effective.approvals) patch.approvals = { mode: mode.value };
		if (audience.value !== (effective.audience ?? "network")) patch.audience = audience.value;
		if (dflt.checked !== effective.default) patch.default = dflt.checked;
		const spaces = shared.value.split(",").map((s) => s.trim()).filter(Boolean);
		if (!same(spaces, config.sharedMemory ?? [])) patch.sharedMemory = spaces.length ? spaces : null;
		if (recent && Number(recent.value) !== effective.recentChats) {
			const n = Number(recent.value);
			if (recent.value.trim() === "" || !Number.isInteger(n) || n < 0 || n > 20) return toast("Recent chats must be a whole number from 0 to 20", true);
			// The default (5) is left out of config.yaml.
			patch.recentChats = n === 5 ? null : n;
		}
		if (instr.value.trim() !== (effective.instructions ?? "")) patch.instructions = instr.value.trim() || null;
		if (!Object.keys(patch).length) return toast("Nothing changed");
		restartNote(await api("PATCH", path, patch));
		await ctx.reload();
		profilesScreen(false);
	});
	const remove = () => run(async () => {
		const where = ctx.node ? ` on ${ctx.node}` : "";
		if (!await ask(`Remove "${profile.name}"${where} from the config?\n\nIts chats, memory and workspace stay on disk; they just stop being served.`)) return;
		restartNote(await api("DELETE", path));
		ui.profile = null;
		await ctx.reload();
		profilesScreen(false);
	});

	return h("div", { class: "card" },
		h("div", { class: "row" }, h("h3", {}, profile.name), ctx.node && badge(`on ${ctx.node}`)),
		h("div", { class: "grid2" }, field("Display name", name), field("Description", desc)),
		h("div", { class: "grid2" }, field("Model", model), field("Thinking", thinking)),
		fastField,
		field("Tool groups", h("div", { class: "checks" }, tools.map((t) => check(t, t.value)))),
		h("div", { class: "grid2" }, field("Approval mode", mode), field("Shared memory spaces", shared, "Comma separated")),
		recent && h("div", { class: "grid2" }, field("Recent chats", recent,
			`How many of its latest chats a new chat is told about (0 turns it off; default 5).${effective.tools.includes("memory") ? "" : " Needs the memory tool group, which is off."}`)),
		field("Who can use this profile", audience, "Besides you. Profiles that can't use it don't see it."),
		h("div", { class: "checks" }, check(dflt, ctx.node ? `Default profile on ${ctx.node}` : "Default profile")),
		h("div", { class: "field" }),
		field("Instructions", instr, `Currently from ${sourceNote}. Saving writes them to the profile's config entry${ctx.node ? ` on ${ctx.node}` : ""}.`),
		h("div", { class: "row between" }, h("button", { class: "primary", on: { click: save } }, "Save"), h("button", { class: "danger", on: { click: remove } }, "Remove profile")),
		skillsCard(profile, ctx),
		!ctx.node && keysCard(profile),
		promptCard(profile, ctx));
}

/** The keys from Keys this profile may use in its web requests ({{secret:NAME}}), each switched on or off on the spot. Local profiles only: a member's profiles get keys in its own panel. */
function keysCard(profile) {
	const body = h("div");
	const load = () => run(async () => {
		const data = await api("GET", "/secrets");
		const keys = data.secrets.filter((k) => k.forProfiles);
		const row = (k) => {
			const box = h("input", { type: "checkbox", checked: k.profiles.includes(profile.name) });
			box.addEventListener("change", () => run(async () => {
				const others = k.profiles.filter((n) => n !== profile.name);
				try {
					const r = await api("PUT", `/secrets/${encodeURIComponent(k.name)}/profiles`, { profiles: box.checked ? [...others, profile.name] : others });
					k.profiles = r.profiles;
					toast(`${profile.name} ${box.checked ? "can use" : "can no longer use"} ${k.name}`);
				} catch (e) {
					box.checked = !box.checked;
					throw e;
				}
			}));
			return h("label", { class: "skill" }, box,
				h("div", { class: "grow" },
					h("div", { class: "row" }, h("strong", { class: "mono" }, k.name), !k.set && badge("not set", "warn")),
					k.description && h("div", { class: "muted small" }, k.description)));
		};
		body.replaceChildren(h("div", {},
			!profile.effective.tools.includes("web") && h("div", { class: "notice warn small" }, "The web tool group is off for this profile, so it cannot make web requests with these."),
			keys.length ? keys.map(row) : h("div", { class: "muted small" }, "No keys yet. Add them in the Keys tab."),
			h("div", { class: "hint" }, "The profile puts a key in its web requests as {{secret:NAME}} and never sees the value. When it needs a key it doesn't have, or would send one to a new site, you're asked. nHermes's own keys (the gateway token, notification, review and model provider keys) can't be given to profiles."),
		));
	});
	const details = h("details", { class: "card", on: { toggle: () => details.open && load() } }, h("summary", {}, "Keys"), body);
	return details;
}

/** Every skill this profile could use, its own and the global ones, each switched on or off on the spot. */
function skillsCard(profile, ctx) {
	const body = h("div");
	const profilePath = `${ctx.base}/profiles/${encodeURIComponent(profile.name)}`;
	const path = `${profilePath}/skills`;
	const load = () => run(async () => {
		const r = await api("GET", path);
		const row = (s) => {
			const box = h("input", { type: "checkbox", checked: s.active });
			box.addEventListener("change", () => run(async () => {
				try {
					await api("PUT", `${path}/${encodeURIComponent(s.name)}`, { enabled: box.checked });
					toast(`${s.name} ${box.checked ? "on" : "off"} for ${profile.name}`);
				} catch (e) {
					box.checked = !box.checked;
					throw e;
				}
			}));
			return h("label", { class: "skill" }, box,
				h("div", { class: "grow" },
					h("div", { class: "row" }, h("strong", {}, s.name), s.usage > 0 && h("span", { class: "muted small" }, `used ${s.usage}×`)),
					s.description && h("div", { class: "muted small" }, s.description)));
		};
		const group = (title, list, empty) => h("div", {}, h("h2", {}, title), list.length ? list.map(row) : h("div", { class: "muted small" }, empty));
		// "Every global skill" is the profile's skills: ["*"] in config.yaml, so new global skills are on too.
		const all = h("input", { type: "checkbox", checked: r.allGlobal });
		all.addEventListener("change", () => run(async () => {
			const named = (ctx.profiles.find((b) => b.name === profile.name)?.config.skills ?? []).filter((s) => s !== "*");
			const skills = all.checked ? ["*"] : named.length ? named : null;
			try {
				restartNote(await api("PATCH", profilePath, { skills }));
			} catch (e) {
				all.checked = !all.checked;
				throw e;
			}
			await ctx.reload();
			await load();
		}));
		body.replaceChildren(h("div", {},
			!r.toolGroupOn && h("div", { class: "notice warn small" }, "The skills tool group is off for this profile, so it cannot load any of these."),
			group("This profile's own", r.skills.filter((s) => s.source === "profile"), "None. They live in its __KEEP_DIR_PROFILES__/<name>/skills folder and are on unless switched off."),
			group("Global", r.skills.filter((s) => s.source === "global"), ctx.node ? `No global skills on ${ctx.node}.` : "No global skills on this machine."),
			h("label", { class: "skill" }, all,
				h("div", { class: "grow" }, h("strong", {}, "Every global skill"),
					h("div", { class: "muted small" }, "Includes ones added later. A skill switched off above stays off."))),
			h("div", { class: "hint" }, "Changes apply from the profile's next message."),
		));
	});
	const details = h("details", { class: "card", on: { toggle: () => details.open && load() } }, h("summary", {}, "Skills"), body);
	return details;
}

/** A generated prompt section's name: the words before the colon that opens it ("Memory", "Recent chats"…). */
function sectionTitle(text) {
	const m = /^([^:\n]{1,60}):/.exec(text);
	return m ? m[1] : undefined;
}

const SECTION_HINTS = {
	Memory: "Generated: pinned memories (Memory tab) and how to use the memory tools.",
	"Recent chats": "Generated: the profile's latest chats as they stand now. Each chat keeps the list it started with (shown with the chat in Sessions); set how many under Recent chats above.",
	Skills: "Generated from the skills switched on above.",
	"About you and nHermes": "Generated for profiles with the self tool group.",
};

/** The profile's system prompt as a new chat gets it, loaded when opened; the rules added for every profile on its machine are edited here too. */
function promptCard(profile, ctx) {
	const body = h("div");
	const load = () => run(async () => {
		const p = await api("GET", `${ctx.base}/profiles/${encodeURIComponent(profile.name)}/prompt`);
		const block = (title, text, hint) => h("div", { class: "field" }, h("span", {}, title), h("pre", { class: "mono pre-wrap prompt" }, text), hint && h("div", { class: "hint" }, hint));
		// The built-in ground rules come with nHermes and update with it; the owner adds rules after them, on
		// this machine or (with its "Let my other machines manage this one" switch on) on a member.
		const where = ctx.node ? ctx.node : "this machine";
		const settingsPath = ctx.node ? `/remote/${encodeURIComponent(ctx.node)}/settings` : "/gateway";
		const added = h("textarea", { class: "mono", rows: 6, placeholder: "Rules of your own, one per line", value: p.addedRules ?? "" });
		const saveAdded = () => run(async () => {
			const text = added.value.trim();
			if (text === (p.addedRules ?? "")) return toast("Nothing changed");
			const r = await api("PATCH", settingsPath, { addedRules: text || null });
			if (!ctx.node) restartNote(r);
			toast("Saved");
			await load();
		});
		const rulesPart = [
			block("3. Ground rules (built-in)", p.builtInGroundRules, `Come with nHermes and update with it on ${where}; they can't be edited.`),
			field("Your added rules", added, `Told to every profile on ${where}, after the built-in rules (addedRules in its config.yaml).${ctx.node ? ` Saving needs "Let my other machines manage this one" on in ${ctx.node}'s panel (Network).` : ""}`),
			h("div", { class: "row" }, h("button", { class: "primary", on: { click: saveAdded } }, "Save added rules")),
		];
		body.replaceChildren(
			block("1. Instructions", p.instructions || "(none)", "This profile's own text; edit it in Instructions above."),
			block("2. Identity", p.identity, "Generated."),
			...rulesPart,
			...p.generated.map((g, i) => {
				const title = sectionTitle(g);
				return block(`${4 + i}. ${title ?? "Generated"}`, g, SECTION_HINTS[title] ?? "Generated from the profile's settings.");
			}),
			h("div", { class: "hint" }, `Tool groups: ${p.tools.join(", ") || "none"}. Each tool's own description is added by the engine.`),
		);
	});
	const details = h("details", { class: "card", on: { toggle: () => details.open && load() } }, h("summary", {}, "System prompt (what a new chat gets)"), body);
	return details;
}
