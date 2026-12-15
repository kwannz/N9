export type LoopbackAuthorizationStage = "dev" | "nightly" | "latest";

declare const __T4CODE_BUILD_CHANNEL__: "nightly" | "latest" | undefined;

function resolveLoopbackAuthorizationStage(): LoopbackAuthorizationStage {
  return typeof __T4CODE_BUILD_CHANNEL__ === "undefined" ? "dev" : __T4CODE_BUILD_CHANNEL__;
}

const stageBrands = {
  dev: "N9 (Dev)",
  nightly: "N9 (Nightly)",
  latest: "N9",
} as const satisfies Record<LoopbackAuthorizationStage, string>;

export function renderLoopbackAuthorizationCompleteHtml(
  stage: LoopbackAuthorizationStage = resolveLoopbackAuthorizationStage(),
): string {
  const stageBrand = stageBrands[stage];

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>N9 Connect authorization complete</title>
    <style>
      :root {
        color-scheme: light dark;
        font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: #f3faf6;
        color: #102825;
      }
      * { box-sizing: border-box; }
      body {
        min-height: 100vh;
        margin: 0;
        display: grid;
        place-items: center;
        padding: 32px 16px;
        background:
          radial-gradient(48rem 22rem at 50% -8rem, rgba(0, 107, 80, 0.15), transparent),
          #f3faf6;
      }
      main {
        width: min(100%, 576px);
        overflow: hidden;
        border: 1px solid rgba(23, 25, 31, 0.1);
        border-radius: 20px;
        background: rgba(255, 255, 255, 0.94);
        box-shadow: 0 24px 64px rgba(16, 24, 40, 0.16);
      }
      .stage {
        position: relative;
        height: 96px;
        overflow: hidden;
        padding: 22px 24px;
        color: white;
      }
      .stage-latest {
        background:
          radial-gradient(circle at 76% 18%, rgba(160, 255, 206, 0.52), transparent 38%),
          linear-gradient(135deg, #006b50, #102825);
      }
      .stage-dev {
        background: linear-gradient(145deg, #006b50 0%, #104b3f 46%, #102825 100%);
      }
      .stage-dev::before {
        content: "";
        position: absolute;
        inset: 0;
        opacity: 0.42;
        background-image:
          linear-gradient(rgba(234, 246, 255, 0.25) 1px, transparent 1px),
          linear-gradient(90deg, rgba(234, 246, 255, 0.25) 1px, transparent 1px),
          linear-gradient(rgba(234, 246, 255, 0.12) 1px, transparent 1px),
          linear-gradient(90deg, rgba(234, 246, 255, 0.12) 1px, transparent 1px);
        background-size: 32px 32px, 32px 32px, 8px 8px, 8px 8px;
      }
      .stage-nightly {
        background:
          radial-gradient(22rem 8rem at 78% 18%, rgba(81, 101, 216, 0.42), transparent 58%),
          linear-gradient(145deg, #07152f 0%, #151443 52%, #32155b 100%);
      }
      .stage-nightly::before {
        content: "";
        position: absolute;
        inset: 0;
        opacity: 0.78;
        background-image:
          radial-gradient(circle at 12px 12px, rgba(228, 234, 255, 0.9) 0 1px, transparent 1.5px),
          radial-gradient(circle at 38px 28px, rgba(228, 234, 255, 0.58) 0 0.8px, transparent 1.3px),
          radial-gradient(circle at 58px 9px, rgba(200, 215, 255, 0.72) 0 0.9px, transparent 1.4px);
        background-size: 72px 48px, 96px 64px, 128px 56px;
      }
      .stage::after {
        content: "";
        position: absolute;
        inset: 0;
        background:
          radial-gradient(circle at 78% 20%, rgba(210, 255, 255, 0.36), transparent 34%),
          linear-gradient(to bottom, transparent 24%, rgba(16, 40, 37, 0.38));
      }
      .stage-content {
        position: relative;
        z-index: 1;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .brand {
        margin: 0;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.2em;
        text-transform: uppercase;
      }
      .brand { display: flex; align-items: center; gap: 8px; color: #a0ffce; }
      .content { padding: 30px 32px 34px; }
      .eyebrow {
        margin: 0 0 8px;
        color: #006b50;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.18em;
        text-transform: uppercase;
      }
      h1 { margin: 0; font-size: clamp(26px, 5vw, 34px); line-height: 1.12; letter-spacing: -0.035em; }
      .description { margin: 12px 0 0; color: #50665f; font-size: 15px; line-height: 1.6; }
      @media (prefers-color-scheme: dark) {
        :root { background: #101b1b; color: #f3faf6; }
        body { background: radial-gradient(48rem 22rem at 50% -8rem, rgba(0, 107, 80, 0.2), transparent), #101b1b; }
        main { border-color: rgba(255, 255, 255, 0.1); background: rgba(29, 48, 46, 0.96); }
        .eyebrow { color: #a0ffce; }
        .description { color: #b1c7bf; }
      }
    </style>
  </head>
  <body>
    <main>
      <header class="stage stage-${stage}" data-stage="${stage}">
        <div class="stage-content">
          <p class="brand"><svg width="30" height="30" viewBox="0 0 100 100" aria-hidden="true" fill="currentColor"><path fill-rule="evenodd" d="M8 14H20V21H28V28H72V21H80V14H92V36H95V76H82V85H18V76H5V36H8ZM21 45V67H79V45ZM31 50H41V62H31ZM59 50H69V62H59Z"/></svg>${stageBrand}</p>
        </div>
      </header>
      <section class="content">
        <p class="eyebrow">Browser authorization complete</p>
        <h1>You're connected</h1>
        <p class="description">Return to your terminal to finish setting up N9 Connect. You can close this window.</p>
      </section>
    </main>
  </body>
</html>`;
}
