import type { Messages } from "./en";

export const zh: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9：面向编程智能体的开源控制中心。",
    socialImageAlt:
      "N9：面向编程智能体的开源控制中心，支持 Claude Code、Codex、OpenCode、Grok Build、Muse Code 和 Antigravity。",
    homeLabel: "N9 首页",
    docs: "文档",
    download: "下载",
    faq: "常见问题",
    about: "关于",
    starsLabel: "在 GitHub 上为 N9 加星标，已有 {stars} 个星标",
    githubStars: "{stars} GitHub 星标",
    language: "语言",
    iosApp: "iOS 应用",
    androidApp: "Android 应用",
    terms: "条款",
    privacy: "隐私",
    security: "安全",
  },
  home: {
    title: "N9 | 面向编程智能体的开源控制中心",
    description: "N9：面向编程智能体的开源控制中心。",
    heroTitle: ["开源的", "编程智能体", "控制中心。"],
    heroSub:
      "在同一个界面里调度 Claude Code、Codex、Antigravity、OpenCode、Grok Build 和 Muse Code。用你自己的订阅，或登录 Berserk。整个项目都可以 fork。",
    downloadForMac: "下载 macOS 版",
    downloadForWindows: "下载 Windows 版",
    downloadForLinux: "下载 Linux 版",
    downloadForIos: "下载 iOS 版",
    downloadForAndroid: "下载 Android 版",
    sourceLink: "来偷我们的代码（合法地）",
    alsoOnPhone: "手机上也能用：",
    screenshotAlt: "N9 在同一个线程中运行 Claude、Codex、Muse 和 Gemini 子智能体",
    endorsementsTitle: "超过 {users} 名开发者觉得还行",
    endorsementsSub: "有些人甚至发推夸了它。",
    endorsementsLabel: "开发者评价",
    readPost: "在 X 上阅读 {handle} 的帖子",
    harnessTitle: "自带订阅，或用 Berserk",
    harnessBody:
      "用你现有的凭据接入 Claude Code、Codex、Antigravity、OpenCode、Grok Build 或 Muse Code。没有订阅？在 N9 里登录 Berserk，它会帮你配好 Claude Code、Codex 和 N9 Harness。",
    noexpCta: "在 ai.noexp.net 为 NOEXP 充值",
    googleSignIn: "Google 登录",
    harnessPoints: [
      "用你的套餐，或预付费的 Berserk、NOEXP 余额。",
      "线程进行中也能切换模型。",
      "每周都有新的智能体接入。",
    ],
    gitVisualLabel: "N9 Git 工作流示意图：审查 diff、提交并推送更改、创建 PR。",
    prReady: "就绪",
    prCommits: "3 个提交",
    viewDiff: "查看 diff",
    openPullRequest: "创建 PR",
    commitPush: "提交并推送",
    gitTitle: "一键提交、推送并创建 PR。",
    gitBody:
      "每个智能体线程都写入自己的分支。满意之后，一键在 GitHub 上创建 PR，标题、描述和更新日志都会自动生成。不用在终端里来回折腾。",
    gitPoints: [
      "自动生成 PR 标题和描述",
      "推送前就地审查 diff",
      "草稿 PR、堆叠 PR、修改 PR",
      "沿用你现有的 GitHub 授权",
    ],
    openTitle: "哪里不喜欢，就 fork 它。",
    openPoints: [
      { lead: "改 UI。", rest: "按你的喜好重新设计每个界面。" },
      { lead: "加智能体。", rest: "接入你自己的工具、模型和工作流。" },
      { lead: "发布你自己的版本。", rest: "自行托管，或以你自己的名义分发。" },
    ],
    stars: "{stars} 星标",
    forkOnGithub: "在 GitHub 上 fork",
    browseSource: "浏览源码",
    ctaTitle: "终端配不上你的智能体。",
    ctaSub: "N9 免费、开源、速度快。安装它，接入你已经订阅的智能体，然后让它们开工。",
    otherPlatforms: "其他平台",
    stepsTitle: "怎么开始用？",
    stepsSub: "从下载到第一个智能体线程，只要三步。",
    steps: [
      {
        title: "安装 N9",
        body: "下载桌面应用，或者从源码构建并运行 CLI。",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "登录任意一个智能体",
        body: "N9 驱动的是你电脑上已经装好的智能体。随便登录一个就行，或者在 Settings → Providers 里登录 Berserk。",
        code: "claude auth login",
      },
      {
        title: "打开项目，开一个线程",
        body: "选一个文件夹，挑好智能体和模型，然后把任务描述清楚。",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "大家常问",
    faqTeaserMore: "查看全部常见问题",
  },
  download: {
    title: "下载 N9：macOS、Windows 和 Linux 版 | N9",
    description: "N9 是个人构建。下方链接指向上游项目的桌面端和移动端发行版。",
    breadcrumb: "下载",
    heading: "下载 N9",
    channelLabel: "发布通道",
    stable: "稳定版",
    nightly: "Nightly 版",
    intelNote: "使用 Intel 芯片的 Mac？{link}。",
    intelLink: "下载 x64 版本",
    armNote: "ARM 架构？下载 arm64 版 {deb} 或 {appimage}。",
    mobile: "移动端",
    iphoneIpad: "iPhone 和 iPad",
    terminal: "终端",
    tryOnce: "或者无需安装，直接试用一次：",
    allBuilds: "所有版本都在 {link}",
    releasesPage: "GitHub 发布页面",
    builtAgo: "{age}构建",
    releasesFallback: "发布页面",
  },
  faq: {
    title: "N9 常见问题：安装、智能体、费用与隐私 | N9",
    description:
      "关于 N9 的常见问题：要不要钱、支持哪些编程智能体、代码会不会离开你的电脑，以及智能体不显示时怎么排查。",
    breadcrumb: "常见问题",
    heading: "常见问题",
    intro: "这里是短答案，长答案在文档里。",
    groups: [
      {
        title: "基础",
        items: [
          {
            q: "N9 是什么？",
            a: "一个面向编程智能体的桌面与网页客户端。用同一个界面驱动 Claude Code、Codex、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx 以及任何 ACP 智能体。",
          },
          {
            q: "N9 本身是智能体吗？",
            a: "不是。N9 不运行模型。你的电脑上至少要装好并登录一个智能体，N9 负责替你操控它。",
          },
          {
            q: "N9 收费吗？",
            a: "N9 本身免费。你可以继续向自己的智能体或模型服务商付费，也可以在 api.berserkapi.com:20898 给预付费的 Berserk 账号充值（也可以用 ai.noexp.net 的 NOEXP）。",
          },
          {
            q: "为什么不直接用智能体自带的应用？",
            a: "所有智能体集中在一处，线程中途可以切换模型，每个线程可以在独立的 Git worktree 里工作，完成后一键生成 PR。",
          },
        ],
      },
      {
        title: "智能体与账号",
        items: [
          {
            q: "Berserk 是什么？",
            a: "N9 推荐的模型获取方式：位于 api.berserkapi.com:20898 的预付费模型网关。在 Settings → Providers 里登录后，N9 会为账号下的每个分组配好 Claude Code、Codex 和 N9 Harness，并在新线程中默认使用 Berserk。充值和计费由 Berserk 负责。",
          },
          {
            q: "NOEXP 是什么？",
            a: "另一个预付费模型网关，位于 ai.noexp.net，用法和 Berserk 相同：在 Settings → Providers 里登录后，N9 会为每个分组配好 Claude Code、Codex 和 N9 Harness。充值、退款和隐私以 ai.noexp.net/legal 上 NOEXP 的条款为准。",
          },
          {
            q: "能用我的 Claude Code 或 Codex 订阅吗？",
            a: "能。用智能体自己的 CLI 登录（例如 `claude auth login` 或 `codex login`），N9 会自动识别。",
          },
          {
            q: "能改用 API Key 或 OpenRouter 吗？",
            a: "能。在 Settings → Providers 里新增一个服务商实例，配置它自己的环境变量和端点即可，原有订阅配置不受影响。",
          },
          {
            q: "支持本地模型吗？",
            a: "不支持。N9 专注于前沿编程智能体。",
          },
          {
            q: "为什么我的智能体没显示出来？",
            a: "通常是它的 CLI 没安装、没登录，或者不在运行 N9 那台机器的 PATH 里。先在那台机器上登录；如果用了版本管理器，在 Settings → Providers 里设置 Binary path。",
          },
        ],
      },
      {
        title: "隐私与数据",
        items: [
          {
            q: "我的代码会发到 N9 的服务器吗？",
            a: "不会。代码和提示词直接从你的电脑发往你选择的服务商。",
          },
          {
            q: "N9 收集遥测数据吗？",
            a: "本构建不发送任何产品使用事件、崩溃报告或连接轨迹。",
          },
        ],
      },
      {
        title: "安装与平台",
        items: [
          {
            q: "N9 支持哪些系统？",
            a: "macOS、Windows 和 Linux，提供桌面应用和 CLI。Windows 上也可以在 WSL 里运行智能体。",
          },
          {
            q: "能从另一台机器使用 N9 吗？",
            a: "能。在运行智能体的那台机器上执行 `n9 up`，再通过局域网或 Tailscale 连接。",
          },
          {
            q: "Worktree 把磁盘占满了，怎么清理？",
            a: "在 Settings → Worktrees → Cleanup 里开启自动清理，或点击 Delete now。",
          },
        ],
      },
    ],
    docsCta: "还没解决？文档覆盖了每一项设置。",
    docsLink: "打开文档",
  },
  about: {
    title: "关于 N9：给你已在用的编程智能体一个客户端 | N9",
    description:
      "N9 是免费开源的 Claude Code、Codex 等编程智能体客户端，运行在你自己的电脑上，不转售 token。",
    breadcrumb: "关于",
    heading: "关于 N9",
    lead: "N9 是一个快速的统一界面，接入你已经付费的编程智能体。",
    paragraphs: [
      "每个编程智能体都自带一个终端或应用。一旦同时用上两个以上，你就得在窗口之间来回切换，上下文互不相通，同样的 Git 操作还要手动重复。",
      "N9 把所有智能体放在一处。它运行在你自己的电脑上，和你已登录的智能体直接对话，你的订阅和代码都留在原处。",
    ],
    principlesTitle: "我们坚持的原则",
    principles: [
      { lead: "订阅还是你的。", rest: "N9 从不转售 token，也不夹在你和服务商之间。" },
      { lead: "代码留在本地。", rest: "本构建无遥测、无托管中转。" },
      { lead: "速度就是功能。", rest: "我们持续测量，掉一帧都算 bug。" },
      { lead: "源码开放。", rest: "哪里不满意，直接改。" },
    ],
    contactTitle: "联系我们",
    contactBody: "问题、bug 和建议请提交到{link}。",
    contactLink: "问题追踪页",
  },
};
