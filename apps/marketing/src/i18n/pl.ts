// Polish. Same shape as `en` (see `Messages`). `{name}` placeholders survive translation.
import type { Messages } from "./en";

export const pl: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    socialImageAlt:
      "N9: open source'owa płaszczyzna sterowania dla agentów kodujących, z Claude Code, Codex, OpenCode, Grok Build, Muse Code i Antigravity.",
    homeLabel: "Strona główna N9",
    docs: "Dokumentacja",
    download: "Pobierz",
    faq: "FAQ",
    about: "O nas",
    starsLabel: "Oznacz N9 gwiazdką na GitHubie, {stars} gwiazdek",
    githubStars: "{stars} gwiazdek na GitHubie",
    language: "Język",
    iosApp: "Aplikacja na iOS",
    androidApp: "Aplikacja na Androida",
    terms: "Warunki",
    privacy: "Prywatność",
    security: "Bezpieczeństwo",
  },
  home: {
    title: "N9 | Open source'owa płaszczyzna sterowania dla agentów kodujących",
    description: "N9. Open source'owa płaszczyzna sterowania dla agentów kodujących.",
    heroTitle: ["Open source'owa", "płaszczyzna sterowania", "dla agentów kodujących."],
    heroSub:
      "Orkiestruj Claude Code, Codex, Antigravity, OpenCode, Grok Build i Muse Code z jednego miejsca. Używaj własnej subskrypcji albo zaloguj się do Berserk. Sforkuj całość.",
    downloadForMac: "Pobierz na macOS",
    downloadForWindows: "Pobierz na Windows",
    downloadForLinux: "Pobierz na Linuksa",
    downloadForIos: "Pobierz na iOS",
    downloadForAndroid: "Pobierz na Androida",
    sourceLink: "Ukradnij nasz kod (legalnie)",
    alsoOnPhone: "Dostępne też na telefonie:",
    screenshotAlt: "N9 uruchamiający subagenty Claude, Codex, Muse i Gemini w jednym wątku",
    endorsementsTitle: "Tolerowany przez ponad {users} programistów",
    endorsementsSub: "Niektórzy nawet tweetowali o tym.",
    endorsementsLabel: "Opinie programistów",
    readPost: "Przeczytaj post {handle} na X",
    harnessTitle: "Twoja subskrypcja albo Berserk",
    harnessBody:
      "Podłącz Claude Code, Codex, Antigravity, OpenCode, Grok Build lub Muse Code z danymi uwierzytelniającymi, które już masz. Nie masz subskrypcji? Zaloguj się do Berserk w N9, a N9 skonfiguruje za Ciebie Claude Code, Codex i N9 Harness.",
    noexpCta: "Doładuj NOEXP na ai.noexp.net",
    googleSignIn: "Logowanie Google",
    harnessPoints: [
      "Twój plan albo przedpłacone środki Berserk lub NOEXP.",
      "Zmieniaj modele w trakcie wątku.",
      "Kolejne harnessy wypuszczamy co tydzień.",
    ],
    gitVisualLabel:
      "Ilustracja przepływu Git w N9: przegląd diffa, commit i push zmian oraz otwarcie pull requesta.",
    prReady: "Gotowy",
    prCommits: "3 commity",
    viewDiff: "Zobacz diff",
    openPullRequest: "Otwórz pull request",
    commitPush: "Commit i push",
    gitTitle: "Jeden przycisk: commit, push i PR.",
    gitBody:
      "Każdy wątek agenta pisze na własnej gałęzi. Gdy wszystko wygląda dobrze, jeden przycisk otwiera PR na GitHubie z wygenerowanym tytułem, opisem i listą zmian. Bez tańczenia w terminalu.",
    gitPoints: [
      "Automatycznie generowane tytuły i opisy PR",
      "Przegląd diffa przed pushem",
      "Draft PR, stack PR, amend PR",
      "Działa z Twoim istniejącym logowaniem do GitHuba",
    ],
    openTitle: "Nie podoba Ci się coś? Sforkuj to.",
    openPoints: [
      { lead: "Zmień interfejs.", rest: "Przystosuj każdy ekran do własnego gustu." },
      { lead: "Dodaj agenta.", rest: "Podłącz własne narzędzia, modele i przepływy." },
      {
        lead: "Wydaj własną wersję.",
        rest: "Hostuj samodzielnie albo dystrybuuj jako swój produkt.",
      },
    ],
    stars: "{stars} gwiazdek",
    forkOnGithub: "Forkuj na GitHubie",
    browseSource: "Przeglądaj kod źródłowy",
    ctaTitle: "Twoi agenci zasługują na coś lepszego niż terminal.",
    ctaSub:
      "N9 jest darmowy, open source i szybki. Zainstaluj go, podłącz harness, za który już płacisz, i pozwól agentom zabrać się do pracy.",
    otherPlatforms: "Inne platformy",
    stepsTitle: "Jak zacząć?",
    stepsSub: "Trzy kroki od pobrania do pierwszego wątku agenta.",
    steps: [
      {
        title: "Zainstaluj N9",
        body: "Pobierz aplikację desktopową albo zbuduj ze źródeł i uruchom CLI.",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "Zaloguj się do jednego agenta",
        body: "N9 steruje agentami, które już masz na swojej maszynie. Zaloguj się do dowolnego z nich raz albo do Berserk w Settings → Providers.",
        code: "claude auth login",
      },
      {
        title: "Otwórz projekt, zacznij wątek",
        body: "Wybierz folder, agenta i model, a potem opisz zadanie.",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "Częste pytania",
    faqTeaserMore: "Przeczytaj pełne FAQ",
  },
  download: {
    title: "Pobierz N9 na macOS, Windows i Linux | N9",
    description:
      "N9 to osobista kompilacja. Linki prowadzą do wydań oryginalnego projektu na komputery i urządzenia mobilne.",
    breadcrumb: "Pobierz",
    heading: "Pobierz N9",
    channelLabel: "Kanał wydań",
    stable: "Stabilna",
    nightly: "Nightly",
    intelNote: "Masz Maca z Intelem? {link}.",
    intelLink: "Pobierz wersję x64",
    armNote: "Masz ARM? Pobierz arm64: {deb} lub {appimage}.",
    mobile: "Mobile",
    iphoneIpad: "iPhone i iPad",
    terminal: "Terminal",
    tryOnce: "Albo wypróbuj bez instalacji:",
    allBuilds: "Wszystkie wersje znajdziesz na: {link}",
    releasesPage: "stronie wydań na GitHubie",
    builtAgo: "Zbudowano {age}",
    releasesFallback: "Wydania",
  },
  faq: {
    title: "FAQ N9: konfiguracja, agenci, cennik i prywatność | N9",
    description:
      "Odpowiedzi o N9: ile kosztuje, jakich agentów kodujących obsługuje, czy Twój kod opuszcza Twoją maszynę i co zrobić, gdy brakuje providera.",
    breadcrumb: "FAQ",
    heading: "Najczęściej zadawane pytania",
    intro: "Krótkie odpowiedzi. Długie są w dokumentacji.",
    groups: [
      {
        title: "Podstawy",
        items: [
          {
            q: "Czym jest N9?",
            a: "Klientem desktopowym i webowym dla agentów kodujących. Steruje Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx i dowolnym agentem ACP przez jeden interfejs.",
          },
          {
            q: "Czy N9 sam jest agentem?",
            a: "Nie. N9 nie uruchamia żadnego modelu. Potrzebuje co najmniej jednego agenta zainstalowanego i zalogowanego na Twojej maszynie, i to nim steruje za Ciebie.",
          },
          {
            q: "Ile kosztuje N9?",
            a: "Samo N9 jest darmowe. Dalej płacisz swojemu dostawcy agenta lub modelu albo doładowujesz przedpłacone konto Berserk pod api.berserkapi.com:20898 (lub NOEXP pod ai.noexp.net).",
          },
          {
            q: "Po co N9 zamiast własnej aplikacji agenta?",
            a: "Wszyscy agenci są w jednym miejscu, możesz zmieniać modele w trakcie wątku, każdy wątek może pracować we własnym worktree Gita, a gotowy wątek jednym przyciskiem staje się pull requestem.",
          },
        ],
      },
      {
        title: "Agenci i konta",
        items: [
          {
            q: "Czym jest Berserk?",
            a: "Zalecany sposób na modele w N9: przedpłacona bramka modeli pod api.berserkapi.com:20898. Zaloguj się w Settings → Providers, a N9 skonfiguruje Claude Code, Codex i N9 Harness dla każdej grupy na Twoim koncie i użyje Berserk w nowych wątkach. Doładowaniami i rozliczeniami zajmuje się Berserk.",
          },
          {
            q: "Czym jest NOEXP?",
            a: "Alternatywna przedpłacona bramka modeli pod ai.noexp.net, działająca tak samo jak Berserk: zaloguj się w Settings → Providers, a N9 skonfiguruje Claude Code, Codex i N9 Harness dla każdej grupy. Doładowania, zwroty i prywatność podlegają warunkom NOEXP pod ai.noexp.net/legal.",
          },
          {
            q: "Czy mogę używać subskrypcji Claude Code lub Codex?",
            a: "Tak. Zaloguj się przez CLI agenta (na przykład `claude auth login` albo `codex login`), a N9 to wykryje.",
          },
          {
            q: "Czy mogę zamiast tego użyć klucza API lub OpenRouter?",
            a: "Tak. Dodaj kolejną instancję providera w Settings → Providers z własnymi zmiennymi środowiskowymi i endpointem. Konfiguracja subskrypcji zostaje bez zmian.",
          },
          {
            q: "Czy N9 obsługuje modele lokalne?",
            a: "Nie. N9 skupia się na czołowych agentach kodujących.",
          },
          {
            q: "Dlaczego mój agent się nie pojawia?",
            a: "Zwykle jego CLI nie jest zainstalowane, nie jest zalogowane albo nie ma go w PATH na maszynie, na której działa N9. Najpierw zaloguj się tam, a jeśli używasz menedżera wersji, ustaw Binary path w Settings → Providers.",
          },
        ],
      },
      {
        title: "Prywatność i dane",
        items: [
          {
            q: "Czy mój kod trafia na serwery N9?",
            a: "Nie. Kod i prompty idą prosto z Twojej maszyny do wybranego providera.",
          },
          {
            q: "Czy N9 zbiera telemetrię?",
            a: "Ta wersja nie wysyła zdarzeń użycia, raportów awarii ani śladów połączeń.",
          },
        ],
      },
      {
        title: "Konfiguracja i platformy",
        items: [
          {
            q: "Na jakich systemach działa N9?",
            a: "macOS, Windows i Linux, jako aplikacja desktopowa i CLI. Na Windows możesz też uruchamiać agentów w WSL.",
          },
          {
            q: "Czy mogę używać N9 z innej maszyny?",
            a: "Tak. Uruchom `n9 up` na maszynie, na której działają Twoi agenci, i połącz się przez sieć lokalną lub Tailscale.",
          },
          {
            q: "Worktree zapychają mi dysk. Jak je posprzątać?",
            a: "Włącz automatyczne czyszczenie albo kliknij Delete now w Settings → Worktrees → Cleanup.",
          },
        ],
      },
    ],
    docsCta: "Dalej utknąłeś? Dokumentacja opisuje każde ustawienie.",
    docsLink: "Otwórz dokumentację",
  },
  about: {
    title: "O N9: klient dla agentów kodujących, których już używasz | N9",
    description:
      "N9 to darmowy, open source'owy klient dla Claude Code, Codex i innych agentów kodujących. Działa na Twojej maszynie i nie odsprzedaje tokenów.",
    breadcrumb: "O nas",
    heading: "O N9",
    lead: "N9 to jeden szybki interfejs dla agentów kodujących, za których już płacisz.",
    paragraphs: [
      "Każdy agent kodujący ma własny terminal lub aplikację. Gdy używasz więcej niż jednego, żonglujesz oknami, gubisz kontekst między nimi i ręcznie powtarzasz te same kroki w Gicie.",
      "N9 zbiera wszystkich agentów w jednym miejscu. Działa na Twojej maszynie, rozmawia z agentami, do których jesteś zalogowany, i zostawia Twoje subskrypcje oraz kod tam, gdzie są.",
    ],
    principlesTitle: "Czego się trzymamy",
    principles: [
      {
        lead: "Twoja subskrypcja zostaje Twoja.",
        rest: "N9 nigdy nie odsprzedaje tokenów ani nie staje między Tobą a providerem.",
      },
      {
        lead: "Twój kod zostaje lokalnie.",
        rest: "Bez telemetrii i bez hostowanego przekaźnika w tej wersji.",
      },
      { lead: "Szybkość to funkcja.", rest: "Mierzymy ją, a zgubiona klatka to dla nas bug." },
      { lead: "Kod jest otwarty.", rest: "Nie podoba Ci się coś? Zmień to." },
    ],
    contactTitle: "Kontakt",
    contactBody: "Pytania, bugi i pomysły zgłaszaj w {link}.",
    contactLink: "issue trackerze",
  },
};
