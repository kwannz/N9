import { withStreamBodies } from "./streamResponse";

globalThis.Response = withStreamBodies(globalThis.Response);
