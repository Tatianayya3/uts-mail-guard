/**
 * `fetch` para los clientes de Supabase con la clave secreta.
 *
 * Con las claves nuevas (`sb_secret_…`), Supabase cambia la clave por un JWT
 * de corta vida en su propio gateway. Si el reloj de ese gateway va unos
 * segundos adelantado respecto a la base, PostgREST rechaza el token con 401
 * `PGRST303` «JWT issued at future». Es un desfase pasajero del lado de
 * Supabase: un reintento corto, con un token nuevo, pasa.
 */
const CLOCK_SKEW = /PGRST303|issued at future/i;

export function createSkewTolerantFetch(
  options: {
    attempts?: number;
    delayMs?: number;
    fetch?: typeof fetch;
    onRetry?: (attempt: number) => void;
  } = {},
): typeof fetch {
  const attempts = options.attempts ?? 3;
  const delayMs = options.delayMs ?? 1000;
  const baseFetch = options.fetch ?? fetch;

  const skewed = async (response: Response) =>
    response.status === 401 && CLOCK_SKEW.test(await response.clone().text());

  return (async (...[input, init]: Parameters<typeof fetch>) => {
    for (let attempt = 1; ; attempt++) {
      // supabase-js pasa la URL como texto y el cuerpo en `init` (un string),
      // así que la misma petición se puede repetir tal cual.
      const response = await baseFetch(input, init);
      if (attempt >= attempts || !(await skewed(response))) return response;
      options.onRetry?.(attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }) as typeof fetch;
}
