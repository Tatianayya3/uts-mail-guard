/**
 * Reto de ingeniería · escenario de acoplamiento y prueba de estrés multiagente.
 *
 * Ejecuta el código REAL de los dos agentes, sin red ni claves:
 * - Analista: `createAnalyzeEmail` (analysis-service) con el motor de reglas.
 * - Centinela: `createSentinel` (history-service) con su política real.
 * El entorno compartido (la tabla `mail_scans`, la pizarra `threat_domains` y
 * las alertas) se simula en memoria con las mismas reglas que el SQL de
 * `supabase/migrations/0006_agentes.sql`.
 *
 *   bun run reto:estres          (desde la raíz del repositorio)
 *
 * Cada línea muestra la hora del sistema operativo y el bloque del agente
 * (percepción, razón, memoria, planificación, actuación).
 */
import {
  emailSnapshotSchema,
  LIMITS,
  type AgentRun,
  type EmailSnapshot,
  type ScanAnalysis,
  type SentinelDecision,
  type ThreatDomain,
  type ThreatIntel,
  type ThreatLevel,
  type Verdict,
} from "@mail-guard/contracts";
import type { Logger } from "@mail-guard/service-kit";
import { createAnalyzeEmail } from "../../analysis-service/src/application/analyze-email";
import type { AnalysisCache } from "../../analysis-service/src/application/ports";
import { collectEvidence } from "../../analysis-service/src/domain/evidence";
import { heuristicScore } from "../../analysis-service/src/domain/scoring";
import { heuristicEngine } from "../../analysis-service/src/infrastructure/engines/heuristic.engine";
import {
  actionable,
  deliberate,
  DEFAULT_POLICY,
  priorityOf,
  targetLevel,
  type Observation,
  type SentinelPolicy,
} from "../src/agents/sentinel/policy";
import type { SentinelRepository } from "../src/agents/sentinel/ports";
import { createSentinel } from "../src/agents/sentinel/sentinel";

// ───────────────────────── Consola ─────────────────────────
const color = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const dim = color(90);
const bold = color(1);
const lime = color(93);
const cyan = color(96);
const red = color(91);
const green = color(92);
const amber = color(33);

const clock = () => {
  const d = new Date();
  const p = (n: number, l = 2) => String(n).padStart(l, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};
const AGENT = {
  analista: cyan("[ANALISTA ]"),
  centinela: lime("[CENTINELA]"),
  entorno: dim("[ENTORNO  ]"),
  sistema: bold("[SISTEMA  ]"),
} as const;
/**
 * `--solo=1-3` muestra solo esas iteraciones (las demás se ejecutan igual, en
 * silencio, porque cada una parte del estado que dejó la anterior).
 */
const only = process.argv
  .find((a) => a.startsWith("--solo="))
  ?.slice(7)
  .split("-")
  .map(Number);
let iteration = 0;
const visible = () =>
  !only || (iteration >= only[0]! && iteration <= (only[1] ?? only[0]!));
const log = (who: keyof typeof AGENT, block: string, message: string) => {
  if (!visible()) return;
  console.log(
    `${dim(clock())}  ${AGENT[who]} ${bold(block.padEnd(13))} ${message}`,
  );
};
const banner = (n: number, title: string) => {
  iteration = n;
  if (!visible()) return;
  console.log("");
  console.log(lime(`${clock()}  ═══ ITERACIÓN ${n} · ${title} ═══`));
};
const verdictText = (v: Verdict) =>
  ({
    safe: green("SEGURO"),
    suspicious: amber("SOSPECHOSO"),
    dangerous: red("PELIGROSO"),
    unknown: dim("SIN DATOS"),
  })[v];

/** Logger de los servicios: solo errores y avisos, en una línea. */
const serviceLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (event, data) =>
    log("sistema", "AVISO", `${event} ${JSON.stringify(data ?? {})}`),
  error: (event, data) =>
    log("sistema", "ERROR", red(`${event} ${JSON.stringify(data ?? {})}`)),
};

