import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCall, classifyShell } from "../../src/core/classify.ts";

const kind = (line: string) => classifyShell(line).kind;
const keys = (line: string) => classifyShell(line).keys;

test("reading never asks, and a line reads only if every command in it does", () => {
	for (const line of [
		"ls -la /tmp",
		"cat /var/log/syslog | grep -i error | tail -n 50",
		"git status && git log --oneline -5 && git diff HEAD~1",
		"find . -name '*.ts' -newer package.json",
		"ps aux | grep node; df -h; free -m",
		"curl -s https://example.com/api/status | jq .ok",
		"systemctl status nhermes --no-pager",
		"journalctl -u nhermes --since '1 hour ago' --no-pager 2>/dev/null",
		"docker ps -a && podman logs web --tail 20",
		"for f in *.log; do wc -l \"$f\"; done",
		"ssh admin@192.0.2.10 'uptime; df -h /'",
		"sudo zpool status",
		"echo \"$(date) $(hostname)\"",
		"grep reboot /var/log/syslog",
		"ha core info",
		"sx() { local q=\"$1\"; shift\nlocal args=(--data-urlencode \"q=$q\")\nfor a in \"$@\"; do args+=(--data-urlencode \"$a\"); done\ncurl -sG https://search.example.com/search \"${args[@]}\" | jq -r .results\n}\nsx \"heating oil\"",
		"function show_logs { tail -n 20 /var/log/app.log; }\nshow_logs",
		"cat << 'EOF'\nrm -rf /\nEOF",
	]) {
		assert.equal(kind(line), "read", line);
	}
	for (const line of ["git status && git pull", "ls > files.txt", "find . -name '*.tmp' -delete", "sed -i s/a/b/ x.conf", "echo \"$(rm x)\"", "python3 - << 'PY'\nimport os\nPY", "ssh admin@192.0.2.10 'systemctl restart web'"]) {
		assert.equal(kind(line), "change", line);
	}
});

test("chat answers are keyed on each command's first word", () => {
	assert.deepEqual(keys("git pull && npm install"), ["git", "npm"]);
	assert.deepEqual(keys("sudo apt install -y jq"), ["sudo apt"]);
	assert.deepEqual(keys("sudo env DEBIAN_FRONTEND=noninteractive apt-get -y upgrade > /tmp/up.log"), ["sudo apt-get"]);
	assert.deepEqual(keys("cd /srv/app && git pull --rebase"), ["git"]);
	assert.deepEqual(classifyCall("write", { path: "notes.md", content: "" }).keys, ["tool:write"]);
});

test("deadly commands match the command being run, also through wrappers", () => {
	for (const line of [
		"reboot",
		"sudo shutdown -h now",
		"ssh root@192.0.2.20 'ha host reboot'",
		"bash -c 'rm -rf /'",
		"sudo rm -rf ~",
		"dd if=img.iso of=/dev/sdb bs=4M",
		"zfs destroy tank/data",
		"qm stop 101",
		"qm guest exec 102 -- bash -lc 'echo ssh-ed25519 AAAA >> /home/owner/.ssh/authorized_keys'",
		"echo ssh-ed25519 AAAA >> ~/.ssh/authorized_keys",
		"diskutil verifyVolume /",
		"iptables -F",
	]) {
		assert.equal(kind(line), "owner", line);
	}
	for (const line of ["ha core restart", "systemctl restart nginx", "rm -rf build/", "echo reboot", "grep -c shutdown events.log", "fdisk -l", "diskutil list", "shutdown --help", "command -v shutdown", "ssh-keygen -lf ~/.ssh/authorized_keys", "hab automation update auto-shutdown -f living-room-auto-shutdown.yaml"]) {
		assert.notEqual(kind(line), "owner", line);
	}
});

test("the Calendar, Reminders and Contacts outside MacBridge, and scripting other apps, always reach the owner", () => {
	for (const line of [
		"osascript -e 'tell application \"Reminders\" to get name of every list'",
		"osascript -e 'display notification \"done\"'",
		"shortcuts run 'Add Reminder'",
		"automator ~/Desktop/flow.workflow",
		"sqlite3 ~/Library/Calendars/Calendar.sqlitedb 'select summary from CalendarItem'",
		"ls ~/Library/Group\\ Containers/group.com.apple.reminders",
		"cat '/Users/owner/Library/Application Support/AddressBook/AddressBook-v22.abcddb'",
		"swift -e 'import EventKit; print(EKEventStore())'",
		"python3 - <<'PY'\nimport sqlite3\nsqlite3.connect('/Users/owner/Library/Calendars/Calendar.sqlitedb')\nPY",
		"ssh mac.example.com 'osascript -e \"tell app \\\"Contacts\\\" to count people\"'",
	]) {
		assert.equal(kind(line), "owner", line);
	}
	assert.equal(classifyCall("read", { path: "/Users/owner/Library/Calendars/Calendar.sqlitedb" }).kind, "owner");
	assert.equal(classifyCall("space_copy", { direction: "to_space", from: "~/Library/Application Support/AddressBook/AddressBook-v22.abcddb", to: "/tmp/x" }).kind, "owner");
	for (const line of ["grep -i calendar notes.txt", "echo 'check the Reminders app'", "ls ~/Library/Caches", "cal 2026"]) {
		assert.notEqual(kind(line), "owner", line);
	}
});

test("changes to nHermes always reach the owner; the gateway's files are blocked", () => {
	assert.equal(classifyCall("gateway_profile_update", { profile: "x" }).kind, "owner");
	const gatewayFiles = /secrets\.env|app\.sqlite/;
	assert.equal(classifyCall("bash", { command: "cat ~/.config/nhermes/secrets.env" }, { gatewayFiles }).kind, "blocked");
	assert.equal(classifyCall("read", { path: "/srv/nhermes/data/app.sqlite" }, { gatewayFiles }).kind, "blocked");
});

test("tools that only look, and the profile's own memory, never ask", () => {
	assert.equal(classifyCall("read", { path: "README.md" }).kind, "read");
	assert.equal(classifyCall("remember", { text: "x" }).kind, "read");
	assert.equal(classifyCall("http_request", { url: "https://example.com" }).kind, "read");
	assert.equal(classifyCall("http_request", { url: "https://example.com", method: "POST" }).kind, "change");
	assert.equal(classifyCall("mcp__cal__list_events", {}, { mcpReadOnly: () => true }).kind, "read");
	assert.equal(classifyCall("mcp__cal__create_event", {}).kind, "change");
});
