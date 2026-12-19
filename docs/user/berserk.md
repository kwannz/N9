# Berserk

Berserk is the recommended way to get models in N9 if you don't already have an agent subscription. It is a prepaid model gateway at [api.berserkapi.com](https://api.berserkapi.com): you top up once, sign in inside N9, and N9 sets up the matching providers for you. Your own Claude, Codex, and other subscriptions keep working next to it.

## Get started

1. Create an account and top up on the [Berserk website](https://api.berserkapi.com).
2. In N9, open **Settings → Providers** and sign in on the **Berserk account** card with your email and password. The same card is under **Settings → Providers** in the mobile app, and **Sign in to Berserk** in the bottom-left corner of the sidebar takes you there.
3. Start a new thread: it already uses `deepseek-v4.1-flash` through Berserk.

Berserk has a single model group, so N9 adds one **Berserk · DeepSeek** [N9 Harness](./providers-n9.md) instance with the gateway's models already listed. N9 Harness is turned on in Labs for you.

Signing in also makes a Berserk model the default for new threads, and for any role model you haven't picked yourself (such as the model used for [thread titles and commit messages](./text-generation.md)). Models you already chose are left alone.

## If password sign-in is blocked

While the Berserk website asks for a human check (captcha) at sign-in, password sign-in from N9 fails and the card says so instead of reporting a wrong password. Sign in through the browser instead: N9 opens Berserk's page, you sign in there, confirm the code N9 shows, and N9 finishes on its own. If Berserk is briefly unreachable while N9 waits, it keeps trying until the code expires. If browser sign-in isn't available, use an API key:

1. On the Berserk website, create an API key.
2. On the **Berserk account** card, switch to **API key**, paste the key, and sign in.

N9 lists the models that key can use and adds a **Berserk · API key** provider: Claude Code when the key only offers Claude models, Codex when it offers GPT models, and N9 Harness in every case. A pasted key sits next to the groups from a password sign-in; pasting a different key later replaces the previous one. If Berserk rejects the key, nothing is changed.

## Your account in the sidebar

Once you are signed in, the bottom-left corner of the sidebar shows your Berserk account with its balance as a single number. **Top up** opens [Berserk's purchase page](https://api.berserkapi.com/purchase); the same balance and **Top up** are on the **Berserk account** card in **Settings → Providers**.

## Out of balance

When Berserk answers a turn with HTTP 402 (not enough balance, including the reservation for a request without `max_tokens`, or an unpaid balance on the account), N9 opens the purchase page on the gateway address you signed in with once and the error banner keeps a **Top up** button. In the mobile app, a card above the composer does the same. Top up, then retry the turn.

## Custom models

The **Berserk account** card lists the model ids of each group. If Berserk offers a model that isn't listed yet, add its id to the group on the card and it appears in the model picker for that group's instances.

## Sign out

**Sign out of Berserk** (on the card or in the sidebar account menu) turns off every Berserk instance on that environment, including the one from a pasted key. It doesn't delete them or revoke the keys on the Berserk website; signing in again turns them back on.

## Good to know

- **NOEXP next to Berserk**: The [NOEXP](./noexp.md) card sits next to Berserk's; you can sign in to both at once, and signing out of one leaves the other alone.
- **Per environment**: Sign-in configures the environment you are looking at. Sign in again on each host you want to use Berserk from.
- **Your password isn't stored**: N9 uses it once to sign in, then signs the session out. With two-step verification on, N9 asks for the 6-digit code and signs in once more with it.
- **One key per device, rotated on every sign-in**: Berserk stores only a hash of each key and never shows it again, so each sign-in creates a fresh key named `N9 · <this computer's name>`, saves it, and only then deletes the older keys with that name. If your account is at Berserk's 50-key limit, N9 first deletes the oldest key with that name to make room. Keys you created yourself are never touched, so with 50 of your own keys sign-in fails until you delete one. The new key is kept only in N9's secret store, never in plain settings: if the secret store can't save it, sign-in fails, nothing is written, and the new key is revoked.
- **Gateway address**: The card is filled in with Berserk's usual address. If Berserk gives you another one, edit it before signing in.
- **Other tools**: Berserk speaks the OpenAI Chat Completions format, so you can also point OpenAI-compatible clients at `https://api.berserkapi.com/v1` with your key. It has no Anthropic Messages or OpenAI Responses endpoint.
- **Your prompts go through Berserk**: Requests from Berserk instances are sent to Berserk's gateway, which forwards them to the model provider.
- **Billing**: Top-ups, usage charges, and refunds are handled by Berserk, not by N9.
