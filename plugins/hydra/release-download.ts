// Only the offline fixtures opt in to HTTP. Match the raw authority as well
// as the parsed host so alternate numeric spellings cannot qualify as loopback.
export function parseReleaseBase(value: string, allowLoopbackHttp = false) {
	if (value.length > 2048) return;
	const parts = /^(https?):\/\/([a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?(\/[a-zA-Z0-9._/-]*)?$/.exec(value);
	if (!parts || parts[0] !== value) return;
	const url = URL.parse(value);
	if (!url || url.hostname !== parts[2]?.toLowerCase() || url.port === "0") return;
	const base = url.href.replace(/\/+$/, "");
	if (url.protocol === "https:") return { base, protocol: "https" } as const;
	if (allowLoopbackHttp && url.hostname === "127.0.0.1" && parts[3]) return { base, protocol: "loopback" } as const;
}

const releaseLimits = { bytes: 128 * 1024 * 1024, seconds: 120 };

// The caller sets base, a (architecture) and h (the matching SHA-256), then
// runs this in a private empty directory with errexit. It never reads stdin.
export function verifiedBundleCommand(protocol: "https" | "loopback", { bytes, seconds } = releaseLimits) {
	const route =
		protocol === "https"
			? `--proto '=https' --proto-redir '=https' --location --max-redirs 5`
			: `--proto '=http' --noproxy '*'`;
	// --max-filesize on older curl needs Content-Length. RLIMIT_FSIZE also
	// caps the file for chunked or lengthless responses. The watchdog covers
	// the whole redirect chain, independently of curl's own timeout.
	return [
		`  url="$base/pi-roam-hydra-linux-$a.tar.gz"`,
		`  if ! status=$(timeout -k 2s ${seconds}s prlimit --fsize=${bytes}:${bytes} -- \\`,
		`      curl --disable --fail --silent --show-error --globoff --disallow-username-in-url \\`,
		`      ${route} --connect-timeout 15 --max-time ${seconds} --max-filesize ${bytes} \\`,
		`      --write-out '%{http_code}' --output bundle -- "$url" </dev/null) || [ "$status" != 200 ]; then`,
		`    echo 'Could not download the Hydra archive within the download policy (requires curl, timeout and prlimit).' >&2; exit 1`,
		`  fi`,
		`  printf '%s  bundle\\n' "$h" | sha256sum -c -`,
		`  tar --no-same-owner --no-same-permissions -xzf bundle`,
	];
}
