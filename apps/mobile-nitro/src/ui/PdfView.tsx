import { msg } from "gt-i18n";
import { PdfView as NativePdfView } from "app-t4uikit";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { m } from "../i18n/messages.ts";
import { isPinnedUrl } from "../platform/nativeUrls.ts";

interface NativePdfProps extends SharedViewProps {
  url?: string;
  password?: string;
  initialPage?: number;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    PdfView: { view: NativePdfView; props: NativePdfProps };
  }
}

const NativePdfViewHost = registerView("PdfView", () => new NativePdfView(), {
  ...viewPropsSetters,
  url: (view, value) => {
    view.url = value ?? "";
  },
  password: (view, value) => {
    view.password = value ?? "";
  },
  initialPage: (view, value) => {
    view.initialPage = value ?? 1;
  },
});

export interface PdfViewProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly url: string;
  readonly password?: string;
  readonly initialPage?: number;
  readonly onLoadEnd?: (pageCount: number) => void;
  readonly onPasswordRequired?: (incorrect: boolean) => void;
  readonly onError?: (message: string) => void;
  readonly onLinkPress?: (url: string) => void;
}

export function PdfView(props: PdfViewProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  const [attach] = useState(() => (view: NativePdfView | null) => {
    if (view === null) return;
    view.setOnLoadEnd((count) => handlers.current.onLoadEnd?.(count));
    view.setOnPasswordRequired((incorrect) => handlers.current.onPasswordRequired?.(incorrect));
    view.setOnError((message) => handlers.current.onError?.(message));
    view.setOnLinkPress((url) => handlers.current.onLinkPress?.(url));
    return () => {
      view.setOnLoadEnd(undefined);
      view.setOnPasswordRequired(undefined);
      view.setOnError(undefined);
      view.setOnLinkPress(undefined);
    };
  });
  const pinned = isPinnedUrl(props.url);
  useEffect(() => {
    if (pinned) handlers.current.onError?.(m(msg("Not available over an encrypted connection.")));
  }, [pinned]);
  return (
    <NativePdfViewHost
      layout={props.layout}
      style={props.style}
      url={pinned ? "" : props.url}
      password={props.password ?? ""}
      initialPage={props.initialPage ?? 1}
      ref={attach}
    />
  );
}
