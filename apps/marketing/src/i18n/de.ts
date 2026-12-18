import type { Messages } from "./en";

export const de: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9. Die Open-Source-Steuerzentrale für Coding-Agenten.",
    socialImageAlt:
      "N9: die Open-Source-Steuerzentrale für Coding-Agenten, mit Claude Code, Codex, OpenCode, Grok Build, Muse Code und Antigravity.",
    homeLabel: "Startseite von N9",
    docs: "Doku",
    download: "Download",
    faq: "FAQ",
    about: "Über uns",
    starsLabel: "N9 auf GitHub einen Stern geben, {stars} Sterne",
    githubStars: "{stars} GitHub-Sterne",
    language: "Sprache",
    iosApp: "iOS-App",
    androidApp: "Android-App",
    terms: "Nutzungsbedingungen",
    privacy: "Datenschutz",
    security: "Sicherheit",
  },
  home: {
    title: "N9 | Die Open-Source-Steuerzentrale für Coding-Agenten",
    description: "N9. Die Open-Source-Steuerzentrale für Coding-Agenten.",
    heroTitle: ["Die Open-Source-", "Steuerzentrale", "für Coding-Agenten."],
    heroSub:
      "Steuere Claude Code, Codex, Antigravity, OpenCode, Grok Build und Muse Code von einer Oberfläche aus. Nutze dein eigenes Abo oder melde dich bei Berserk an. Forke das ganze Ding.",
    downloadForMac: "Für macOS herunterladen",
    downloadForWindows: "Für Windows herunterladen",
    downloadForLinux: "Für Linux herunterladen",
    downloadForIos: "Für iOS herunterladen",
    downloadForAndroid: "Für Android herunterladen",
    sourceLink: "Klau unseren Code (legal)",
    alsoOnPhone: "Auch auf deinem Handy:",
    screenshotAlt: "N9 führt Subagenten von Claude, Codex, Muse und Gemini in einem Thread aus",
    endorsementsTitle: "Toleriert von über {users} Devs",
    endorsementsSub: "Ein paar haben sogar Nettes getwittert.",
    endorsementsLabel: "Stimmen von Entwicklern",
    readPost: "Beitrag von {handle} auf X lesen",
    harnessTitle: "Dein Abo oder Berserk",
    harnessBody:
      "Verbinde Claude Code, Codex, Antigravity, OpenCode, Grok Build oder Muse Code mit den Zugangsdaten, die du schon hast. Kein Abo? Melde dich in N9 bei Berserk an, und N9 richtet Claude Code, Codex und N9 Harness für dich ein.",
    noexpCta: "NOEXP auf ai.noexp.net aufladen",
    googleSignIn: "Google-Anmeldung",
    harnessPoints: [
      "Dein Abo oder Prepaid-Guthaben bei Berserk oder NOEXP.",
      "Modell mitten im Thread wechseln.",
      "Jede Woche neue Agenten.",
    ],
    gitVisualLabel:
      "Illustration des Git-Workflows in N9: Diff prüfen, Änderungen committen und pushen, Pull Request öffnen.",
    prReady: "Bereit",
    prCommits: "3 Commits",
    viewDiff: "Diff ansehen",
    openPullRequest: "Pull Request öffnen",
    commitPush: "Commit & Push",
    gitTitle: "Ein Klick für Commit, Push und PR.",
    gitBody:
      "Jeder Agenten-Thread schreibt in seinen eigenen Branch. Wenn alles passt, öffnet ein Klick den PR auf GitHub, mit generiertem Titel, Beschreibung und Changelog. Kein Terminal-Gefrickel nötig.",
    gitPoints: [
      "Automatisch generierte PR-Titel und -Beschreibungen",
      "Inline-Diff-Review vor dem Push",
      "Draft-PRs, gestapelte PRs, PRs nachbessern",
      "Funktioniert mit deinem bestehenden GitHub-Login",
    ],
    openTitle: "Wenn dir etwas nicht gefällt, forke es.",
    openPoints: [
      { lead: "Ändere die UI.", rest: "Gestalte jede Oberfläche nach deinem Geschmack." },
      { lead: "Füge einen Agenten hinzu.", rest: "Binde eigene Tools, Modelle und Abläufe ein." },
      {
        lead: "Veröffentliche deinen eigenen Build.",
        rest: "Hoste ihn selbst oder vertreibe ihn als deinen eigenen.",
      },
    ],
    stars: "{stars} Sterne",
    forkOnGithub: "Auf GitHub forken",
    browseSource: "Quellcode ansehen",
    ctaTitle: "Deine Agenten verdienen Besseres als ein Terminal.",
    ctaSub:
      "N9 ist kostenlos, Open Source und schnell. Installier es, verbinde die Agenten, für die du schon zahlst, und lass sie direkt loslegen.",
    otherPlatforms: "Andere Plattformen",
    stepsTitle: "Wie lege ich los?",
    stepsSub: "Drei Schritte vom Download bis zu deinem ersten Agenten-Thread.",
    steps: [
      {
        title: "N9 installieren",
        body: "Hol dir die Desktop-App oder baue aus dem Quellcode und starte die CLI.",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "Bei einem Agenten anmelden",
        body: "N9 steuert die Agenten, die schon auf deinem Rechner sind. Melde dich einmal bei einem davon an oder in Settings → Providers bei Berserk.",
        code: "claude auth login",
      },
      {
        title: "Projekt öffnen, Thread starten",
        body: "Wähle einen Ordner, einen Agenten und ein Modell, und beschreibe die Aufgabe.",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "Häufige Fragen",
    faqTeaserMore: "Zur ganzen FAQ",
  },
  download: {
    title: "N9 für macOS, Windows und Linux herunterladen | N9",
    description:
      "N9 ist ein persönlicher Build. Die Downloads verweisen auf die Desktop- und Mobilversionen des ursprünglichen Projekts.",
    breadcrumb: "Download",
    heading: "N9 herunterladen",
    channelLabel: "Release-Kanal",
    stable: "Stable",
    nightly: "Nightly",
    intelNote: "Mac mit Intel-Chip? {link}.",
    intelLink: "Lade den x64-Build herunter",
    armNote: "Auf ARM? Lade das {deb} oder {appimage} für arm64 herunter.",
    mobile: "Mobil",
    iphoneIpad: "iPhone & iPad",
    terminal: "Terminal",
    tryOnce: "Oder einmal ohne Installation ausprobieren:",
    allBuilds: "Alle Builds findest du auf der {link}",
    releasesPage: "GitHub-Releases-Seite",
    builtAgo: "Erstellt {age}",
    releasesFallback: "Releases",
  },
  faq: {
    title: "N9-FAQ: Einrichtung, Agenten, Preise und Datenschutz | N9",
    description:
      "Antworten zu N9: was es kostet, welche Coding-Agenten es unterstützt, ob dein Code deinen Rechner verlässt und wie du einen fehlenden Provider behebst.",
    breadcrumb: "FAQ",
    heading: "Häufig gestellte Fragen",
    intro: "Kurze Antworten. Die langen stehen in der Doku.",
    groups: [
      {
        title: "Die Grundlagen",
        items: [
          {
            q: "Was ist N9?",
            a: "Ein Desktop- und Web-Client für Coding-Agenten. Er steuert Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx und jeden ACP-Agenten über eine Oberfläche.",
          },
          {
            q: "Ist N9 selbst ein Agent?",
            a: "Nein. N9 führt kein Modell aus. Es braucht mindestens einen Agenten, der auf deinem Rechner installiert und angemeldet ist, und steuert diesen für dich.",
          },
          {
            q: "Was kostet N9?",
            a: "N9 selbst ist kostenlos. Du zahlst weiter deinen eigenen Agenten- oder Modellanbieter oder lädst ein Prepaid-Konto bei Berserk auf api.berserkapi.com:20898 auf (oder bei NOEXP auf ai.noexp.net).",
          },
          {
            q: "Warum N9 statt der eigenen App des Agenten?",
            a: "Alle Agenten sind an einem Ort, du kannst mitten im Thread das Modell wechseln, jeder Thread kann in seinem eigenen Git-Worktree arbeiten, und ein fertiger Thread wird mit einem Klick zum Pull Request.",
          },
        ],
      },
      {
        title: "Agenten und Konten",
        items: [
          {
            q: "Was ist Berserk?",
            a: "Der empfohlene Weg zu Modellen in N9: ein Prepaid-Modell-Gateway auf api.berserkapi.com:20898. Melde dich in Settings → Providers an, und N9 richtet für jede Gruppe deines Kontos Claude Code, Codex und N9 Harness ein und nutzt Berserk für neue Threads. Aufladungen und Abrechnung laufen über Berserk.",
          },
          {
            q: "Was ist NOEXP?",
            a: "Ein alternatives Prepaid-Modell-Gateway auf ai.noexp.net, das genauso funktioniert wie Berserk: Melde dich in Settings → Providers an, und N9 richtet für jede Gruppe Claude Code, Codex und N9 Harness ein. Aufladungen, Erstattungen und Datenschutz richten sich nach den Bedingungen von NOEXP auf ai.noexp.net/legal.",
          },
          {
            q: "Kann ich mein Claude-Code- oder Codex-Abo nutzen?",
            a: "Ja. Melde dich mit der CLI des Agenten an (zum Beispiel `claude auth login` oder `codex login`), und N9 erkennt es.",
          },
          {
            q: "Kann ich stattdessen einen API-Key oder OpenRouter nutzen?",
            a: "Ja. Füge in Settings → Providers eine weitere Provider-Instanz mit eigenen Umgebungsvariablen und eigenem Endpoint hinzu. Dein Abo-Setup bleibt, wie es ist.",
          },
          {
            q: "Unterstützt N9 lokale Modelle?",
            a: "Nein. N9 konzentriert sich auf führende Coding-Agenten.",
          },
          {
            q: "Warum wird mein Agent nicht angezeigt?",
            a: "Meist ist seine CLI nicht installiert, nicht angemeldet oder nicht im PATH des Rechners, auf dem N9 läuft. Melde dich dort zuerst an und setze Binary path in Settings → Providers, wenn du einen Versionsmanager nutzt.",
          },
        ],
      },
      {
        title: "Datenschutz und Daten",
        items: [
          {
            q: "Landet mein Code auf den Servern von N9?",
            a: "Nein. Code und Prompts gehen direkt von deinem Rechner zum gewählten Anbieter.",
          },
          {
            q: "Sammelt N9 Telemetriedaten?",
            a: "Dieser Build sendet keine Nutzungsereignisse, Absturzberichte oder Verbindungs-Traces.",
          },
        ],
      },
      {
        title: "Einrichtung und Plattformen",
        items: [
          {
            q: "Auf welchen Systemen läuft N9?",
            a: "macOS, Windows und Linux, als Desktop-App und als CLI. Unter Windows kannst du Agenten auch in WSL ausführen.",
          },
          {
            q: "Kann ich N9 von einem anderen Rechner aus nutzen?",
            a: "Ja. Führe `n9 up` auf dem Rechner aus, auf dem deine Agenten laufen, und verbinde dich über dein LAN oder Tailscale.",
          },
          {
            q: "Worktrees füllen meine Festplatte. Wie räume ich sie auf?",
            a: "Aktiviere die automatische Bereinigung oder klicke auf Delete now, unter Settings → Worktrees → Cleanup.",
          },
        ],
      },
    ],
    docsCta: "Immer noch nicht weiter? Die Doku erklärt jede Einstellung.",
    docsLink: "Zur Doku",
  },
  about: {
    title: "Über N9: ein Client für die Coding-Agenten, die du schon nutzt | N9",
    description:
      "N9 ist ein kostenloser Open-Source-Client für Claude Code, Codex und andere Coding-Agenten. Er läuft auf deinem Rechner und verkauft keine Tokens weiter.",
    breadcrumb: "Über uns",
    heading: "Über N9",
    lead: "N9 ist eine schnelle Oberfläche für die Coding-Agenten, für die du schon zahlst.",
    paragraphs: [
      "Jeder Coding-Agent bringt sein eigenes Terminal oder seine eigene App mit. Sobald du mehr als einen nutzt, jonglierst du mit Fenstern, verlierst zwischen ihnen den Kontext und wiederholst dieselben Git-Schritte von Hand.",
      "N9 bringt alle Agenten an einen Ort. Es läuft auf deinem eigenen Rechner, spricht mit den Agenten, bei denen du angemeldet bist, und lässt deine Abos und deinen Code, wo sie sind.",
    ],
    principlesTitle: "Woran wir festhalten",
    principles: [
      {
        lead: "Dein Abo bleibt deins.",
        rest: "N9 verkauft nie Tokens weiter und steht nie zwischen dir und deinem Anbieter.",
      },
      {
        lead: "Dein Code bleibt lokal.",
        rest: "Keine Telemetrie, kein gehostetes Relay in diesem Build.",
      },
      {
        lead: "Geschwindigkeit ist ein Feature.",
        rest: "Wir messen sie, und ein verlorener Frame gilt als Bug.",
      },
      { lead: "Der Code ist offen.", rest: "Wenn dir etwas nicht gefällt, ändere es." },
    ],
    contactTitle: "Kontakt",
    contactBody: "Fragen, Bugs und Ideen gehören in {link}.",
    contactLink: "den Issue-Tracker",
  },
};
