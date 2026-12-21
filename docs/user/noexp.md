# NOEXP

NOEXP is a prepaid model gateway, an alternative to the recommended [Berserk](./berserk.md) gateway, at [ai.noexp.net](https://ai.noexp.net): you top up once, sign in inside N9, and N9 sets up the matching providers for you. Your own Claude, Codex, and other subscriptions keep working next to it.

## Get started

1. Create an account and top up at [ai.noexp.net](https://ai.noexp.net).
2. In N9, open **Settings → Providers** and sign in on the **NOEXP account** card with your email or username and password (plus your two-factor code if your account uses one). The same card is on the [Welcome page](./welcome-page.md) and under **Settings → Providers** in the mobile app.
3. N9 lists the groups it set up. Pick a NOEXP model in the composer's model picker and start a thread.

For each group on your account, N9 adds a **NOEXP · &lt;group&gt;** provider instance: Claude Code for Anthropic groups, Codex for OpenAI groups, and an [N9 Harness](./providers-n9.md) instance for every group, with the group's models already listed. N9 Harness is turned on in Labs for you.

## Sign in with an API key

If you already have an API key from your NOEXP console, you can paste it on the same card instead of entering your password. N9 lists the models that key can use and adds a **NOEXP · API key** provider: Claude Code when the key only offers Claude models, Codex when it offers GPT models, and N9 Harness in every case.

A pasted key sits next to the groups from a password sign-in; neither replaces the other. Pasting a different key later replaces the previous one. If NOEXP rejects the key, nothing is changed.

## Change the gateway address

The card is filled in with NOEXP's usual address, [ai.noexp.net](https://ai.noexp.net). If NOEXP gives you another address (for example a regional or backup gateway), edit it before signing in. The providers N9 sets up, the balance, and the model list all use the address you signed in with. Sign in again to switch back.

## Berserk

A [Berserk](./berserk.md) account sits on its own **Berserk account** card next to the NOEXP one. Its providers are named **Berserk · &lt;group&gt;** and are kept separate from NOEXP's, so you can use both accounts at once, and signing out of one leaves the other alone. Berserk works differently in a few ways: it has a single model group, rotates its key on every sign-in instead of reusing it, shows its balance as a plain number without spend or a low-balance warning, and opens its purchase page when a turn runs out of balance. See [Berserk](./berserk.md).

## Good to know

- **One key per group**: N9 creates one API key per group in your NOEXP console, named **N9 · &lt;group&gt;**, and reuses it each time you sign in. Deleting that key in the console breaks the matching instances until you sign in again.
- **Your password isn't stored**: N9 uses it once to fetch your groups and keys, then ends that NOEXP session. Only the group keys (and any key you pasted) are saved, in the provider instance settings of the environment you signed in on.
- **Per environment**: Sign-in configures the environment you are looking at. Sign in again on each host you want to use NOEXP from.
- **Models stay current**: While an N9 window or the app is open, N9 re-reads each group's model list as often as it checks provider health (see [Background activity](./diagnostics.md#background-activity-and-power)). New models appear in the picker and models NOEXP stops offering disappear; your hidden models and renamed entries are kept. New groups or a rotated key still need you to sign in again; your instance names and extra environment variables are kept.
- **Sign-out only turns instances off**: **Sign out of NOEXP** disables every NOEXP instance on that environment, including the one from a pasted key. It doesn't delete them or revoke the keys in your console; signing in again turns them back on.
- **Skipped groups**: Groups on a platform N9 can't drive, or whose models can't be listed, are left out.
- **Balance**: The **NOEXP account** card (and the **Usage providers** list under **Settings → Providers** on desktop and web) shows your wallet balance and what your N9 keys have spent this month (UTC). Below $2 the balance turns into a warning; **Top up** opens [ai.noexp.net](https://ai.noexp.net). Groups billed by subscription don't show a wallet balance. If NOEXP rejects a group's key, the desktop and web card says so; sign in again to replace it. Reading the balance needs permission to manage providers on that environment.
- **Your prompts go through NOEXP**: Requests from NOEXP instances are sent to NOEXP's gateway, which forwards them to the model provider.

## Billing and legal

Top-ups, usage charges, and refunds are handled by NOEXP, not by N9. See NOEXP's [Terms of Service](https://ai.noexp.net/legal/terms.html), [Privacy Policy](https://ai.noexp.net/legal/privacy.html), and [Refund Policy](https://ai.noexp.net/legal/refunds.html). For billing questions, contact [info@noexp.net](mailto:info@noexp.net).
