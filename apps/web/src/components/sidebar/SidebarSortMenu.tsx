// 职责：侧栏三个分区 + 菜单共用的 “Sort by” 单选组。
// 边界：只负责外观与选择回调；选项文案由调用方翻译后传入，排序结果由各分区自行计算。
// 不变量：回调只会收到传入选项中的值。
import { T } from "gt-react";
import type { ReactNode } from "react";

import {
  MenuGroup,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
} from "../ui/menu";

export function SidebarSortMenu<Value extends string>(props: {
  readonly value: Value;
  readonly options: readonly { readonly value: Value; readonly label: ReactNode }[];
  readonly onChange: (value: Value) => void;
}) {
  return (
    <MenuGroup>
      <MenuGroupLabel>
        <T>Sort by</T>
      </MenuGroupLabel>
      <MenuRadioGroup
        value={props.value}
        onValueChange={(value) => {
          const option = props.options.find((candidate) => candidate.value === value);
          if (option) props.onChange(option.value);
        }}
      >
        {props.options.map(({ value, label }) => (
          <MenuRadioItem key={value} value={value}>
            <span className="flex items-center justify-between gap-3">
              {label}
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </MenuGroup>
  );
}
