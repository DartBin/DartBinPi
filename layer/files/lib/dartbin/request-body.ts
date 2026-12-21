import { readBodyWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";

/**
 * The two helpers the desktop routes used from an older pi-web:
 * a bounded JSON read on top of the current `readBodyWithinLimit`.
 */
export async function readRequestBytesWithinLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new RequestBodyTooLargeError();
  return readBodyWithinLimit(request, maxBytes);
}

export async function parseJsonWithinLimit(request: Request, maxBytes: number): Promise<unknown | null> {
  const bytes = await readRequestBytesWithinLimit(request, maxBytes);
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}
