// What a new space gets before it is used, on top of Cua's image: Chromium settings and a font. Best effort: a space
// works without either. It runs as the space's root, through `cua sb exec --user root`; profiles have no root there
// (gVisor ignores setuid, so the image's sudo does nothing).
//
// - Chromium's launcher reads /etc/chromium.d. Its tips cover the page (propagate-iph-for-testing, given no name, lets
//   none through), and it gives pages to the accessibility tree only when something it knows asks for them.
// - The image has no Chinese, Japanese or Korean font, and draws nothing in its place. This one covers all three in
//   1.6 MB. Chromium reads fonts when it starts, so `Spaces.use` waits for this.
const FONT = {
	url: "http://archive.ubuntu.com/ubuntu/pool/universe/f/fonts-wqy-microhei/fonts-wqy-microhei_0.2.0-beta-3.1_all.deb",
	sha256: "58d0a29af79ce1fc5c63b4276065f0fce27decf6839835f3f9c2e68d9f84ca20",
};

export const SETUP_SCRIPT = [
	"set -e",
	`if [ -d /etc/chromium.d ]; then echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-first-run --propagate-iph-for-testing --force-renderer-accessibility"' > /etc/chromium.d/nhermes; fi`,
	'if [ -n "$(fc-list :lang=ja)" ]; then exit 0; fi',
	"d=$(mktemp -d)",
	`curl -fsS -m 20 -o "$d/font.deb" ${FONT.url}`,
	`echo "${FONT.sha256}  $d/font.deb" | sha256sum -c - >/dev/null`,
	'dpkg-deb -x "$d/font.deb" "$d/font"',
	"mkdir -p /usr/local/share/fonts",
	`find "$d/font" -name '*.ttc' -exec cp {} /usr/local/share/fonts/ ';'`,
	'rm -rf "$d"',
	"fc-cache",
].join("\n");

export const SETUP_TIMEOUT_MS = 30_000;
