/** The server's inline-HTML policy (`Content-Security-Policy: sandbox …`) as an iframe sandbox. */
export const HTML_SANDBOX = "allow-scripts allow-forms allow-popups allow-downloads";

export const SANDBOXED_HTML_OVERFLOW_MESSAGE = "n9-html-render-overflow";

const escapeAttribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * A local copy carries no CSP header, so the page runs in an opaque-origin iframe instead. Frame
 * messages are relayed to React Native, and the host's own `window.postMessage` to the frame.
 */
export function sandboxedHtmlDocument(html: string, firstMessage?: unknown): string {
  const first = JSON.stringify(firstMessage ?? null).replace(/</g, "\\u003c");
  const overflow = JSON.stringify(SANDBOXED_HTML_OVERFLOW_MESSAGE);
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0;height:100%;background:transparent}iframe{border:0;display:block;width:100%;height:100%}</style></head>
<body><iframe id="page" sandbox="${HTML_SANDBOX}" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(html)}"></iframe>
<script>(function(){
var frame=document.getElementById("page"),first=${first};
var send=function(m){var h=window.ReactNativeWebView;if(h)h.postMessage(JSON.stringify(m));};
frame.addEventListener("load",function(){if(first!==null)frame.contentWindow.postMessage(first,"*");});
window.addEventListener("message",function(e){
  if(e.source===window){frame.contentWindow.postMessage(e.data,"*");return;}
  if(e.source!==frame.contentWindow)return;
  var p=e.data&&e.data.params;
  if(p&&typeof p.height==="number")send({type:${overflow},x:false,y:p.height>window.innerHeight+1});
  send(e.data);
});
})();</script></body></html>`;
}
