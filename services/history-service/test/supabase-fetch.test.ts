/**
 * Desfase de reloj de Supabase: «JWT issued at future» (PGRST303) se
 * reintenta; cualquier otro error se devuelve tal cual.
 */
import { describe, expect, test } from "bun:test";
import { createSkewTolerantFetch } from "../src/infrastructure/supabase.fetch";

const skew = () =>
  Response.json(
    { code: "PGRST303", message: "JWT issued at future" },
    { status: 401 },
  );

function scripted(responses: (() => Response)[]) {
  let calls = 0;
  const fetch = (async () =>
    responses[calls++]!()) as unknown as typeof globalThis.fetch;
  return { fetch, calls: () => calls };
}

describe("createSkewTolerantFetch", () => {
  test("reintenta el desfase de reloj y devuelve la respuesta buena", async () => {
    const base = scripted([skew, skew, () => Response.json([{ ok: true }])]);
    const retries: number[] = [];
    const fetch = createSkewTolerantFetch({
      fetch: base.fetch,
      delayMs: 1,
      onRetry: (attempt) => retries.push(attempt),
    });
    const response = await fetch("https://x.supabase.co/rest/v1/rpc/f");
    expect(response.status).toBe(200);
    expect(base.calls()).toBe(3);
    expect(retries).toEqual([1, 2]);
  });

  test("tras agotar los intentos devuelve el último error", async () => {
    const base = scripted([skew, skew, skew]);
    const fetch = createSkewTolerantFetch({ fetch: base.fetch, delayMs: 1 });
    const response = await fetch("https://x.supabase.co/rest/v1/t");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "PGRST303" });
    expect(base.calls()).toBe(3);
  });

  test("otro 401 (clave inválida) no se reintenta", async () => {
    const base = scripted([
      () => Response.json({ message: "Invalid API key" }, { status: 401 }),
    ]);
    const fetch = createSkewTolerantFetch({ fetch: base.fetch, delayMs: 1 });
    expect((await fetch("https://x.supabase.co/rest/v1/t")).status).toBe(401);
    expect(base.calls()).toBe(1);
  });
});
