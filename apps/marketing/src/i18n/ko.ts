import type { Messages } from "./en";

export const ko: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9. 코딩 에이전트를 위한 오픈 소스 컨트롤 플레인.",
    socialImageAlt:
      "N9: 코딩 에이전트를 위한 오픈 소스 컨트롤 플레인. Claude Code, Codex, OpenCode, Grok Build, Muse Code, Antigravity 지원.",
    homeLabel: "N9 홈",
    docs: "문서",
    download: "다운로드",
    faq: "FAQ",
    about: "소개",
    starsLabel: "GitHub에서 N9에 스타 주기, 현재 스타 {stars}",
    githubStars: "GitHub 스타 {stars}",
    language: "언어",
    iosApp: "iOS 앱",
    androidApp: "Android 앱",
    terms: "이용약관",
    privacy: "개인정보처리방침",
    security: "보안",
  },
  home: {
    title: "N9 | 코딩 에이전트를 위한 오픈 소스 컨트롤 플레인",
    description: "N9. 코딩 에이전트를 위한 오픈 소스 컨트롤 플레인.",
    heroTitle: ["코딩 에이전트를 위한", "오픈 소스", "컨트롤 플레인."],
    heroSub:
      "Claude Code, Codex, Antigravity, OpenCode, Grok Build, Muse Code를 한 화면에서 오케스트레이션하세요. 쓰던 구독 그대로, 또는 Berserk에 로그인. 통째로 포크하세요.",
    downloadForMac: "macOS용 다운로드",
    downloadForWindows: "Windows용 다운로드",
    downloadForLinux: "Linux용 다운로드",
    downloadForIos: "iOS용 다운로드",
    downloadForAndroid: "Android용 다운로드",
    sourceLink: "코드 훔쳐 가기(합법적으로)",
    alsoOnPhone: "휴대폰에서도:",
    screenshotAlt: "하나의 스레드에서 Claude, Codex, Muse, Gemini 서브에이전트를 실행 중인 N9",
    endorsementsTitle: "{users}명이 넘는 개발자가 나쁘지 않다고 합니다",
    endorsementsSub: "몇몇은 트윗까지 했습니다.",
    endorsementsLabel: "개발자 추천",
    readPost: "X에서 {handle}님의 게시물 읽기",
    harnessTitle: "쓰던 구독, 또는 Berserk",
    harnessBody:
      "이미 쓰고 있는 계정으로 Claude Code, Codex, Antigravity, OpenCode, Grok Build, Muse Code를 연결하세요. 구독이 없다면 N9 안에서 Berserk에 로그인하세요. Claude Code, Codex, N9 Harness를 알아서 설정합니다.",
    noexpCta: "ai.noexp.net에서 NOEXP 충전",
    googleSignIn: "Google 로그인",
    harnessPoints: [
      "쓰던 요금제, 또는 선불 Berserk·NOEXP 크레딧.",
      "스레드 도중 모델 전환.",
      "매주 새 에이전트 추가.",
    ],
    gitVisualLabel:
      "N9 Git 워크플로 그림: diff를 검토하고, 변경 사항을 커밋 및 푸시하고, 풀 리퀘스트를 엽니다.",
    prReady: "준비됨",
    prCommits: "커밋 3개",
    viewDiff: "diff 보기",
    openPullRequest: "풀 리퀘스트 열기",
    commitPush: "커밋 & 푸시",
    gitTitle: "버튼 하나로 커밋, 푸시, PR까지.",
    gitBody:
      "에이전트 스레드마다 별도 브랜치에서 작업합니다. 결과가 마음에 들면 버튼 하나로 GitHub에 PR이 열리고, 제목과 본문, 변경 로그까지 자동으로 생성됩니다. 터미널에서 씨름할 필요가 없습니다.",
    gitPoints: [
      "PR 제목과 본문 자동 생성",
      "푸시 전에 인라인 diff 리뷰",
      "드래프트 PR, 스택 PR, PR 수정",
      "기존 GitHub 인증 그대로 사용",
    ],
    openTitle: "마음에 안 들면 포크하세요.",
    openPoints: [
      { lead: "UI를 바꾸세요.", rest: "모든 화면을 취향대로 꾸밀 수 있습니다." },
      { lead: "에이전트를 추가하세요.", rest: "나만의 도구, 모델, 워크플로를 연결하세요." },
      { lead: "나만의 빌드를 만드세요.", rest: "직접 호스팅하거나 내 이름으로 배포하세요." },
    ],
    stars: "스타 {stars}",
    forkOnGithub: "GitHub에서 포크",
    browseSource: "소스 보기",
    ctaTitle: "에이전트에게 터미널보다 나은 작업 공간을.",
    ctaSub:
      "N9는 무료이고, 오픈 소스이며, 빠릅니다. 설치하고 이미 쓰고 있는 에이전트를 연결하면 바로 일을 시작합니다.",
    otherPlatforms: "다른 플랫폼",
    stepsTitle: "어떻게 시작하나요?",
    stepsSub: "다운로드부터 첫 에이전트 스레드까지 세 단계.",
    steps: [
      {
        title: "N9 설치",
        body: "데스크톱 앱을 받거나, 소스에서 빌드해 CLI를 실행하세요.",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "에이전트 하나에 로그인",
        body: "N9는 이미 내 컴퓨터에 있는 에이전트를 구동합니다. 그중 하나에 한 번만 로그인하거나, Settings → Providers에서 Berserk에 로그인하세요.",
        code: "claude auth login",
      },
      {
        title: "프로젝트를 열고 스레드 시작",
        body: "폴더를 고르고, 에이전트와 모델을 선택한 뒤, 작업을 설명하세요.",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "자주 묻는 질문",
    faqTeaserMore: "전체 FAQ 보기",
  },
  download: {
    title: "macOS, Windows, Linux용 N9 다운로드 | N9",
    description:
      "N9는 개인 빌드입니다. 다운로드 링크는 원본 프로젝트의 데스크톱 및 모바일 버전으로 연결됩니다.",
    breadcrumb: "다운로드",
    heading: "N9 다운로드",
    channelLabel: "릴리스 채널",
    stable: "안정판",
    nightly: "Nightly",
    intelNote: "Intel Mac을 쓰시나요? {link}.",
    intelLink: "x64 빌드 다운로드",
    armNote: "ARM을 쓰시나요? arm64 {deb} 또는 {appimage}를 다운로드하세요.",
    mobile: "모바일",
    iphoneIpad: "iPhone & iPad",
    terminal: "터미널",
    tryOnce: "설치 없이 한 번 실행해 보려면:",
    allBuilds: "모든 빌드: {link}",
    releasesPage: "GitHub 릴리스 페이지",
    builtAgo: "{age} 빌드됨",
    releasesFallback: "릴리스",
  },
  faq: {
    title: "N9 FAQ: 설정, 에이전트, 가격, 개인정보 | N9",
    description:
      "N9에 대한 답변: 비용, 지원하는 코딩 에이전트, 코드가 내 컴퓨터 밖으로 나가는지 여부, 프로바이더가 보이지 않을 때 해결 방법.",
    breadcrumb: "FAQ",
    heading: "자주 묻는 질문",
    intro: "짧은 답은 여기에. 긴 답은 문서에.",
    groups: [
      {
        title: "기본",
        items: [
          {
            q: "N9는 무엇인가요?",
            a: "코딩 에이전트를 위한 데스크톱 및 웹 클라이언트입니다. Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, 그리고 모든 ACP 에이전트를 하나의 인터페이스에서 구동합니다.",
          },
          {
            q: "N9 자체가 에이전트인가요?",
            a: "아닙니다. N9는 모델을 실행하지 않습니다. 컴퓨터에 에이전트가 최소 하나 설치되어 로그인되어 있어야 하며, N9가 그 에이전트를 대신 제어합니다.",
          },
          {
            q: "N9는 얼마인가요?",
            a: "N9 자체는 무료입니다. 지금처럼 에이전트나 모델 프로바이더에 비용을 내거나, api.berserkapi.com:20898에서 선불 Berserk 계정을 충전하세요(ai.noexp.net의 NOEXP도 사용할 수 있습니다).",
          },
          {
            q: "에이전트 자체 앱 대신 N9를 쓰는 이유는?",
            a: "모든 에이전트가 한곳에 모이고, 스레드 도중 모델을 바꿀 수 있고, 스레드마다 별도의 Git worktree에서 작업할 수 있으며, 완성된 스레드는 버튼 하나로 풀 리퀘스트가 됩니다.",
          },
        ],
      },
      {
        title: "에이전트와 계정",
        items: [
          {
            q: "Berserk가 무엇인가요?",
            a: "N9에서 모델을 쓰는 권장 방법으로, api.berserkapi.com:20898의 선불 모델 게이트웨이입니다. Settings → Providers에서 로그인하면 N9가 계정의 그룹마다 Claude Code, Codex, N9 Harness를 설정하고 새 스레드에 Berserk를 사용합니다. 충전과 결제는 Berserk가 처리합니다.",
          },
          {
            q: "NOEXP가 무엇인가요?",
            a: "Berserk와 같은 방식으로 쓰는 또 다른 선불 모델 게이트웨이로, ai.noexp.net에 있습니다. Settings → Providers에서 로그인하면 N9가 그룹마다 Claude Code, Codex, N9 Harness를 설정합니다. 충전, 환불, 개인정보는 ai.noexp.net/legal의 NOEXP 약관을 따릅니다.",
          },
          {
            q: "Claude Code나 Codex 구독을 쓸 수 있나요?",
            a: "네. 에이전트 자체 CLI로 로그인하면(예: `claude auth login` 또는 `codex login`) N9가 자동으로 인식합니다.",
          },
          {
            q: "대신 API 키나 OpenRouter를 쓸 수 있나요?",
            a: "네. Settings → Providers에서 별도의 환경 변수와 엔드포인트를 가진 프로바이더 인스턴스를 추가하세요. 구독 설정은 그대로 유지됩니다.",
          },
          {
            q: "N9는 로컬 모델을 지원하나요?",
            a: "아니요. N9는 최첨단 코딩 에이전트에 집중합니다.",
          },
          {
            q: "에이전트가 보이지 않는 이유는?",
            a: "보통 N9를 실행하는 컴퓨터에 해당 CLI가 설치되어 있지 않거나, 로그인되어 있지 않거나, PATH에 없기 때문입니다. 먼저 그 컴퓨터에서 로그인하고, 버전 관리자를 쓴다면 Settings → Providers에서 Binary path를 설정하세요.",
          },
        ],
      },
      {
        title: "개인정보와 데이터",
        items: [
          {
            q: "내 코드가 N9 서버로 전송되나요?",
            a: "아니요. 코드와 프롬프트는 내 컴퓨터에서 선택한 프로바이더로 바로 전송됩니다.",
          },
          {
            q: "N9는 텔레메트리를 수집하나요?",
            a: "이 빌드는 제품 사용 이벤트, 크래시 리포트, 연결 추적 정보를 전혀 보내지 않습니다.",
          },
        ],
      },
      {
        title: "설정과 플랫폼",
        items: [
          {
            q: "N9는 어떤 시스템에서 실행되나요?",
            a: "macOS, Windows, Linux에서 데스크톱 앱과 CLI로 실행됩니다. Windows에서는 WSL 안에서 에이전트를 실행할 수도 있습니다.",
          },
          {
            q: "다른 컴퓨터에서 N9를 쓸 수 있나요?",
            a: "네. 에이전트를 실행하는 컴퓨터에서 `n9 up`을 실행하고 LAN이나 Tailscale로 연결하세요.",
          },
          {
            q: "worktree가 디스크를 채우고 있어요. 어떻게 정리하나요?",
            a: "Settings → Worktrees → Cleanup에서 자동 정리를 켜거나 Delete now를 누르세요.",
          },
        ],
      },
    ],
    docsCta: "아직 해결되지 않았나요? 문서에 모든 설정이 나와 있습니다.",
    docsLink: "문서 열기",
  },
  about: {
    title: "N9 소개: 이미 쓰는 코딩 에이전트를 위한 클라이언트 | N9",
    description:
      "N9는 Claude Code, Codex 등 코딩 에이전트를 위한 무료 오픈 소스 클라이언트입니다. 내 컴퓨터에서 실행되며 토큰을 재판매하지 않습니다.",
    breadcrumb: "소개",
    heading: "N9 소개",
    lead: "N9는 이미 비용을 내고 있는 코딩 에이전트를 위한 하나의 빠른 인터페이스입니다.",
    paragraphs: [
      "코딩 에이전트마다 자체 터미널이나 앱이 있습니다. 두 개 이상 쓰기 시작하면 창을 오가며 맥락을 잃고, 같은 Git 작업을 손으로 반복하게 됩니다.",
      "N9는 모든 에이전트를 한곳에 모읍니다. 내 컴퓨터에서 실행되고, 로그인한 에이전트와 통신하며, 구독과 코드는 지금 있는 그대로 둡니다.",
    ],
    principlesTitle: "우리가 지키는 것",
    principles: [
      {
        lead: "구독은 당신의 것.",
        rest: "N9는 토큰을 재판매하지 않으며, 당신과 프로바이더 사이에 끼어들지 않습니다.",
      },
      { lead: "코드는 로컬에.", rest: "이 빌드에는 텔레메트리도, 호스팅 릴레이도 없습니다." },
      {
        lead: "속도도 기능입니다.",
        rest: "우리는 속도를 측정하고, 프레임 드롭 하나도 버그로 칩니다.",
      },
      { lead: "소스는 공개.", rest: "마음에 안 드는 게 있으면 바꾸세요." },
    ],
    contactTitle: "문의",
    contactBody: "질문, 버그, 아이디어는 {link}에 남겨 주세요.",
    contactLink: "이슈 트래커",
  },
};
