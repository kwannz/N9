import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function N9Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 90 / 71;
  return (
    <Svg
      accessibilityLabel="N9"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="5 14 90 71"
    >
      <ThemedPath
        fillRule="evenodd"
        d="M8 14H20V21H28V28H72V21H80V14H92V36H95V76H82V85H18V76H5V36H8ZM21 45V67H79V45ZM31 50H41V62H31ZM59 50H69V62H59Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
