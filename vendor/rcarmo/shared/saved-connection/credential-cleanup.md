# Retire saved credentials

Proxmox and Portainer send requests only with credentials already bound to the saved Thing. The record migration keeps bound credentials. An old pre-make seal with no bound credential leaves the Thing unconfigured; enter a new credential in Settings.

An Edit operation starts a server-owned job before clearing or replacing the saved handle. The job keeps only the opaque prior and candidate handles, never the secret bytes. It checks the current record in a transaction, fences any unfinished edit, and asks the Pi vault to remove only the listed handles that did not win. It retries an inconclusive check or a vault error without changing the result of a committed edit. Thing deletion remains responsible for retiring all its credentials.

The vault chooses a fresh handle inside `Secrets.put`. A crash or owner stop between that write and durable job admission can leave an unused handle behind. New credentials are not installed unless admission succeeds. The cleanup job does not sweep unlisted handles, which could include a live credential.

[`credential-cleanup.test.ts`](../../plugins/proxmox/test/credential-cleanup.test.ts) uses a stand-in vault and a real Chord job store to check cancellation, restart recovery and removal retries.
