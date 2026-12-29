# Turnstile security and recovery

Turnstile accepts sign-in requests only on registered direct HTTPS origins. The TLS proxy must preserve the browser’s Host and Origin and keep the clear-text backend private. A hostname allowlist is not a network access policy. Use only a proxy or tunnel you trust and verify the actual address and certificate in your browsers.

The provider binds each attempt to its browser and exact origin. Passkeys also bind to the relying-party hostname and require user verification. Codes are checked against one candidate and successful codes cannot be reused. Sign-in limits are per running instance and reset at restart; browsers behind some proxies may share a connection limit. Keep your normal network access controls and monitoring.

## Operator recovery

- Keep independent native owner sign-in through authenticated terminal access. Do not publish a gateway route that issues owner links to network callers. Turnstile does not add or require one.
- Verify a physical or synced passkey and, if enabled, fallback codes in a fresh browser before relying on them. Keep another signed-in window while testing.
- Back up Pi data and the vault key separately. Rehearse restoring them on an isolated Pi. If a restored snapshot may predate a credential revocation, use native owner recovery to pause Turnstile and re-enrol the affected methods before resuming.
- For a deliberately single-owner deployment, `PI_TURNSTILE_SINGLE_OWNER=1` skips the blank account step only while the sole enrolled account is the owner and has codes enabled. It defaults to off.

## Report a security issue

Contact the [maintainer](https://github.com/rcarmo) privately. Include the Pi Roam and Turnstile versions and what you observed. Do not include real credentials, sign-in links, QR codes, approvals or session tokens.
