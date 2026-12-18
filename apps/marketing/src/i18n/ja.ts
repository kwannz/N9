import type { Messages } from "./en";

export const ja: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9。オープンソースのコーディングエージェント制御プレーン。",
    socialImageAlt:
      "N9：オープンソースのコーディングエージェント制御プレーン。Claude Code、Codex、OpenCode、Grok Build、Muse Code、Antigravity に対応。",
    homeLabel: "N9 ホーム",
    docs: "ドキュメント",
    download: "ダウンロード",
    faq: "FAQ",
    about: "N9 について",
    starsLabel: "GitHub で N9 にスターを付ける（{stars} スター）",
    githubStars: "GitHub スター {stars}",
    language: "言語",
    iosApp: "iOS アプリ",
    androidApp: "Android アプリ",
    terms: "利用規約",
    privacy: "プライバシー",
    security: "セキュリティ",
  },
  home: {
    title: "N9 | オープンソースのコーディングエージェント制御プレーン",
    description: "N9。オープンソースのコーディングエージェント制御プレーン。",
    heroTitle: ["オープンソースの", "コーディングエージェント", "制御プレーン。"],
    heroSub:
      "Claude Code、Codex、Antigravity、OpenCode、Grok Build、Muse Code をひとつの画面からオーケストレーション。手持ちのサブスクリプションでも、Berserk へのサインインでも。まるごとフォークも自由です。",
    downloadForMac: "macOS 版をダウンロード",
    downloadForWindows: "Windows 版をダウンロード",
    downloadForLinux: "Linux 版をダウンロード",
    downloadForIos: "iOS 版をダウンロード",
    downloadForAndroid: "Android 版をダウンロード",
    sourceLink: "コードを盗もう（合法的に）",
    alsoOnPhone: "スマホでも使えます：",
    screenshotAlt: "ひとつのスレッドで Claude、Codex、Muse、Gemini のサブエージェントを動かす N9",
    endorsementsTitle: "{users}人以上の開発者たちが「悪くない」と言っています",
    endorsementsSub: "温かいツイートまでいただいています。",
    endorsementsLabel: "開発者の声",
    readPost: "X で {handle} の投稿を読む",
    harnessTitle: "サブスクの持ち込み、または Berserk",
    harnessBody:
      "すでにお持ちの認証情報で、Claude Code、Codex、Antigravity、OpenCode、Grok Build、Muse Code をつなぐだけ。サブスクがない場合は、N9 の中で Berserk にサインインすれば Claude Code、Codex、N9 Harness を自動で設定します。",
    noexpCta: "ai.noexp.net で NOEXP にチャージ",
    googleSignIn: "Google でサインイン",
    harnessPoints: [
      "手持ちのプランでも、プリペイドの Berserk や NOEXP でも。",
      "スレッドの途中でモデルを切り替え。",
      "対応エージェントは毎週追加。",
    ],
    gitVisualLabel:
      "N9 の Git ワークフローの図：diff を確認し、変更をコミットしてプッシュし、プルリクエストを作成する。",
    prReady: "準備完了",
    prCommits: "3 コミット",
    viewDiff: "diff を表示",
    openPullRequest: "プルリクエストを作成",
    commitPush: "コミット＆プッシュ",
    gitTitle: "ボタンひとつでコミット、プッシュ、PR 作成。",
    gitBody:
      "エージェントのスレッドはそれぞれ専用のブランチに書き込みます。仕上がったら、ボタンひとつで GitHub に PR を作成。タイトル、本文、変更履歴も自動で生成されます。ターミナルでの面倒な操作は不要です。",
    gitPoints: [
      "PR のタイトルと本文を自動生成",
      "プッシュ前にインラインで diff をレビュー",
      "ドラフト PR、スタック PR、PR の修正",
      "既存の GitHub 認証をそのまま利用",
    ],
    openTitle: "気に入らなければ、フォークすればいい。",
    openPoints: [
      { lead: "UI を変える。", rest: "あらゆる画面を好みのスタイルに。" },
      { lead: "エージェントを追加する。", rest: "独自のツール、モデル、フローを組み込めます。" },
      {
        lead: "自分のビルドを出す。",
        rest: "セルフホストも、自分のアプリとして配布するのも自由です。",
      },
    ],
    stars: "{stars} スター",
    forkOnGithub: "GitHub でフォーク",
    browseSource: "ソースを見る",
    ctaTitle: "あなたのエージェントに、ターミナルよりふさわしい場所を。",
    ctaSub:
      "N9 は無料、オープンソースで、高速です。インストールしたら、お使いのハーネスをつなぐだけ。すぐに仕事に取り掛かれます。",
    otherPlatforms: "ほかのプラットフォーム",
    stepsTitle: "はじめ方",
    stepsSub: "ダウンロードから最初のエージェントスレッドまで、3 ステップ。",
    steps: [
      {
        title: "N9 をインストール",
        body: "デスクトップアプリを入手するか、ソースからビルドして CLI を実行します。",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "エージェントにサインイン",
        body: "N9 はマシンにすでにあるエージェントを動かします。どれかひとつに一度サインインするか、Settings → Providers で Berserk にサインインしてください。",
        code: "claude auth login",
      },
      {
        title: "プロジェクトを開いてスレッドを開始",
        body: "フォルダを選び、エージェントとモデルを選んで、タスクを書くだけ。",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "よくある質問",
    faqTeaserMore: "FAQ をすべて読む",
  },
  download: {
    title: "N9 をダウンロード（macOS、Windows、Linux）| N9",
    description:
      "N9 は個人ビルドです。ダウンロードリンクは元のプロジェクトのデスクトップ版とモバイル版を指しています。",
    breadcrumb: "ダウンロード",
    heading: "N9 をダウンロード",
    channelLabel: "リリースチャンネル",
    stable: "安定版",
    nightly: "Nightly",
    intelNote: "Intel Mac をお使いですか？　{link}。",
    intelLink: "x64 版をダウンロード",
    armNote: "ARM をお使いですか？　arm64 版の {deb} または {appimage} をダウンロード。",
    mobile: "モバイル",
    iphoneIpad: "iPhone と iPad",
    terminal: "ターミナル",
    tryOnce: "インストールせずに試すなら：",
    allBuilds: "すべてのビルド：{link}",
    releasesPage: "GitHub のリリースページ",
    builtAgo: "{age}にビルド",
    releasesFallback: "リリース",
  },
  faq: {
    title: "N9 FAQ：セットアップ、エージェント、料金、プライバシー | N9",
    description:
      "N9 についての回答：料金、対応するコーディングエージェント、コードがマシンの外に出るかどうか、プロバイダが表示されないときの対処法。",
    breadcrumb: "FAQ",
    heading: "よくある質問",
    intro: "短い答えはここに。詳しい答えはドキュメントに。",
    groups: [
      {
        title: "基本",
        items: [
          {
            q: "N9 とは何ですか？",
            a: "コーディングエージェントのためのデスクトップ・Web クライアントです。Claude Code、Codex、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx、そしてあらゆる ACP エージェントをひとつのインターフェースから操作できます。",
          },
          {
            q: "N9 自体はエージェントですか？",
            a: "いいえ。N9 はモデルを実行しません。マシンに少なくともひとつのエージェントをインストールしてサインインしておく必要があり、N9 がそれを代わりに操作します。",
          },
          {
            q: "N9 の料金は？",
            a: "N9 自体は無料です。料金はこれまでどおりエージェントやモデルのプロバイダに支払うか、api.berserkapi.com:20898 でプリペイドの Berserk アカウントにチャージします（ai.noexp.net の NOEXP も使えます）。",
          },
          {
            q: "エージェント純正のアプリではなく N9 を使う理由は？",
            a: "すべてのエージェントが一か所にまとまり、スレッドの途中でモデルを切り替えられ、スレッドごとに専用の Git worktree で作業でき、完成したスレッドはボタンひとつでプルリクエストになります。",
          },
        ],
      },
      {
        title: "エージェントとアカウント",
        items: [
          {
            q: "Berserk とは？",
            a: "N9 でモデルを使うためのおすすめの方法で、api.berserkapi.com:20898 のプリペイド型モデルゲートウェイです。Settings → Providers でサインインすると、アカウントのグループごとに Claude Code、Codex、N9 Harness を N9 が設定し、新しいスレッドでは Berserk を使います。チャージと請求は Berserk が扱います。",
          },
          {
            q: "NOEXP とは？",
            a: "ai.noexp.net にある別のプリペイド型モデルゲートウェイで、Berserk と同じように使えます。Settings → Providers でサインインすると、グループごとに Claude Code、Codex、N9 Harness を N9 が設定します。チャージ、返金、プライバシーは ai.noexp.net/legal にある NOEXP の規約に従います。",
          },
          {
            q: "Claude Code や Codex のサブスクリプションを使えますか？",
            a: "はい。エージェント自身の CLI でサインインすれば（例：`claude auth login` や `codex login`）、N9 が自動で認識します。",
          },
          {
            q: "API キーや OpenRouter を代わりに使えますか？",
            a: "はい。Settings → Providers で、専用の環境変数とエンドポイントを持つプロバイダインスタンスを追加してください。サブスクリプションの設定はそのまま残ります。",
          },
          {
            q: "N9 はローカルモデルに対応していますか？",
            a: "いいえ。N9 は最先端のコーディングエージェントに注力しています。",
          },
          {
            q: "エージェントが表示されないのはなぜですか？",
            a: "多くの場合、N9 を実行しているマシンでその CLI がインストールされていない、サインインしていない、または PATH 上にないことが原因です。まずそのマシンでサインインし、バージョンマネージャーを使っている場合は Settings → Providers で Binary path を設定してください。",
          },
        ],
      },
      {
        title: "プライバシーとデータ",
        items: [
          {
            q: "コードは N9 のサーバーに送られますか？",
            a: "いいえ。コードとプロンプトは、あなたのマシンから選んだプロバイダへ直接送られます。",
          },
          {
            q: "N9 はテレメトリを収集しますか？",
            a: "このビルドは、製品の利用イベント、クラッシュレポート、接続トレースを一切送信しません。",
          },
        ],
      },
      {
        title: "セットアップと対応環境",
        items: [
          {
            q: "N9 はどの OS で動きますか？",
            a: "macOS、Windows、Linux で、デスクトップアプリと CLI として動きます。Windows では WSL 内でエージェントを実行することもできます。",
          },
          {
            q: "別のマシンから N9 を使えますか？",
            a: "はい。エージェントを動かすマシンで `n9 up` を実行し、LAN または Tailscale 経由で接続してください。",
          },
          {
            q: "worktree がディスクを圧迫しています。どう片付ければいいですか？",
            a: "Settings → Worktrees → Cleanup で自動クリーンアップをオンにするか、Delete now を押してください。",
          },
        ],
      },
    ],
    docsCta: "まだ解決しませんか？ドキュメントにすべての設定が載っています。",
    docsLink: "ドキュメントを開く",
  },
  about: {
    title: "N9 について：いつものコーディングエージェントのためのクライアント | N9",
    description:
      "N9 は Claude Code、Codex などのコーディングエージェントのための、無料でオープンソースのクライアントです。あなたのマシンで動き、トークンの再販は行いません。",
    breadcrumb: "N9 について",
    heading: "N9 について",
    lead: "N9 は、すでにお金を払っているコーディングエージェントのための、ひとつの高速なインターフェースです。",
    paragraphs: [
      "コーディングエージェントはそれぞれ独自のターミナルやアプリを持っています。ふたつ以上使い始めると、ウィンドウを行き来し、その間でコンテキストを失い、同じ Git 操作を手作業で繰り返すことになります。",
      "N9 はすべてのエージェントを一か所にまとめます。あなたのマシンで動き、サインイン済みのエージェントとやり取りし、サブスクリプションもコードも今の場所から動かしません。",
    ],
    principlesTitle: "大切にしていること",
    principles: [
      {
        lead: "サブスクリプションはあなたのもの。",
        rest: "N9 はトークンを再販せず、あなたとプロバイダの間に割り込みません。",
      },
      {
        lead: "コードはローカルに。",
        rest: "このビルドにはテレメトリもホスト型リレーもありません。",
      },
      {
        lead: "速さは機能のひとつ。",
        rest: "私たちは速度を計測し、フレーム落ちはバグとして扱います。",
      },
      { lead: "ソースは公開。", rest: "気に入らないところがあれば、変えてください。" },
    ],
    contactTitle: "お問い合わせ",
    contactBody: "質問、バグ、アイデアは {link} へどうぞ。",
    contactLink: "Issue トラッカー",
  },
};
