// 职责：官网唯一的品牌与渠道配置——域名、发布者、源码仓库、可选外部渠道。上线前只需改这一个文件。
// 边界：被 astro.config、vercel.ts、页面、SEO、llms.txt、robots、security.txt 读取；本文件不得 import 任何站内模块
// （Berserk 网关地址取自 @n9tools/contracts 的唯一常量，与客户端同源）。
// 不变量：未配置（undefined）的渠道一律不渲染、不进结构化数据、不生成重定向；禁止在别处硬编码域名或渠道 URL。

import { BERSERK_GATEWAY_ORIGIN } from "@n9tools/contracts/berserk-origin";

/** 条款与隐私政策的签约主体。四项必须是网站经营者自己的真实信息。 */
export interface LegalEntity {
  /** 公司或个人的法定名称。 */
  entity: string;
  /** 注册或通信地址；不公开则省略。 */
  address?: string;
  /** 有人查收的联系邮箱。 */
  email: string;
  /** 适用法律的地区，例如“中国香港”。 */
  governingLaw: string;
  /** 生效日期，YYYY-MM-DD。 */
  effectiveDate: string;
}

export interface SiteConfig {
  /** 正式域名，带协议、不带尾斜杠。 */
  origin: string;
  /** 产品名，出现在标题、OG 与结构化数据中。 */
  name: string;
  /** 发布者（个人或组织），出现在页脚版权与 Organization 结构化数据中。 */
  publisher: string;
  /** GitHub `owner/repo`：决定源码链接、Releases 下载与星标数。 */
  repository: string;
  /** 安全漏洞报告邮箱；未设置时 security.txt 改指向仓库 Security 页。 */
  securityEmail?: string;
  /** 页脚展示的开源许可证名称；未设置则不展示。 */
  license?: { name: string; url: string };
  /** 未填写时不生成条款和隐私政策页面，也不显示它们的链接。 */
  legal?: LegalEntity;
  channels: {
    iosAppStore?: string;
    googlePlay?: string;
    discord?: string;
    /** X/Twitter 账号，不带 @。 */
    x?: string;
    /** 托管网页版地址。 */
    webApp?: string;
    /** npm 包名，用于 `npx <pkg>@latest`。 */
    npmPackage?: string;
  };
  /** 是否提供 `curl | sh` 安装脚本（由 scripts/stage-install-scripts.mjs 拷到站点根目录）。 */
  installScripts: boolean;
}

// 以下均为上线前要替换的占位值。`.example` 是 RFC 2606 保留域名，不会解析到任何真实站点。
export const SITE = {
  origin: "https://n9.example",
  name: "N9",
  publisher: "N9",
  repository: "your-github-name/n9",
  securityEmail: undefined,
  license: undefined,
  legal: undefined,
  channels: {
    iosAppStore: undefined,
    googlePlay: undefined,
    discord: undefined,
    x: undefined,
    webApp: undefined,
    npmPackage: undefined,
  },
  // 仓库 scripts/install.{sh,ps1} 仍硬编码上游仓库与域名白名单；改成你的发布源后再开。
  installScripts: false,
} satisfies SiteConfig as SiteConfig;

export const SITE_HOST = new URL(SITE.origin).host;
export const GITHUB_REPOSITORY_URL = `https://github.com/${SITE.repository}`;
export const IOS_APP_STORE_URL = SITE.channels.iosAppStore;
export const ANDROID_PLAY_STORE_URL = SITE.channels.googlePlay;
export const DISCORD_URL = SITE.channels.discord;
export const X_URL = SITE.channels.x ? `https://x.com/${SITE.channels.x}` : undefined;
export const NPM_PACKAGE_URL = SITE.channels.npmPackage
  ? `https://www.npmjs.com/package/${SITE.channels.npmPackage}`
  : undefined;
export const HAS_MOBILE_APPS = Boolean(IOS_APP_STORE_URL || ANDROID_PLAY_STORE_URL);

export const BERSERK_URL = BERSERK_GATEWAY_ORIGIN;
/** Berserk's host as copy shows it ("top up at <host>"). */
export const BERSERK_HOST = new URL(BERSERK_GATEWAY_ORIGIN).host;
