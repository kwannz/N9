import type { Messages } from "./en";

export const ptBR: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9. O painel de controle open source para agentes de programação.",
    socialImageAlt:
      "N9: o painel de controle open source para agentes de programação, com Claude Code, Codex, OpenCode, Grok Build, Muse Code e Antigravity.",
    homeLabel: "Página inicial do N9",
    docs: "Docs",
    download: "Baixar",
    faq: "FAQ",
    about: "Sobre",
    starsLabel: "Dê uma estrela ao N9 no GitHub, {stars} estrelas",
    githubStars: "{stars} estrelas no GitHub",
    language: "Idioma",
    iosApp: "App para iOS",
    androidApp: "App para Android",
    terms: "Termos",
    privacy: "Privacidade",
    security: "Segurança",
  },
  home: {
    title: "N9 | O painel de controle open source para agentes de programação",
    description: "N9. O painel de controle open source para agentes de programação.",
    heroTitle: ["O painel de controle", "open source para", "agentes de código."],
    heroSub:
      "Orquestre Claude Code, Codex, Antigravity, OpenCode, Grok Build e Muse Code em um só lugar. Use a sua própria assinatura ou entre no Berserk. Faça um fork do projeto inteiro.",
    downloadForMac: "Baixar para macOS",
    downloadForWindows: "Baixar para Windows",
    downloadForLinux: "Baixar para Linux",
    downloadForIos: "Baixar para iOS",
    downloadForAndroid: "Baixar para Android",
    sourceLink: "Roube nosso código (legalmente)",
    alsoOnPhone: "Também no seu celular:",
    screenshotAlt: "N9 executando subagentes do Claude, Codex, Muse e Gemini em uma mesma thread",
    endorsementsTitle: "Tolerado por mais de {users} devs",
    endorsementsSub: "Alguns até tuitaram sobre isso.",
    endorsementsLabel: "Depoimentos de desenvolvedores",
    readPost: "Ler o post de {handle} no X",
    harnessTitle: "Sua assinatura, ou Berserk",
    harnessBody:
      "Conecte Claude Code, Codex, Antigravity, OpenCode, Grok Build ou Muse Code com as credenciais que você já tem. Sem assinatura? Entre no Berserk dentro do N9 e ele configura Claude Code, Codex e N9 Harness para você.",
    noexpCta: "Recarregue o NOEXP em ai.noexp.net",
    googleSignIn: "Login com Google",
    harnessPoints: [
      "Seu plano, ou crédito pré-pago do Berserk ou do NOEXP.",
      "Troque de modelo no meio da thread.",
      "Novos agentes toda semana.",
    ],
    gitVisualLabel:
      "Ilustração do fluxo de Git no N9: revisar um diff, fazer commit e push das alterações e abrir um pull request.",
    prReady: "Pronto",
    prCommits: "3 commits",
    viewDiff: "Ver diff",
    openPullRequest: "Abrir pull request",
    commitPush: "Commit e push",
    gitTitle: "Um botão para fazer commit, push e abrir um PR.",
    gitBody:
      "Cada thread de agente escreve no seu próprio branch. Quando estiver bom, um botão abre o PR no GitHub com título, descrição e changelog gerados. Sem malabarismo no terminal.",
    gitPoints: [
      "Títulos e descrições de PR gerados automaticamente",
      "Revisão do diff inline antes do push",
      "PRs em rascunho, stacks de PRs e atualização de PRs",
      "Funciona com a sua autenticação atual do GitHub",
    ],
    openTitle: "Se não gostar de algo, faça um fork.",
    openPoints: [
      { lead: "Mude a interface.", rest: "Redesenhe cada tela do seu jeito." },
      { lead: "Adicione um agente.", rest: "Integre suas próprias ferramentas, modelos e fluxos." },
      {
        lead: "Lance sua própria versão.",
        rest: "Hospede por conta própria ou distribua como sua.",
      },
    ],
    stars: "{stars} estrelas",
    forkOnGithub: "Fazer fork no GitHub",
    browseSource: "Ver o código",
    ctaTitle: "Seus agentes merecem mais do que um terminal.",
    ctaSub:
      "O N9 é gratuito, open source e rápido. Instale, conecte o provedor que você já paga para usar e coloque seus agentes para trabalhar.",
    otherPlatforms: "Outras plataformas",
    stepsTitle: "Como eu começo?",
    stepsSub: "Três passos do download até a sua primeira thread com um agente.",
    steps: [
      {
        title: "Instale o N9",
        body: "Baixe o app de desktop, ou compile a partir do código e rode a CLI.",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "Faça login em um agente",
        body: "O N9 controla os agentes que já estão na sua máquina. Faça login em qualquer um deles uma vez, ou entre no Berserk em Settings → Providers.",
        code: "claude auth login",
      },
      {
        title: "Abra um projeto e inicie uma thread",
        body: "Escolha uma pasta, um agente e um modelo, e descreva a tarefa.",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "Perguntas frequentes",
    faqTeaserMore: "Ver o FAQ completo",
  },
  download: {
    title: "Baixe o N9 para macOS, Windows e Linux | N9",
    description:
      "N9 é uma compilação pessoal. Os links de download levam às versões do projeto original para computadores e dispositivos móveis.",
    breadcrumb: "Baixar",
    heading: "Baixar o N9",
    channelLabel: "Canal de versões",
    stable: "Estável",
    nightly: "Nightly",
    intelNote: "Tem um Mac com Intel? {link}.",
    intelLink: "Baixe a versão x64",
    armNote: "Usa ARM? Baixe o {deb} ou o {appimage} para arm64.",
    mobile: "Mobile",
    iphoneIpad: "iPhone e iPad",
    terminal: "Terminal",
    tryOnce: "Ou experimente uma vez sem instalar:",
    allBuilds: "Todas as versões estão na {link}",
    releasesPage: "página de releases do GitHub",
    builtAgo: "Compilado {age}",
    releasesFallback: "Versões",
  },
  faq: {
    title: "FAQ do N9: instalação, agentes, preço e privacidade | N9",
    description:
      "Respostas sobre o N9: quanto custa, quais agentes de programação ele suporta, se o seu código sai da sua máquina e como resolver um provedor que não aparece.",
    breadcrumb: "FAQ",
    heading: "Perguntas frequentes",
    intro: "Respostas curtas. As longas estão na documentação.",
    groups: [
      {
        title: "O básico",
        items: [
          {
            q: "O que é o N9?",
            a: "Um cliente desktop e web para agentes de programação. Ele controla Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx e qualquer agente ACP em uma única interface.",
          },
          {
            q: "O N9 é um agente?",
            a: "Não. O N9 não roda nenhum modelo. Ele precisa de pelo menos um agente instalado e logado na sua máquina, e controla esse agente para você.",
          },
          {
            q: "Quanto custa o N9?",
            a: "O N9 é gratuito. Continue pagando o seu próprio provedor de agente ou de modelo, ou recarregue uma conta pré-paga do Berserk em api.berserkapi.com:20898 (ou do NOEXP em ai.noexp.net).",
          },
          {
            q: "Por que usar o N9 em vez do app do próprio agente?",
            a: "Todos os agentes ficam em um só lugar, você pode trocar de modelo no meio da thread, cada thread pode trabalhar no seu próprio worktree do Git e uma thread concluída vira um pull request com um botão.",
          },
        ],
      },
      {
        title: "Agentes e contas",
        items: [
          {
            q: "O que é o Berserk?",
            a: "A forma recomendada de obter modelos no N9: um gateway de modelos pré-pago em api.berserkapi.com:20898. Entre em Settings → Providers e o N9 configura Claude Code, Codex e N9 Harness para cada grupo da sua conta e usa o Berserk nas novas threads. Recargas e cobrança ficam por conta do Berserk.",
          },
          {
            q: "O que é o NOEXP?",
            a: "Um gateway de modelos pré-pago alternativo em ai.noexp.net, que funciona do mesmo jeito que o Berserk: entre em Settings → Providers e o N9 configura Claude Code, Codex e N9 Harness para cada grupo. Recargas, reembolsos e privacidade seguem os termos do NOEXP em ai.noexp.net/legal.",
          },
          {
            q: "Posso usar minha assinatura do Claude Code ou do Codex?",
            a: "Sim. Faça login com a CLI do próprio agente (por exemplo `claude auth login` ou `codex login`) e o N9 reconhece.",
          },
          {
            q: "Posso usar uma chave de API ou o OpenRouter?",
            a: "Sim. Adicione outra instância de provedor em Settings → Providers com suas próprias variáveis de ambiente e endpoint. A configuração da sua assinatura continua como está.",
          },
          {
            q: "O N9 suporta modelos locais?",
            a: "Não. O N9 é focado em agentes de programação de ponta.",
          },
          {
            q: "Por que meu agente não aparece?",
            a: "Normalmente a CLI dele não está instalada, não está logada ou não está no PATH da máquina que roda o N9. Faça login nela primeiro e defina o Binary path em Settings → Providers se você usa um gerenciador de versões.",
          },
        ],
      },
      {
        title: "Privacidade e dados",
        items: [
          {
            q: "Meu código passa pelos servidores do N9?",
            a: "Não. O código e os prompts vão direto da sua máquina para o provedor que você escolheu.",
          },
          {
            q: "O N9 coleta telemetria?",
            a: "Esta versão não envia eventos de uso, relatórios de falha nem rastros de conexão.",
          },
        ],
      },
      {
        title: "Instalação e plataformas",
        items: [
          {
            q: "Em quais sistemas o N9 roda?",
            a: "macOS, Windows e Linux, como app de desktop e como CLI. No Windows você também pode rodar agentes dentro do WSL.",
          },
          {
            q: "Posso usar o N9 de outra máquina?",
            a: "Sim. Rode `n9 up` na máquina onde seus agentes rodam e conecte pela sua rede local ou pelo Tailscale.",
          },
          {
            q: "Os worktrees estão enchendo meu disco. Como limpo?",
            a: "Ative a limpeza automática, ou clique em Delete now, em Settings → Worktrees → Cleanup.",
          },
        ],
      },
    ],
    docsCta: "Ainda travado? A documentação cobre todas as configurações.",
    docsLink: "Abrir a documentação",
  },
  about: {
    title: "Sobre o N9: um cliente para os agentes de programação que você já usa | N9",
    description:
      "O N9 é um cliente gratuito e open source para Claude Code, Codex e outros agentes de programação. Ele roda na sua máquina e não revende tokens.",
    breadcrumb: "Sobre",
    heading: "Sobre o N9",
    lead: "O N9 é uma interface rápida para os agentes de programação que você já paga.",
    paragraphs: [
      "Cada agente de programação vem com seu próprio terminal ou app. Quando você usa mais de um, fica alternando entre janelas, perde contexto entre elas e repete os mesmos passos de Git na mão.",
      "O N9 coloca todos os agentes em um só lugar. Ele roda na sua própria máquina, conversa com os agentes em que você já fez login e deixa suas assinaturas e seu código onde estão.",
    ],
    principlesTitle: "No que acreditamos",
    principles: [
      {
        lead: "Sua assinatura continua sendo sua.",
        rest: "O N9 nunca revende tokens nem fica entre você e o seu provedor.",
      },
      {
        lead: "Seu código fica local.",
        rest: "Sem telemetria e sem relay hospedado nesta versão.",
      },
      {
        lead: "Velocidade é uma funcionalidade.",
        rest: "Nós medimos, e um frame perdido conta como bug.",
      },
      { lead: "O código é aberto.", rest: "Se não gostar de algo, mude." },
    ],
    contactTitle: "Contato",
    contactBody: "Perguntas, bugs e ideias vão para {link}.",
    contactLink: "o issue tracker",
  },
};