// ───────────────────────── Entorno compartido ─────────────────────────
type ScanRow = {
  profileId: string;
  domain: string;
  verdict: Verdict;
  model: string;
  at: Date;
};

/** Reloj simulado: permite «adelantar» días sin esperar. */
let simulatedNow = new Date();
const now = () => simulatedNow;

function createWorld(options: { observeLatencyMs?: number } = {}) {
  const scans: ScanRow[] = [];
  const threats = new Map<string, ThreatDomain>();
  const alerts: { profileId: string; domain: string; level: ThreatLevel }[] =
    [];
  const runs: AgentRun[] = [];
  let observeCalls = 0;

  const repo: SentinelRepository = {
    // Igual que sentinel_observations(): los veredictos «… + centinela» no
    // cuentan como reportes (el agente no se confirma a sí mismo).
    async observe(since) {
      observeCalls++;
      if (options.observeLatencyMs)
        await new Promise((r) => setTimeout(r, options.observeLatencyMs));
      const byDomain = new Map<
        string,
        Observation & { users: Set<string>; own: number }
      >();
      for (const s of scans) {
        if (s.at < since || !s.domain || s.domain === "desconocido") continue;
        const own = s.model.includes("centinela");
        const o = byDomain.get(s.domain) ?? {
          domain: s.domain,
          dangerousReports: 0,
          suspiciousReports: 0,
          safeReports: 0,
          affectedUsers: 0,
          lastSeenAt: s.at.toISOString(),
          users: new Set<string>(),
          own: 0,
        };
        if (s.verdict === "dangerous" && !own) o.dangerousReports++;
        if (s.verdict === "suspicious" && !own) o.suspiciousReports++;
        if (s.verdict === "safe") o.safeReports++;
        if (own) o.own++;
        o.users.add(s.profileId);
        o.affectedUsers = o.users.size;
        if (s.at.toISOString() > o.lastSeenAt)
          o.lastSeenAt = s.at.toISOString();
        byDomain.set(s.domain, o);
      }
      const result = [...byDomain.values()];
      for (const o of result.filter((o) => o.own > 0))
        log(
          "entorno",
          "FILTRO",
          `${o.domain}: ${o.own} análisis «+ centinela» ${o.own === 1 ? "no cuenta" : "no cuentan"} como reporte nuevo (el agente no se confirma a sí mismo)`,
        );
      return result.map(({ users: _u, own: _o, ...o }) => o);
    },
    async listThreats({ activeOnly } = {}) {
      return [...threats.values()].filter((t) => !activeOnly || t.active);
    },
    async upsertThreat(t) {
      threats.set(t.domain, t);
    },
    async retireThreat(domain) {
      const t = threats.get(domain);
      if (t) threats.set(domain, { ...t, active: false });
    },
    // Igual que sentinel_alert_exposed_users(): un aviso por usuario, dominio y nivel.
    async alertExposedUsers({ domain, level }) {
      const users = new Set(
        scans.filter((s) => s.domain === domain).map((s) => s.profileId),
      );
      let created = 0;
      for (const profileId of users) {
        if (
          alerts.some(
            (a) =>
              a.profileId === profileId &&
              a.domain === domain &&
              a.level === level,
          )
        )
          continue;
        alerts.push({ profileId, domain, level });
        created++;
      }
      return created;
    },
    async saveRun(run) {
      runs.unshift(run);
    },
    async listRuns(limit) {
      return runs.slice(0, limit);
    },
  };

  /** Lo que el gateway le entrega al Analista (GET /v1/agents/threats). */
  const threatFeed = (): ThreatIntel[] =>
    [...threats.values()]
      .filter((t) => t.active)
      .map((t) => ({
        domain: t.domain,
        level: t.level,
        reports: t.dangerousReports + t.suspiciousReports,
      }));

  return {
    scans,
    threats,
    alerts,
    runs,
    repo,
    threatFeed,
    observeCalls: () => observeCalls,
  };
}
type World = ReturnType<typeof createWorld>;

