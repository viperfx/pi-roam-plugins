# Turnstile

Sign in to your Pi from a browser with a passkey or a six-digit authenticator code, using the Pi Roam account you already have.

**Experimental.** Marked experimental on 2026-12-29. It guards sign-in to your Pi Roam account. Set up a passkey and keep a second sign-in method until you are confident, or you can lock yourself out.

![Turnstile sign-in page with the passkey and authenticator-code choices](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/turnstile-sign-in.png)

## Set up sign-in

1. Use Pi Roam 1.12.0 or later and register a direct HTTPS address for this Pi. Use the exact hostname and port shown in the browser, and install a certificate the browser trusts. Turnstile does not serve sign-in over HTTP or Radius relay URLs.
2. If you own the Pi, use a fresh native owner sign-in. Keep authenticated terminal access to the Pi for recovery. Other people can sign in to their existing account and ask an owner for one-time approval. In Turnstile, **Copy ID** gives them their Pi ID to share with the owner through a trusted channel.
3. In **Your preferences → Turnstile** on the Pi you want to use, choose **Add passkey** or **Set up authenticator**. The browser handles passkey setup and any phone prompts. For an authenticator app, scan Turnstile’s QR code and enter a code from the app. Keep the setup key private.
4. Open your Pi in a private window and choose **Sign in with Turnstile**. Keep your original session open until you have tested your new method. For codes, choose **Use a code instead** and enter your **Code sign-in name** from Preferences if asked. Wait until the app shows a new code after enrolment before testing it.

## Sign-in address

Choose **Sign in with Turnstile** on Pi Roam’s **Signed out** screen. The link appears when Turnstile is enabled and accepting sign-ins at that address.

For a direct bookmark, append `/_pi-roam/sign-in/turnstile/` to your Pi’s registered direct HTTPS address. For example, on `https://pi.example.test:8799`, open `https://pi.example.test:8799/_pi-roam/sign-in/turnstile/`. Bookmark it or use **Copy address** next to **Turnstile sign-in page** in Preferences.

## Manage methods and recovery

- Passkeys are scoped to a hostname. Enrol a passkey on each hostname where you need it. An HTTPS IP address supports codes only. The same authenticator works across the Pi’s registered direct addresses.
- A fresh code sign-in can add a passkey when you have no passkey on any currently registered address. If you have one already, use a fresh passkey sign-in or get fresh native owner authority or approval before adding another. Codes are a fallback and are easier to phish than passkeys.
- Removing a passkey, replacing the authenticator or turning codes off ends Turnstile sessions issued by that method. Turning codes off requires a passkey on a currently registered address. Removing a passkey requires another usable passkey or codes.
- A freshly signed-in native owner can **Pause and end local sign-ins** for the whole Pi. If signing out is interrupted, use **Retry ending local sign-ins**. **Resume local sign-in** completes revocation before accepting new sign-ins. Native Pi sign-in remains available throughout.
- Turning the plugin off removes the sign-in entry point but does not revoke sessions. To retire it, pause and end local sign-ins first. See [security and recovery](SECURITY.md) for deployment and backup notes.

Turnstile adds methods to existing accounts. It cannot create people, change roles or issue native owner links. Earlier pilot enrolments are not imported into the public provider. Keep your previous method working until you have enrolled and tested Turnstile.

## Upgrading

Upgrading Turnstile keeps your passkeys, authenticator enrolments and sign-in names: stored data migrates in place, and anything the new version cannot recognise makes Turnstile refuse to load instead of resetting it. There is no downgrade past a version that changed the stored data, because older code refuses newer data, so back up your Pi before upgrading. If you set `PI_TURNSTILE_ORIGIN` for passkeys enrolled by an early version, keep it set until each of those keys has signed in once. See [security and recovery](SECURITY.md) for the full upgrade contract.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.turnstile
```
