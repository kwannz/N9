import type { Messages } from "./en";

export const fr: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9. Le poste de pilotage open source pour agents de codage.",
    socialImageAlt:
      "N9 : le poste de pilotage open source pour agents de codage, avec Claude Code, Codex, OpenCode, Grok Build, Muse Code et Antigravity.",
    homeLabel: "Accueil N9",
    docs: "Docs",
    download: "Télécharger",
    faq: "FAQ",
    about: "À propos",
    starsLabel: "Mettre une étoile à N9 sur GitHub, {stars} étoiles",
    githubStars: "{stars} étoiles sur GitHub",
    language: "Langue",
    iosApp: "App iOS",
    androidApp: "App Android",
    terms: "Conditions",
    privacy: "Confidentialité",
    security: "Sécurité",
  },
  home: {
    title: "N9 | Le poste de pilotage open source pour agents de codage",
    description: "N9. Le poste de pilotage open source pour agents de codage.",
    heroTitle: ["Le poste de pilotage", "open source", "pour agents de codage."],
    heroSub:
      "Orchestrez Claude Code, Codex, Antigravity, OpenCode, Grok Build et Muse Code depuis une seule interface. Utilisez votre propre abonnement ou connectez-vous à Berserk. Forkez tout le projet.",
    downloadForMac: "Télécharger pour macOS",
    downloadForWindows: "Télécharger pour Windows",
    downloadForLinux: "Télécharger pour Linux",
    downloadForIos: "Télécharger pour iOS",
    downloadForAndroid: "Télécharger pour Android",
    sourceLink: "Volez notre code (légalement)",
    alsoOnPhone: "Aussi sur votre téléphone :",
    screenshotAlt: "N9 exécutant des sous-agents Claude, Codex, Muse et Gemini dans un même fil",
    endorsementsTitle: "Toléré par plus de {users} devs",
    endorsementsSub: "Certains en ont même dit du bien sur X.",
    endorsementsLabel: "Avis de développeurs",
    readPost: "Lire le post de {handle} sur X",
    harnessTitle: "Votre abonnement, ou Berserk",
    harnessBody:
      "Branchez Claude Code, Codex, Antigravity, OpenCode, Grok Build ou Muse Code avec les identifiants que vous avez déjà. Pas d'abonnement ? Connectez-vous à Berserk dans N9, qui configure Claude Code, Codex et N9 Harness pour vous.",
    noexpCta: "Rechargez NOEXP sur ai.noexp.net",
    googleSignIn: "Connexion Google",
    harnessPoints: [
      "Votre abonnement, ou du crédit Berserk ou NOEXP prépayé.",
      "Changez de modèle en cours de fil.",
      "De nouveaux agents chaque semaine.",
    ],
    gitVisualLabel:
      "Illustration du flux Git de N9 : relire un diff, commiter et pousser les modifications, puis ouvrir une pull request.",
    prReady: "Prête",
    prCommits: "3 commits",
    viewDiff: "Voir le diff",
    openPullRequest: "Ouvrir la pull request",
    commitPush: "Commit et push",
    gitTitle: "Un bouton pour commiter, pousser et ouvrir une PR.",
    gitBody:
      "Chaque fil d'agent écrit dans sa propre branche. Quand c'est bon, un bouton ouvre la PR sur GitHub avec un titre, une description et un changelog générés. Plus besoin de jongler dans le terminal.",
    gitPoints: [
      "Titres et descriptions de PR générés automatiquement",
      "Revue du diff intégrée avant de pousser",
      "PR en brouillon, empilées ou amendées",
      "Fonctionne avec votre authentification GitHub actuelle",
    ],
    openTitle: "Si quelque chose ne vous plaît pas, forkez-le.",
    openPoints: [
      { lead: "Changez l'interface.", rest: "Personnalisez chaque écran à votre goût." },
      { lead: "Ajoutez un agent.", rest: "Branchez vos propres outils, modèles et workflows." },
      {
        lead: "Publiez votre propre version.",
        rest: "Hébergez-la vous-même ou distribuez-la sous votre nom.",
      },
    ],
    stars: "{stars} étoiles",
    forkOnGithub: "Forker sur GitHub",
    browseSource: "Parcourir le code",
    ctaTitle: "Vos agents méritent mieux qu'un terminal.",
    ctaSub:
      "N9 est gratuit, open source et rapide. Installez-le, branchez l'outil auquel vous êtes déjà abonné et laissez vos agents se mettre au travail.",
    otherPlatforms: "Autres plateformes",
    stepsTitle: "Comment démarrer ?",
    stepsSub: "Trois étapes entre le téléchargement et votre premier fil d'agent.",
    steps: [
      {
        title: "Installez N9",
        body: "Récupérez l'app de bureau, ou compilez depuis les sources et lancez la CLI.",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "Connectez-vous à un agent",
        body: "N9 pilote les agents déjà présents sur votre machine. Connectez-vous une fois à l'un d'eux, ou à Berserk dans Settings → Providers.",
        code: "claude auth login",
      },
      {
        title: "Ouvrez un projet, lancez un fil",
        body: "Choisissez un dossier, un agent et un modèle, puis décrivez la tâche.",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "Questions fréquentes",
    faqTeaserMore: "Lire toute la FAQ",
  },
  download: {
    title: "Télécharger N9 pour macOS, Windows et Linux | N9",
    description:
      "N9 est une version personnelle. Les liens de téléchargement renvoient aux versions pour ordinateur et mobile du projet d’origine.",
    breadcrumb: "Télécharger",
    heading: "Télécharger N9",
    channelLabel: "Canal de publication",
    stable: "Stable",
    nightly: "Nightly",
    intelNote: "Sur un Mac Intel ? {link}.",
    intelLink: "Téléchargez la version x64",
    armNote: "Sur ARM ? Téléchargez le {deb} ou l'{appimage} arm64.",
    mobile: "Mobile",
    iphoneIpad: "iPhone et iPad",
    terminal: "Terminal",
    tryOnce: "Ou essayez-le sans rien installer :",
    allBuilds: "Toutes les versions sont sur la {link}",
    releasesPage: "page des releases GitHub",
    builtAgo: "Compilé {age}",
    releasesFallback: "Versions",
  },
  faq: {
    title: "FAQ N9 : installation, agents, prix et confidentialité | N9",
    description:
      "Réponses sur N9 : ce qu'il coûte, quels agents de codage il prend en charge, si votre code quitte votre machine et comment corriger un fournisseur manquant.",
    breadcrumb: "FAQ",
    heading: "Questions fréquentes",
    intro: "Des réponses courtes. Les docs ont les longues.",
    groups: [
      {
        title: "Les bases",
        items: [
          {
            q: "Qu'est-ce que N9 ?",
            a: "Un client de bureau et web pour agents de codage. Il pilote Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx et tout agent ACP depuis une seule interface.",
          },
          {
            q: "N9 est-il lui-même un agent ?",
            a: "Non. N9 n'exécute aucun modèle. Il faut au moins un agent installé et connecté sur votre machine, et N9 le pilote pour vous.",
          },
          {
            q: "Combien coûte N9 ?",
            a: "N9 est gratuit. Continuez à payer votre propre fournisseur d'agent ou de modèle, ou rechargez un compte Berserk prépayé sur api.berserkapi.com:20898 (ou NOEXP sur ai.noexp.net).",
          },
          {
            q: "Pourquoi utiliser N9 plutôt que l'app de l'agent ?",
            a: "Tous les agents sont au même endroit, vous pouvez changer de modèle en cours de fil, chaque fil peut travailler dans son propre worktree Git, et un fil terminé devient une pull request en un clic.",
          },
        ],
      },
      {
        title: "Agents et comptes",
        items: [
          {
            q: "Qu'est-ce que Berserk ?",
            a: "La façon recommandée d'accéder aux modèles dans N9 : une passerelle de modèles prépayée sur api.berserkapi.com:20898. Connectez-vous dans Settings → Providers et N9 configure Claude Code, Codex et N9 Harness pour chaque groupe de votre compte, puis utilise Berserk pour les nouveaux fils. Les recharges et la facturation sont gérées par Berserk.",
          },
          {
            q: "Qu'est-ce que NOEXP ?",
            a: "Une autre passerelle de modèles prépayée, sur ai.noexp.net, qui fonctionne comme Berserk : connectez-vous dans Settings → Providers et N9 configure Claude Code, Codex et N9 Harness pour chaque groupe. Recharges, remboursements et confidentialité suivent les conditions de NOEXP sur ai.noexp.net/legal.",
          },
          {
            q: "Puis-je utiliser mon abonnement Claude Code ou Codex ?",
            a: "Oui. Connectez-vous avec la CLI de l'agent (par exemple `claude auth login` ou `codex login`) et N9 le détecte.",
          },
          {
            q: "Puis-je utiliser une clé API ou OpenRouter à la place ?",
            a: "Oui. Ajoutez une autre instance de fournisseur dans Settings → Providers avec ses propres variables d'environnement et son endpoint. Votre configuration par abonnement reste inchangée.",
          },
          {
            q: "N9 prend-il en charge les modèles locaux ?",
            a: "Non. N9 se concentre sur les agents de codage de pointe.",
          },
          {
            q: "Pourquoi mon agent n'apparaît-il pas ?",
            a: "En général, sa CLI n'est pas installée, pas connectée ou absente du PATH de la machine qui exécute N9. Connectez-vous d'abord sur cette machine, et renseignez Binary path dans Settings → Providers si vous utilisez un gestionnaire de versions.",
          },
        ],
      },
      {
        title: "Confidentialité et données",
        items: [
          {
            q: "Mon code passe-t-il par les serveurs de N9 ?",
            a: "Non. Le code et les prompts vont directement de votre machine au fournisseur choisi.",
          },
          {
            q: "N9 collecte-t-il de la télémétrie ?",
            a: "Cette version n'envoie aucun événement d'usage, rapport de plantage ni trace de connexion.",
          },
        ],
      },
      {
        title: "Installation et plateformes",
        items: [
          {
            q: "Sur quels systèmes N9 fonctionne-t-il ?",
            a: "macOS, Windows et Linux, en app de bureau et en CLI. Sous Windows, vous pouvez aussi exécuter les agents dans WSL.",
          },
          {
            q: "Puis-je utiliser N9 depuis une autre machine ?",
            a: "Oui. Lancez `n9 up` sur la machine qui exécute vos agents et connectez-vous via votre réseau local ou Tailscale.",
          },
          {
            q: "Les worktrees remplissent mon disque. Comment les nettoyer ?",
            a: "Activez le nettoyage automatique, ou cliquez sur Delete now, dans Settings → Worktrees → Cleanup.",
          },
        ],
      },
    ],
    docsCta: "Toujours bloqué ? Les docs couvrent chaque réglage.",
    docsLink: "Ouvrir les docs",
  },
  about: {
    title: "À propos de N9 : un client pour les agents de codage que vous utilisez déjà | N9",
    description:
      "N9 est un client gratuit et open source pour Claude Code, Codex et d'autres agents de codage. Il tourne sur votre machine et ne revend pas de tokens.",
    breadcrumb: "À propos",
    heading: "À propos de N9",
    lead: "N9 est une interface rapide unique pour les agents de codage que vous payez déjà.",
    paragraphs: [
      "Chaque agent de codage a son propre terminal ou sa propre app. Dès que vous en utilisez plusieurs, vous jonglez entre les fenêtres, perdez le contexte de l'un à l'autre et répétez les mêmes étapes Git à la main.",
      "N9 réunit tous les agents au même endroit. Il tourne sur votre propre machine, parle aux agents auxquels vous êtes connecté et laisse vos abonnements et votre code là où ils sont.",
    ],
    principlesTitle: "Nos principes",
    principles: [
      {
        lead: "Votre abonnement reste le vôtre.",
        rest: "N9 ne revend jamais de tokens et ne s'interpose pas entre vous et votre fournisseur.",
      },
      {
        lead: "Votre code reste local.",
        rest: "Ni télémétrie ni relais hébergé dans cette version.",
      },
      {
        lead: "La vitesse est une fonctionnalité.",
        rest: "Nous la mesurons, et une image perdue compte comme un bug.",
      },
      { lead: "Le code est ouvert.", rest: "Si quelque chose ne vous plaît pas, changez-le." },
    ],
    contactTitle: "Contact",
    contactBody: "Questions, bugs et idées : rendez-vous sur {link}.",
    contactLink: "le suivi des issues",
  },
};
