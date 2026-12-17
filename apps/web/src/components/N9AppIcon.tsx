// The production icon, as GitHub shows the N9 app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/n9-black-web-apple-touch-180.png";

export function N9AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
