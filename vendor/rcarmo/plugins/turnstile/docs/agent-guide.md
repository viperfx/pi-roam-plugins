# Turnstile agent guide

Turnstile adds passkey and authenticator-code sign-in to existing Pi Roam accounts. Agents can explain setup and recovery; Turnstile exposes no agent tools.

- Direct people to **Your preferences → Turnstile** from an already signed-in browser on a registered direct HTTPS address. Do not enrol, approve, remove or replace a method on their behalf. The Pi owner approves other people in Preferences. The browser and the person handle passkey and authenticator prompts.
- On the **Signed out** screen, choose **Sign in with Turnstile**. If it is missing, check the exact HTTPS address, certificate trust, and whether Turnstile is enabled or paused. Use a disposable Pi and synthetic accounts to test changes. A page loading does not prove a browser can complete sign-in.
- Never ask for, handle or log an actual owner sign-in link, approval, authenticator QR, setup key, six-digit code or session token. If someone loses access, point them to their independent Pi owner recovery procedure. Do not change their network policy or disable native sign-in.
- Pause is not the same as turning the plugin off. A fresh native owner can pause and end Turnstile sessions. Other Pi sign-ins are not affected.
- Upgrades migrate stored credentials in place and fail closed on unrecognised data; there is no downgrade past a stored-data change. Never rename the plugin, its document or account subjects, and keep `PI_TURNSTILE_ORIGIN` set until legacy passkeys have signed in once. See SECURITY.md in the plugin for the upgrade contract.