// ───────────────────────── Agente Analista ─────────────────────────
function createAnalyst(world: World) {
  const memory = new Map<string, ScanAnalysis>();
  let lastLookup: "hit" | "miss" = "miss";
  const cache: AnalysisCache = {
    async get(hash) {
      const hit = memory.get(hash) ?? null;
      lastLookup = hit ? "hit" : "miss";
      return hit;
    },
    async set(hash, value) {
      memory.set(hash, value);
    },
  };
  const analyzeEmail = createAnalyzeEmail({
    engine: heuristicEngine,
    cache,
    logger: serviceLogger,
    now,
  });

  /** Un ciclo del Analista: percibir → razonar → recordar → actuar. */
  return async function analyst(
    profileId: string,
    raw: EmailSnapshot,
    options: { useBoard?: boolean; save?: boolean } = {},
  ): Promise<ScanAnalysis | null> {
    const { useBoard = true, save = true } = options;
    const started = performance.now();

    // PERCEPCIÓN: la frontera valida el contrato (como el gateway).
    const parsed = emailSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      log(
        "analista",
        "PERCEPCIÓN",
        red(
          `${profileId} · entrada rechazada en la frontera: ${issue?.path.join(".")} ${issue?.message}`,
        ),
      );
      return null;
    }
    const email = parsed.data;
    log(
      "analista",
      "PERCEPCIÓN",
      `${profileId} · ${email.sender} · asunto ${email.subject.length} car. · cuerpo ${email.bodyText.length} car. · ${email.links.length} enlace(s)`,
    );

    // RAZÓN: reglas condición → acción sobre la evidencia objetiva.
    const evidence = collectEvidence(email);
    const rules = [
      evidence.lookalikeBrand && `imita «${evidence.lookalikeBrand}»`,
      evidence.displayNameBrand &&
        `nombre visible «${evidence.displayNameBrand}»`,
      evidence.riskyTld && "dominio de riesgo",
      evidence.urgency.length && `urgencia (${evidence.urgency.length})`,
      evidence.credentials.length &&
        `pide datos (${evidence.credentials.length})`,
      evidence.money.length && "dinero",
      evidence.links.some((l) => l.risk === "dangerous") &&
        `${evidence.links.filter((l) => l.risk === "dangerous").length} enlace(s) peligroso(s)`,
      !evidence.hasContent && "sin contenido",
    ].filter(Boolean);
    log(
      "analista",
      "RAZÓN",
      `${profileId} · reglas: ${rules.length ? rules.join(", ") : "nada raro"} → puntaje de reglas ${heuristicScore(evidence)}/100`,
    );

    // MEMORIA: caché por huella (corto plazo) + pizarra del Centinela (largo plazo).
    const board = useBoard ? world.threatFeed() : [];
    const result = await analyzeEmail(email, board);
    log(
      "analista",
      "MEMORIA",
      `${profileId} · caché ${lastLookup === "hit" ? green("acierto") : "fallo"} (huella ${result.analysis.emailHash?.slice(0, 8)}…) · pizarra: ${board.length} amenaza(s)${useBoard ? "" : dim(" (sin consultar)")}`,
    );

    // ACTUACIÓN: veredicto, puntaje y señales; el resultado se guarda.
    const a = result.analysis;
    const ms = (performance.now() - started).toFixed(1);
    log(
      "analista",
      "ACTUACIÓN",
      `${profileId} · ${verdictText(a.verdict)} ${a.trustScore}/100 · modelo «${a.model}» · ${ms} ms`,
    );
    if (save) {
      world.scans.push({
        profileId,
        domain: a.sender.domain,
        verdict: a.verdict,
        model: a.model,
        at: now(),
      });
      log(
        "entorno",
        "mail_scans",
        `+1 fila {${profileId}, ${a.sender.domain}, ${a.verdict}} · total ${world.scans.length}`,
      );
    }
    return a;
  };
}

