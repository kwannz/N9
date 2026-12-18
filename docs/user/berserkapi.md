# BerserkAPI

BerserkAPI is a prepaid model gateway billed in Chinese yuan (CNY). It serves `deepseek-v4.1-flash` over OpenAI-compatible endpoints (`/v1`) and an Anthropic-compatible endpoint (`/anthropic`). Sign in or create an account inside N9 and N9 sets up Claude Code, Codex and [N9 Harness](./providers-t4.md) for you, next to any other providers you already use (including [NOEXP](./noexp.md)).

## Get started

1. In N9, open **Settings → Providers** and find the **BerserkAPI account** card. The same card is on the [Welcome page](./welcome-page.md) and under **Settings → Providers** in the mobile app.
2. Sign in with your email and password (plus your two-factor code if your account uses one), or choose **Create an account**: enter your email and a new password, tap **Send code**, then enter the code from your inbox.
3. A new account starts with a balance of ¥0. N9 still sets everything up; click **Top up** on the card, then come back.
4. Pick a BerserkAPI model in the composer's model picker and start a thread.

N9 adds three provider instances named **BerserkAPI**: N9 Harness (Chat Completions) and Codex (Responses API) through the gateway's `/v1`, and Claude Code through its `/anthropic` endpoint. Their model list comes from the gateway (while your balance is ¥0 the gateway won't list models, so N9 uses `deepseek-v4.1-flash`). N9 Harness is turned on in Labs for you.

## Gateway address and certificate

The card starts at `https://api.berserkapi.com`. To use another gateway (for example a test gateway the operator gave you), click **Gateway** on the desktop or web card and enter its address before you sign in. After your first sign-in, the card shows and uses the address you last signed in to, even after you sign out; your email and password only ever go to the address shown on the card. Click **Gateway** again to change the address.

A test gateway may use a certificate from its own private certificate authority, so until you add it, signing in fails with "This host doesn't trust BerserkAPI's certificate". Get the authority's root certificate (PEM, `-----BEGIN CERTIFICATE-----`) from the BerserkAPI operator; on a test gateway run by Caddy the operator exports it with `docker compose exec caddy cat /data/caddy/pki/authorities/local/root.crt`. Click **Gateway** on the desktop or web card and paste it into **Gateway CA certificate** the first time you sign in. Paste the root, not the server's own certificate: N9 refuses a certificate that can't act as an authority. N9 adds it to the trusted certificates only for its own requests to BerserkAPI and inside the BerserkAPI instances; everything else keeps using your system's certificates, and certificate checks are never turned off. Later sign-ins on the same address keep the saved certificate, so you don't need to paste it again. The mobile app has no certificate field: it reuses the address and certificate saved on the host, so sign in once from the desktop or web app on that host first, or the mobile app says the host doesn't trust the certificate. Signing in to a different address stops trusting the old certificate.

## Good to know

- **One key named N9**: N9 reuses the active API key named **N9** in your BerserkAPI console, or creates one. Deleting or disabling it breaks the instances until you sign in again.
- **Your password isn't stored**: N9 uses it once to fetch or create the key, then ends that session. Only the key is saved, in the provider instance settings of the environment you signed in on.
- **Per environment**: Signing in configures the environment you are looking at. Sign in again on each host you want to use BerserkAPI from.
- **Sign-out only turns instances off**: **Sign out of BerserkAPI** disables the BerserkAPI instances. It doesn't delete them or revoke the key; signing in again turns them back on. Your instance names and extra environment variables are kept.
- **Balance in yuan**: The card (and **Usage providers** on desktop and web) shows your wallet balance and what the N9 key spent this month (Beijing time). Below ¥10 the balance turns into a warning; **Top up** opens the gateway's top-up page. Reading the balance needs permission to manage providers on that environment.
- **Bot checks**: N9 can't complete a captcha. While the gateway has one turned on (it checks every sign-in and every request for a sign-up code), signing in and signing up from N9 fail and the card says so; signing in on the gateway's website first doesn't help. In-app sign-in works again once the operator turns the captcha off.
- **Other refusals**: If the gateway refuses for another reason (for example a disabled account or a wrong sign-up code), the card shows the gateway's own message.
- **Your prompts go through BerserkAPI**: Requests from these instances are sent to the BerserkAPI gateway.
