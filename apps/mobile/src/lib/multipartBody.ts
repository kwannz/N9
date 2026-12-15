export interface MultipartFile {
  readonly field: string;
  readonly fileName: string;
  readonly type: string;
  readonly bytes: Uint8Array;
}

// The HTML form-data rules for names inside a quoted header value.
const quoted = (value: string) =>
  value.replace(/"/g, "%22").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/**
 * A `multipart/form-data` body as bytes. React Native's FormData holds file URIs that only its
 * native fetch can read, so a body sent through the E2EE tunnel is built here.
 */
export function multipartBody(
  files: ReadonlyArray<MultipartFile>,
  boundary: string,
): { readonly body: Uint8Array<ArrayBuffer>; readonly contentType: string } {
  const encoder = new TextEncoder();
  const parts = files.flatMap((file) => [
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(file.field)}"; filename="${quoted(file.fileName)}"\r\nContent-Type: ${file.type.replace(/[\r\n]/g, "")}\r\n\r\n`,
    ),
    file.bytes,
    encoder.encode("\r\n"),
  ]);
  parts.push(encoder.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}
