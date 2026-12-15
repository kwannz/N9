// 职责：首页评价轮播的数据源。
// 边界：纯数据；头像放 public/pfps/<handle>.webp。
// 不变量：只放本产品真实用户的公开发言并附原链接；列表为空或未设用户数时首页整段不渲染。
export type Tweet = {
  handle: string;
  content: string;
  excerpt?: string;
  link: string;
};

/** 首页"超过 N 名开发者"里的 N；只填可核实的真实数字。 */
export const ENDORSEMENT_USER_COUNT: number | undefined = undefined;

export const tweets: Tweet[] = [];
