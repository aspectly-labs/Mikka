/**
 * Explicit discriminated-union readers for untrusted HTTP request and response bodies.
 *
 * Callers inspect `result.ok` and map parse failures to their exact route contract
 * (400, 403, 409, 422, or optional-body defaults) without silent `.catch(() => null)` swallowing.
 */

export async function readJsonBodyResult(
  request: Pick<Request, 'json'>,
): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await request.json() }
  } catch (error) {
    return { ok: false, error }
  }
}

export async function readFormDataResult(
  body: Pick<Request, 'formData'>,
): Promise<{ ok: true; value: FormData } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await body.formData() }
  } catch (error) {
    return { ok: false, error }
  }
}
