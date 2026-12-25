# Berserk

Berserk is the recommended way to get models in N9 if you don't already have an agent subscription. It is a prepaid model gateway at [platform.berserkapi.com](https://platform.berserkapi.com): you top up once, sign in inside N9, and N9 sets up the matching providers for you. Your own Claude, Codex, and other subscriptions keep working next to it.

## Get started

1. Create an API key and top up on the [Berserk website](https://platform.berserkapi.com).
2. In N9, open **Settings → Providers**, paste the key on the **Berserk account** card, and choose **Save**. You don't need to sign in, and the address is already filled in: `https://api.berserkapi.com/v1`. The same card is under **Settings → Providers** in the mobile app, where the button is **Use API key**.
3. Start a new thread: it already uses `deepseek-v4.1-flash` through Berserk.

Prefer an account? Switch the card to **Account** and choose **Sign in or sign up in the browser**: N9 opens Berserk's page, you sign in there and confirm the code N9 shows, and N9 finishes on its own.

Berserk has a single model group, so N9 adds one **Berserk · DeepSeek** [Claude Code](./providers-claude.md) instance with the gateway's models already listed. It sends requests to `https://api.berserkapi.com/anthropic`, uses `deepseek-v4.1-flash` for every model Claude Code picks on its own (including subagents), runs at **max** effort, and compacts at 786,432 tokens. To change effort or the compaction point, edit `CLAUDE_CODE_EFFORT_LEVEL` or `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the instance's environment variables; signing in again keeps your values. Claude Code comes with N9, so there is nothing else to install.

If you used Berserk with N9 Harness before, N9 turns that instance into a Claude Code one the first time it starts, with the same key, name, and models. Older threads stay readable; pick the new instance to continue one.

Signing in also makes a Berserk model the default for new threads, and for any role model you haven't picked yourself (such as the model used for [thread titles and commit messages](./text-generation.md)). Models you already chose are left alone.

## If password sign-in is blocked

While the Berserk website asks for a human check (captcha) at sign-in, password sign-in from N9 fails and the card says so instead of reporting a wrong password. Sign in through the browser instead: N9 opens Berserk's page, you sign in there, confirm the code N9 shows, and N9 finishes on its own. If Berserk is briefly unreachable while N9 waits, it keeps trying until the code expires. If browser sign-in isn't available, use an API key:

1. On the Berserk website, create an API key.
2. On the **Berserk account** card, switch to **API key**, paste the key, and choose **Save**.

N9 lists the models that key can use and adds a **Berserk · API key** provider, set up the same way as a sign-in. A pasted key sits next to the groups from a password sign-in; pasting a different key later replaces the previous one. If Berserk rejects the key, nothing is changed.

## Your account in the sidebar

Once you are signed in, the bottom-left corner of the sidebar shows your Berserk account with its balance as a single number. If the account owes Berserk money, the number is your balance minus that debt, so it reads below zero. **Top up** opens [Berserk's purchase page](https://platform.berserkapi.com/purchase); the same balance and **Top up** are on the **Berserk account** card in **Settings → Providers**.

## Out of balance

When Berserk answers a turn with HTTP 402 (not enough balance, including the reservation for a request without `max_tokens`, or an unpaid balance on the account), N9 opens the purchase page on the gateway address you signed in with once and the error banner keeps a **Top up** button. In the mobile app, a card above the composer does the same. Top up, then retry the turn.

When the 402 says the **API key's own quota** is used up, topping up doesn't help, so N9 doesn't open the purchase page. The banner (or the mobile card) says so instead and offers **Open API keys**, which opens the key page in the Berserk console: raise that key's quota or remove it, then retry the turn.

## Custom models

The **Berserk account** card lists the model ids of each group. If Berserk offers a model that isn't listed yet, add its id to a Berserk instance under **Settings → Providers → Models** (web and desktop). Ids you added on the card in an earlier version stay there until you remove them.

## Sign out

**Sign out of Berserk** (on the card or in the sidebar account menu) turns off every Berserk instance on that environment, including the one from a pasted key. It doesn't delete them, and the key N9 created on Berserk keeps working: N9 signs its Berserk session out right after sign-in, and Berserk only deletes keys for a signed-in session. After you sign out, N9 says so and offers **Open API keys**, where you can delete the `N9 · <this computer's name>` key yourself. Signing in again turns the instances back on.

## Good to know

- **NOEXP next to Berserk**: The [NOEXP](./noexp.md) card sits next to Berserk's; you can sign in to both at once, and signing out of one leaves the other alone.
- **Per environment**: Sign-in configures the environment you are looking at. Sign in again on each host you want to use Berserk from.
- **Your password isn't stored**: N9 uses it once to sign in, then signs the session out. With two-step verification on, N9 asks for the 6-digit code (or one of Berserk's one-time recovery codes) and signs in once more with it. **Forgot password?** on the card opens Berserk's reset page.
- **One key per device, rotated on every sign-in**: Berserk stores only a hash of each key and never shows it again, so each sign-in creates a fresh key named `N9 · <this computer's name>`, saves it, and only then deletes the older keys with that name. If your account is at Berserk's 50-key limit, N9 first deletes the oldest key with that name to make room. Keys you created yourself are never touched, so with 50 of your own keys sign-in fails until you delete one. The new key is kept only in N9's secret store, never in plain settings: if the secret store can't save it, sign-in fails, nothing is written, and the new key is revoked.
- **Gateway address**: The card is filled in with Berserk's usual address. If Berserk gives you another one, edit it before signing in. If you enter Berserk's API address (`https://api.berserkapi.com`), N9 signs you in on Berserk's site and sends model requests to the address you entered.
- **Other tools**: Berserk speaks the OpenAI Chat Completions format, so you can also point OpenAI-compatible clients at `https://api.berserkapi.com/v1` with your key. Berserk's [API documentation](https://api-docs.berserkapi.com) lists the other formats it accepts.
- **Your prompts go through Berserk**: Requests from Berserk instances are sent to Berserk's gateway, which forwards them to the model provider.
- **Billing**: Top-ups, usage charges, and refunds are handled by Berserk, not by N9.
