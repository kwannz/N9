// Source strings. Every other locale must provide the same shape (see `Messages`).
// `{name}` placeholders are filled at render time and must survive translation.
export const en = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9. The open-source control plane for coding agents.",
    socialImageAlt:
      "N9: the open-source control plane for coding agents, with Claude Code, Codex, OpenCode, Grok Build, Muse Code and Antigravity.",
    homeLabel: "N9 home",
    docs: "Docs",
    download: "Download",
    faq: "FAQ",
    about: "About",
    starsLabel: "Star N9 on GitHub, {stars} stars",
    githubStars: "{stars} GitHub stars",
    language: "Language",
    iosApp: "iOS app",
    androidApp: "Android app",
    terms: "Terms",
    privacy: "Privacy",
    security: "Security",
  },
  home: {
    title: "N9 | The open-source control plane for coding agents",
    description: "N9. The open-source control plane for coding agents.",
    heroTitle: ["The open-source", "control plane", "for coding agents."],
    heroSub:
      "Orchestrate Claude Code, Codex, Antigravity, OpenCode, Grok Build, and Muse Code from one surface. Bring your own subscription or sign in to Berserk. Fork the whole thing.",
    downloadForMac: "Download for macOS",
    downloadForWindows: "Download for Windows",
    downloadForLinux: "Download for Linux",
    downloadForIos: "Download for iOS",
    downloadForAndroid: "Download for Android",
    sourceLink: "Steal our code (legally)",
    alsoOnPhone: "Also on your phone:",
    screenshotAlt: "N9 running Claude, Codex, Muse, and Gemini subagents in one thread",
    endorsementsTitle: "Tolerated by over {users} devs",
    endorsementsSub: "Some of them even tweeted about it.",
    endorsementsLabel: "Developer endorsements",
    readPost: "Read {handle}'s post on X",
    harnessTitle: "Your sub, or Berserk",
    harnessBody:
      "Plug in Claude Code, Codex, Antigravity, OpenCode, Grok Build, or Muse Code with the credentials you already have. No subscription? Sign in to Berserk inside N9 and it sets up Claude Code, Codex, and N9 Harness for you.",
    noexpCta: "Top up NOEXP at ai.noexp.net",
    googleSignIn: "Google sign-in",
    harnessPoints: [
      "Your plan, or prepaid Berserk or NOEXP credit.",
      "Switch models mid-thread.",
      "More harnesses shipping weekly.",
    ],
    gitVisualLabel:
      "Illustration of the N9 Git workflow: review a diff, commit and push changes, and open a pull request.",
    prReady: "Ready",
    prCommits: "3 commits",
    viewDiff: "View diff",
    openPullRequest: "Open pull request",
    commitPush: "Commit & push",
    gitTitle: "One button to commit, push, and make a PR.",
    gitBody:
      "Every agent thread writes to its own branch. When it's good, one button opens the PR on GitHub with a generated title, body and changelog. No terminal dance required.",
    gitPoints: [
      "Auto-generated PR titles & bodies",
      "Inline diff review before you push",
      "Draft PRs, stack PRs, amend PRs",
      "Works with your existing GitHub auth",
    ],
    openTitle: "If you don't like something, fork it.",
    openPoints: [
      { lead: "Change the UI.", rest: "Restyle every surface to match your taste." },
      { lead: "Add an agent.", rest: "Wire in your own tools, models, and flows." },
      { lead: "Ship your own build.", rest: "Self-host it or distribute it as your own." },
    ],
    stars: "{stars} stars",
    forkOnGithub: "Fork on GitHub",
    browseSource: "Browse source",
    ctaTitle: "Your agents deserve better than a terminal.",
    ctaSub:
      "N9 is free, open source and fast. Install it, plug in the harness you already pay for, and let your agents get to work.",
    otherPlatforms: "Other platforms",
    stepsTitle: "How do I get started?",
    stepsSub: "Three steps from download to your first agent thread.",
    steps: [
      {
        title: "Install N9",
        body: "Get the desktop app, or build from source and run the CLI.",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "Sign in to one agent",
        body: "N9 drives the agents already on your machine. Sign in to any of them once, or sign in to Berserk in Settings → Providers.",
        code: "claude auth login",
      },
      {
        title: "Open a project, start a thread",
        body: "Pick a folder, choose an agent and model, and describe the task.",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "Common questions",
    faqTeaserMore: "Read the full FAQ",
  },
  download: {
    title: "Download N9 for macOS, Windows, and Linux | N9",
    description:
      "N9 is a personal build. Download links point to upstream desktop and mobile releases.",
    breadcrumb: "Download",
    heading: "Download N9",
    channelLabel: "Release channel",
    stable: "Stable",
    nightly: "Nightly",
    intelNote: "On an Intel Mac? {link}.",
    intelLink: "Download the x64 build",
    armNote: "On ARM? Download the arm64 {deb} or {appimage}.",
    mobile: "Mobile",
    iphoneIpad: "iPhone & iPad",
    terminal: "Terminal",
    tryOnce: "Or try it once without installing:",
    allBuilds: "All builds are on the {link}",
    releasesPage: "GitHub releases page",
    builtAgo: "Built {age}",
    releasesFallback: "Releases",
  },
  faq: {
    title: "N9 FAQ: setup, agents, pricing, and privacy | N9",
    description:
      "Answers about N9: what it costs, which coding agents it supports, whether your code leaves your machine, and how to fix a missing provider.",
    breadcrumb: "FAQ",
    heading: "Frequently asked questions",
    intro: "Short answers. The docs have the long ones.",
    groups: [
      {
        title: "The basics",
        items: [
          {
            q: "What is N9?",
            a: "A desktop and web client for coding agents. It drives Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any ACP agent through one interface.",
          },
          {
            q: "Is N9 an agent itself?",
            a: "No. N9 does not run a model. It needs at least one agent installed and signed in on your machine, and it controls that agent for you.",
          },
          {
            q: "How much does N9 cost?",
            a: "N9 itself is free. Keep paying your own agent or model provider, or top up a prepaid Berserk account at api.berserkapi.com:20898 (or NOEXP at ai.noexp.net).",
          },
          {
            q: "Why use N9 instead of the agent's own app?",
            a: "Every agent sits in one place, you can switch models mid-thread, each thread can work in its own Git worktree, and a finished thread becomes a pull request with one button.",
          },
        ],
      },
      {
        title: "Agents and accounts",
        items: [
          {
            q: "What is Berserk?",
            a: "The recommended way to get models in N9: a prepaid model gateway at api.berserkapi.com:20898. Sign in under Settings → Providers and N9 sets up Claude Code, Codex, and N9 Harness for each group on your account and uses Berserk for new threads. Top-ups and billing are handled by Berserk.",
          },
          {
            q: "What is NOEXP?",
            a: "An alternative prepaid model gateway at ai.noexp.net that works the same way as Berserk: sign in under Settings → Providers and N9 sets up Claude Code, Codex, and N9 Harness for each group. Top-ups, refunds, and privacy follow NOEXP's terms at ai.noexp.net/legal.",
          },
          {
            q: "Can I use my Claude Code or Codex subscription?",
            a: "Yes. Sign in with the agent's own CLI (for example `claude auth login` or `codex login`) and N9 picks it up.",
          },
          {
            q: "Can I use an API key or OpenRouter instead?",
            a: "Yes. Add another provider instance in Settings → Providers with its own environment variables and endpoint. Your subscription setup stays as it is.",
          },
          {
            q: "Does N9 support local models?",
            a: "No. N9 focuses on frontier coding agents.",
          },
          {
            q: "Why is my agent not showing up?",
            a: "Usually its CLI is not installed, not signed in, or not on the PATH of the machine running N9. Sign in there first, and set Binary path in Settings → Providers if you use a version manager.",
          },
        ],
      },
      {
        title: "Privacy and data",
        items: [
          {
            q: "Does my code go to N9's servers?",
            a: "No. Code and prompts go straight from your machine to the provider you chose.",
          },
          {
            q: "Does N9 collect telemetry?",
            a: "This build sends no product usage events, crash reports, or connection traces.",
          },
        ],
      },
      {
        title: "Setup and platforms",
        items: [
          {
            q: "Which systems does N9 run on?",
            a: "macOS, Windows, and Linux, as a desktop app and a CLI. On Windows you can also run agents inside WSL.",
          },
          {
            q: "Can I use N9 from another machine?",
            a: "Yes. Run `n9 up` on the machine that runs your agents and connect over your LAN or Tailscale.",
          },
          {
            q: "Worktrees are filling my disk. How do I clean them up?",
            a: "Turn on automatic cleanup, or press Delete now, in Settings → Worktrees → Cleanup.",
          },
        ],
      },
    ],
    docsCta: "Still stuck? The docs cover every setting.",
    docsLink: "Open the docs",
  },
  about: {
    title: "About N9: a client for the coding agents you already use | N9",
    description:
      "N9 is a free, open-source client for Claude Code, Codex, and other coding agents. It runs on your machine and does not resell tokens.",
    breadcrumb: "About",
    heading: "About N9",
    lead: "N9 is one fast interface for the coding agents you already pay for.",
    paragraphs: [
      "Each coding agent ships its own terminal or app. Once you use more than one, you juggle windows, lose context between them, and repeat the same Git steps by hand.",
      "N9 puts every agent in one place. It runs on your own machine, talks to the agents you have signed in to, and leaves your subscriptions and your code where they are.",
    ],
    principlesTitle: "What we hold to",
    principles: [
      {
        lead: "Your subscription stays yours.",
        rest: "N9 never resells tokens or sits between you and your provider.",
      },
      { lead: "Your code stays local.", rest: "No telemetry, no hosted relay in this build." },
      { lead: "Speed is a feature.", rest: "We measure it, and a dropped frame counts as a bug." },
      { lead: "The source is open.", rest: "If you don't like something, change it." },
    ],
    contactTitle: "Contact",
    contactBody: "Questions, bugs, and ideas go to {link}.",
    contactLink: "the issue tracker",
  },
};

type Widen<T> = T extends string
  ? string
  : T extends ReadonlyArray<infer Item>
    ? ReadonlyArray<Widen<Item>>
    : { readonly [Key in keyof T]: Widen<T[Key]> };

export type Messages = Widen<typeof en>;
