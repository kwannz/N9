# Berserk

Berserk is the recommended way to get models in N9 if you don't already have an agent subscription. It is a prepaid model gateway at [api.berserkapi.com:20898](https://api.berserkapi.com:20898): you top up once, sign in inside N9, and N9 sets up the matching providers for you. Your own Claude, Codex, and other subscriptions keep working next to it.

## Get started

1. Create an account and top up on the [Berserk website](https://api.berserkapi.com:20898).
2. In N9, open **Settings → Providers** and sign in on the **Berserk account** card with your email and password. The same card is under **Settings → Providers** in the mobile app, and **Sign in to Berserk** in the bottom-left corner of the sidebar takes you there.
3. N9 lists the groups it set up. Start a new thread: it already uses a Berserk model.

For each group on your account, N9 adds a **Berserk · &lt;group&gt;** provider instance: Claude Code for Anthropic groups, Codex for OpenAI groups, and an [N9 Harness](./providers-n9.md) instance for every group, with the group's models already listed. N9 Harness is turned on in Labs for you.

Signing in also makes a Berserk model the default for new threads, and for any role model you haven't picked yourself (such as the model used for [thread titles and commit messages](./text-generation.md)). Models you already chose are left alone.

## If password sign-in is blocked

While the Berserk website asks for a captcha at sign-in, signing in with your password from N9 may fail. Use an API key instead:

1. On the Berserk website, create an API key.
2. On the **Berserk account** card, switch to **API key**, paste the key, and sign in.

N9 lists the models that key can use and adds a **Berserk · API key** provider: Claude Code when the key only offers Claude models, Codex when it offers GPT models, and N9 Harness in every case. A pasted key sits next to the groups from a password sign-in; pasting a different key later replaces the previous one. If Berserk rejects the key, nothing is changed.

## Your account in the sidebar

Once you are signed in, the bottom-left corner of the sidebar shows your Berserk account with its balance in ¥ and what you have spent today and this month. When the balance runs low it turns into a warning. **Top up** opens [Berserk's top-up page](https://api.berserkapi.com:20898/orders); the same account details and **Top up** are on the **Berserk account** card in **Settings → Providers**.

## Custom models

The **Berserk account** card lists the model ids of each group. If Berserk offers a model that isn't listed yet, add its id to the group on the card and it appears in the model picker for that group's instances.

## Sign out

**Sign out of Berserk** (on the card or in the sidebar account menu) turns off every Berserk instance on that environment, including the one from a pasted key. It doesn't delete them or revoke the keys on the Berserk website; signing in again turns them back on. Signing out of Berserk leaves a [NOEXP](./noexp.md) account, if you use one, untouched.

## Good to know

- **Per environment**: Sign-in configures the environment you are looking at. Sign in again on each host you want to use Berserk from.
- **Your password isn't stored**: N9 uses it once to fetch your groups and keys. Only the group keys (and any key you pasted) are saved, in the provider instance settings of the environment you signed in on.
- **Gateway address**: The card is filled in with Berserk's usual address. If Berserk gives you another one, edit it before signing in.
- **Other tools**: Berserk speaks the usual API formats, so you can also point other tools at it with your key: `https://api.berserkapi.com:20898` for Claude Code and other Anthropic-compatible clients, and `https://api.berserkapi.com:20898/v1` for Codex and OpenAI-compatible clients.
- **Your prompts go through Berserk**: Requests from Berserk instances are sent to Berserk's gateway, which forwards them to the model provider.
- **Billing**: Top-ups, usage charges, and refunds are handled by Berserk, not by N9.