// ───────────────────────── Agente Centinela ─────────────────────────
function describeRun(world: World, run: AgentRun, policy: SentinelPolicy) {
  const p = run.perceived;
  log(
    "centinela",
    "PERCEPCIÓN",
    `disparo «${run.trigger}» · ventana ${p.windowDays} d · ${p.scansObserved} análisis · ${p.domainsObserved} dominio(s) · ${p.knownThreats} creencia(s)`,
  );
  for (const d of run.decisions) {
    const tag =
      d.decision === "ignore"
        ? dim("descartar")
        : lime(
            {
              flag: "publicar",
              escalate: "escalar",
              refresh: "refrescar",
              retire: "retirar",
            }[d.decision],
          );
    log(
      "centinela",
      "RAZÓN",
      `${d.domain}: utilidad ${d.priority} → ${tag} · ${d.reason}`,
    );
  }
  if (run.decisions.length === 0)
    log("centinela", "RAZÓN", "ningún dominio alcanza el umbral");
  const chosen = actionable(run.decisions, policy);
  log(
    "centinela",
    "PLANIFICACIÓN",
    `cupo ${policy.maxActionsPerRun} acción(es) → plan: ${chosen.length ? chosen.map((d) => `${d.decision}(${d.domain})`).join(" → ") : "nada que hacer"}`,
  );
  for (const a of run.actions)
    log("centinela", "ACTUACIÓN", `${a.type} · ${a.domain} · ${a.detail}`);
  log(
    "centinela",
    "MEMORIA",
    `bitácora #${world.runs.length} (${run.id.slice(0, 8)}) · ${run.status} · pizarra: ${
      world
        .threatFeed()
        .map((t) => `${t.domain}=${t.level}`)
        .join(", ") || "vacía"
    }`,
  );
  log("centinela", "RESUMEN", run.summary);
}

// ───────────────────────── Correos de prueba ─────────────────────────
const phishing = (sender: string): EmailSnapshot => ({
  provider: "Gmail",
  sender,
  senderName: "Bancolombia",
  subject: "URGENTE: su cuenta será bloqueada",
  bodyText:
    "Verifique su cuenta en las próximas 24 horas ingresando su usuario y contraseña, o perderá el acceso.",
  links: ["http://192.168.10.20/login", "https://bit.ly/3xYz"],
});
const calm = (sender: string, n: number): EmailSnapshot => ({
  provider: "Outlook",
  sender,
  senderName: "Atención al cliente",
  subject: `Resumen de su mes #${n}`,
  bodyText:
    "Hola, le compartimos el resumen de movimientos del mes. Gracias por confiar en nosotros.",
  links: [],
});

