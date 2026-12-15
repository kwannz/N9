# NOEXP

NOEXP is the recommended way to get models in N9 if you don't already have an agent subscription. It is a prepaid model gateway at [ai.noexp.net](https://ai.noexp.net): you top up once, sign in inside N9, and N9 sets up the matching providers for you. Your own Claude, Codex, and other subscriptions keep working next to it.

## Get started

1. Create an account and top up at [ai.noexp.net](https://ai.noexp.net).
2. In N9, open **Settings → Providers** and sign in on the **NOEXP account** card with your email or username and password (plus your two-factor code if your account uses one). The same card is on the [Welcome page](./welcome-page.md) and under **Settings → Providers** in the mobile app.
3. N9 lists the groups it set up. Pick a NOEXP model in the composer's model picker and start a thread.

For each group on your account, N9 adds a **NOEXP · &lt;group&gt;** provider instance: Claude Code for Anthropic groups, Codex for OpenAI groups, and an [N9 Harness](./providers-t4.md) instance for every group, with the group's models already listed. N9 Harness is turned on in Labs for you.

## Good to know

- **One key per group**: N9 creates one API key per group in your NOEXP console, named **N9 · &lt;group&gt;**, and reuses it each time you sign in. Deleting that key in the console breaks the matching instances until you sign in again.
- **Your password isn't stored**: N9 uses it once to fetch your groups and keys, then ends that NOEXP session. Only the group keys are saved, in the provider instance settings of the environment you signed in on.
- **Per environment**: Sign-in configures the environment you are looking at. Sign in again on each host you want to use NOEXP from.
- **Sign in again to refresh**: New groups, new models, or a rotated key show up after you sign in again. Your instance names and extra environment variables are kept.
- **Sign-out only turns instances off**: **Sign out of NOEXP** disables every NOEXP instance on that environment. It doesn't delete them or revoke the keys in your console; signing in again turns them back on.
- **Skipped groups**: Groups on a platform N9 can't drive, or whose models can't be listed, are left out.
- **Balance**: N9 shows your remaining NOEXP balance in the app. Top up at [ai.noexp.net](https://ai.noexp.net) when it runs low.
- **Your prompts go through NOEXP**: Requests from NOEXP instances are sent to NOEXP's gateway, which forwards them to the model provider.

## Billing and legal

Top-ups, usage charges, and refunds are handled by NOEXP, not by N9. See NOEXP's [Terms of Service](https://ai.noexp.net/legal/terms.html), [Privacy Policy](https://ai.noexp.net/legal/privacy.html), and [Refund Policy](https://ai.noexp.net/legal/refunds.html). For billing questions, contact [info@noexp.net](mailto:info@noexp.net).