// ───────────────────────── Escenario ─────────────────────────
async function main() {
  const started = performance.now();
  console.log(
    bold(
      `Mail Guard · reto multiagente · ${new Date().toLocaleString("es-CO")}`,
    ),
  );
  console.log(
    dim(
      `Analista: ${heuristicEngine.name} (determinista) · Centinela: umbrales ${DEFAULT_POLICY.dangerousThreshold}/${DEFAULT_POLICY.suspiciousThreshold}, cupo ${DEFAULT_POLICY.maxActionsPerRun}`,
    ),
  );

  const world = createWorld({ observeLatencyMs: 120 });
  const analyst = createAnalyst(world);
  const sentinel = createSentinel({
    repo: world.repo,
    logger: serviceLogger,
    now,
    manualCooldownMs: 0,
  });
  const CAMPAIGN = "alertas@bancolombla-seguridad.com";

  // 1 · El Analista actúa y cambia el entorno que percibe el Centinela.
  banner(1, "Ataque: 3 personas reciben el mismo phishing");
  for (const u of ["ana", "beto", "caro"]) await analyst(u, phishing(CAMPAIGN));

  // 2 · El Centinela percibe ese cambio, delibera y publica en la pizarra.
  banner(2, "El Centinela despierta por evento");
  describeRun(world, await sentinel.run("event"), DEFAULT_POLICY);
  log(
    "entorno",
    "agent_alerts",
    `${world.alerts.length} aviso(s): ${world.alerts.map((a) => a.profileId).join(", ")}`,
  );

  // 3 · Acoplamiento: la actuación del Centinela cambia lo que concluye el Analista.
  banner(3, "Acoplamiento: un correo tranquilo del mismo estafador");
  log(
    "sistema",
    "PRUEBA",
    "mismo correo, primero SIN la pizarra y luego CON ella",
  );
  const alone = await analyst("dani", calm(CAMPAIGN, 1), {
    useBoard: false,
    save: false,
  });
  const coupled = await analyst("dani", calm(CAMPAIGN, 1));
  if (alone && coupled)
    log(
      "sistema",
      "EFECTO",
      `${verdictText(alone.verdict)} ${alone.trustScore} → ${verdictText(coupled.verdict)} ${coupled.trustScore}: la salida del Centinela alteró la decisión del Analista`,
    );

  // 4 · Estrés: tres entradas anómalas al mismo tiempo + tres disparos simultáneos.
  banner(4, "Estrés: 3 entradas anómalas simultáneas");
  const huge: EmailSnapshot = {
    provider: "Gmail",
    sender: "promo@ofertas-flash.xyz",
    senderName: "PayPal Seguridad",
    subject: "¡Ganaste! ".repeat(50).slice(0, LIMITS.subject),
    bodyText:
      "Ingrese su contraseña y número de tarjeta para reclamar su premio urgente. "
        .repeat(400)
        .slice(0, LIMITS.bodyText),
    links: Array.from({ length: LIMITS.links }, (_, i) =>
      i % 3 === 0
        ? `http://10.0.${i}.1/pago`
        : i % 3 === 1
          ? `https://xn--pypal-4ve.com/${i}`
          : `https://bit.ly/p${i}`,
    ),
  };
  const empty: EmailSnapshot = {
    provider: "Outlook",
    sender: "nadie@vacio.co",
    subject: "",
    bodyText: "",
    links: [],
  };
  const oversized = {
    ...empty,
    sender: "spam@flood.co",
    bodyText: "A".repeat(LIMITS.bodyText + 1),
  };
  // Inundación de ruido: 40 reportes peligrosos de gmail.com (proveedor
  // masivo) y una tienda con reputación mixta.
  for (let i = 0; i < 40; i++)
    world.scans.push({
      profileId: `u${i % 15}`,
      domain: "gmail.com",
      verdict: "dangerous",
      model: "mail-guard-heuristics-v1",
      at: now(),
    });
  for (const [i, v] of (
    [
      "dangerous",
      "dangerous",
      "dangerous",
      "safe",
      "safe",
      "safe",
      "safe",
      "safe",
    ] as Verdict[]
  ).entries())
    world.scans.push({
      profileId: `t${i}`,
      domain: "tienda-mixta.com",
      verdict: v,
      model: "mail-guard-heuristics-v1",
      at: now(),
    });
  log(
    "entorno",
    "mail_scans",
    `+48 filas de ruido: 40 «peligroso» de gmail.com y 8 mixtos de tienda-mixta.com`,
  );
  const t0 = performance.now();
  await Promise.all([
    analyst("eva", huge),
    analyst("fer", empty),
    analyst("gabo", oversized as EmailSnapshot),
  ]);
  log(
    "sistema",
    "LATENCIA",
    `3 análisis simultáneos en ${(performance.now() - t0).toFixed(1)} ms`,
  );
  log(
    "sistema",
    "PRUEBA",
    "3 disparos del Centinela a la vez (evento, reloj y botón)",
  );
  const callsBefore = world.observeCalls();
  const concurrent = await Promise.all([
    sentinel.run("event"),
    sentinel.run("automatic"),
    sentinel.run("manual"),
  ]);
  const ids = new Set(concurrent.map((r) => r.id));
  log(
    "sistema",
    "CONCURRENCIA",
    `${ids.size === 1 ? green("1 solo ciclo") : red(`${ids.size} ciclos`)} (id ${[...ids].map((i) => i.slice(0, 8)).join(", ")}) · el sensor se leyó ${world.observeCalls() - callsBefore} vez`,
  );
  describeRun(world, concurrent[0]!, DEFAULT_POLICY);

  // 5 · Auditoría: conflicto de metas con el cupo lleno.
  banner(
    5,
    "Auditoría: campaña conocida creciendo vs. campaña nueva, cupo de 1 acción",
  );
  const tight: SentinelPolicy = { ...DEFAULT_POLICY, maxActionsPerRun: 1 };
  const world2 = createWorld();
  const analyst2 = createAnalyst(world2);
  const sentinel2 = createSentinel({
    repo: world2.repo,
    logger: serviceLogger,
    now,
    policy: tight,
    manualCooldownMs: 0,
  });
  for (const u of ["h1", "h2"])
    world2.scans.push({
      profileId: u,
      domain: "factura-dian.co",
      verdict: "dangerous",
      model: "mail-guard-heuristics-v1",
      at: now(),
    });
  describeRun(world2, await sentinel2.run("automatic"), tight);
  log(
    "sistema",
    "PRUEBA",
    "la campaña conocida sigue llegando a 6 personas más y aparece una NUEVA",
  );
  for (const u of ["h3", "h4", "h5", "h6", "h7", "h8"])
    world2.scans.push({
      profileId: u,
      domain: "factura-dian.co",
      verdict: "dangerous",
      model: "mail-guard-heuristics-v1",
      at: now(),
    });
  await analyst2("i1", phishing("premios@premio-claro.net"));
  await analyst2("i2", phishing("premios@premio-claro.net"));
  const observations = await world2.repo.observe(
    new Date(now().getTime() - 30 * 86_400_000),
  );
  const decisions = deliberate(
    observations,
    await world2.repo.listThreats(),
    now(),
    tight,
  );
  const legacy: SentinelDecision[] = decisions
    .filter((d) => d.decision !== "ignore")
    .slice(0, 1);
  for (const o of observations)
    log(
      "centinela",
      "RAZÓN",
      `${o.domain}: nivel ${targetLevel(o, tight)} · utilidad = 3·${o.dangerousReports} + ${o.suspiciousReports} + 2·${o.affectedUsers} − 2·${o.safeReports} = ${priorityOf(o)}`,
    );
  log(
    "centinela",
    "PLANIFICACIÓN",
    red(
      `ANTES del ajuste (solo utilidad): ${legacy.map((d) => `${d.decision}(${d.domain})`).join("")} → premio-claro.net espera 30 min y nadie es avisado`,
    ),
  );
  log(
    "centinela",
    "PLANIFICACIÓN",
    green(
      `DESPUÉS (metas: detectar > mantener): ${actionable(decisions, tight)
        .map((d) => `${d.decision}(${d.domain})`)
        .join("")}`,
    ),
  );
  describeRun(world2, await sentinel2.run("event"), tight);
  log(
    "entorno",
    "agent_alerts",
    `avisados de premio-claro.net: ${
      world2.alerts
        .filter((a) => a.domain === "premio-claro.net")
        .map((a) => a.profileId)
        .join(", ") || "nadie"
    }`,
  );

  // 6 · Memoria de largo plazo: 31 días sin reportes.
  banner(6, "31 días después: el Centinela olvida lo que ya no se ve");
  simulatedNow = new Date(simulatedNow.getTime() + 31 * 86_400_000);
  log(
    "sistema",
    "RELOJ",
    `reloj del agente adelantado a ${simulatedNow.toISOString().slice(0, 10)}`,
  );
  describeRun(world, await sentinel.run("automatic"), DEFAULT_POLICY);
  const after = await analyst("dani", calm(CAMPAIGN, 2), { save: false });
  if (after)
    log(
      "sistema",
      "EFECTO",
      `sin la campaña en la pizarra, el correo tranquilo vuelve a ${verdictText(after.verdict)} ${after.trustScore}`,
    );

  console.log("");
  console.log(
    bold(
      `${clock()}  Fin · ${(performance.now() - started).toFixed(0)} ms · ${world.runs.length + world2.runs.length} ciclos del Centinela · ${world.scans.length + world2.scans.length} filas en mail_scans`,
    ),
  );
}

await main();
