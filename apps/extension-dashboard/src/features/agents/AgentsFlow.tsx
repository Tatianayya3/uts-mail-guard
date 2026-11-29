"use client";

import {
  Bell,
  Bot,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Database,
  Network,
  Pause,
  Play,
  Puzzle,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  Timer,
  User,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@mail-guard/ui";

/**
 * Flujo animado de los agentes: una secuencia de escenas que ilumina, paso a
 * paso, quién actúa y por dónde viaja la información. El diagrama vive en un
 * lienzo de 1080 × 620; los nodos son HTML posicionados en porcentaje sobre
 * un SVG con las conexiones, así escala con el ancho del contenedor.
 */

const VIEW = { w: 1080, h: 620 };

type NodeId =
  | "user"
  | "ext"
  | "gw"
  | "analyst"
  | "verdict"
  | "history"
  | "board"
  | "clock"
  | "sentinel"
  | "alerts";

type FlowNode = {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  hint: string;
  icon: LucideIcon;
  chips?: string[];
};

const NODES: Record<NodeId, FlowNode> = {
  user: {
    x: 90,
    y: 125,
    w: 160,
    h: 78,
    title: "Tú",
    hint: "Gmail · Outlook",
    icon: User,
  },
  ext: {
    x: 290,
    y: 125,
    w: 160,
    h: 78,
    title: "Extensión",
    hint: "Escanear correo",
    icon: Puzzle,
  },
  gw: {
    x: 495,
    y: 125,
    w: 170,
    h: 78,
    title: "Gateway",
    hint: "Conecta los servicios",
    icon: Network,
  },
  analyst: {
    x: 745,
    y: 125,
    w: 200,
    h: 112,
    title: "Agente Analista",
    hint: "Reactivo basado en modelo",
    icon: ScanSearch,
    chips: ["Reglas", "Jev", "Pizarra"],
  },
  verdict: {
    x: 985,
    y: 125,
    w: 150,
    h: 78,
    title: "Veredicto",
    hint: "Puntaje y consejo",
    icon: ShieldAlert,
  },
  history: {
    x: 495,
    y: 335,
    w: 180,
    h: 78,
    title: "Historial",
    hint: "Resultados guardados",
    icon: Database,
  },
  board: {
    x: 745,
    y: 335,
    w: 200,
    h: 78,
    title: "Pizarra compartida",
    hint: "Estafas conocidas",
    icon: ClipboardList,
  },
  clock: {
    x: 165,
    y: 520,
    w: 200,
    h: 78,
    title: "Disparadores",
    hint: "30 min · evento · botón",
    icon: Timer,
  },
  sentinel: {
    x: 495,
    y: 520,
    w: 230,
    h: 112,
    title: "Agente Centinela",
    hint: "Deliberativo por objetivos",
    icon: Bot,
    chips: ["Percibir", "Deliberar", "Actuar"],
  },
  alerts: {
    x: 985,
    y: 520,
    w: 150,
    h: 78,
    title: "Alertas",
    hint: "A los expuestos",
    icon: Bell,
  },
};

type Side = "l" | "r" | "t" | "b";
const DIR: Record<Side, [number, number]> = {
  l: [-1, 0],
  r: [1, 0],
  t: [0, -1],
  b: [0, 1],
};

function anchor(id: NodeId, side: Side): [number, number] {
  const n = NODES[id];
  const [dx, dy] = DIR[side];
  return [n.x + (dx * n.w) / 2, n.y + (dy * n.h) / 2];
}

/** Curva cúbica que sale y entra perpendicular al borde de cada nodo. */
function edgePath(
  from: NodeId,
  fs: Side,
  to: NodeId,
  ts: Side,
  bend = 40,
): string {
  const [x0, y0] = anchor(from, fs);
  const [x3, y3] = anchor(to, ts);
  const [ax, ay] = DIR[fs];
  const [bx, by] = DIR[ts];
  const c1 = [x0 + ax * bend, y0 + ay * bend];
  const c2 = [x3 + bx * bend, y3 + by * bend];
  return `M${x0} ${y0} C${c1[0]} ${c1[1]} ${c2[0]} ${c2[1]} ${x3} ${y3}`;
}

const EDGES = {
  "user-ext": edgePath("user", "r", "ext", "l", 20),
  "ext-gw": edgePath("ext", "r", "gw", "l", 20),
  "gw-analyst": edgePath("gw", "r", "analyst", "l", 20),
  "board-analyst": edgePath("board", "t", "analyst", "b", 30),
  "analyst-verdict": edgePath("analyst", "r", "verdict", "l", 15),
  "verdict-user": edgePath("verdict", "t", "user", "t", 75),
  "gw-history": edgePath("gw", "b", "history", "t", 40),
  "history-sentinel": edgePath("history", "b", "sentinel", "t", 30),
  "clock-sentinel": edgePath("clock", "r", "sentinel", "l", 20),
  "sentinel-board": edgePath("sentinel", "r", "board", "b", 90),
  "sentinel-alerts": edgePath("sentinel", "r", "alerts", "l", 60),
} as const;
type EdgeId = keyof typeof EDGES;

type Scene = {
  title: string;
  agent: "analyst" | "sentinel" | "both";
  text: string;
  /** El concepto de clase que ilustra la escena. */
  term?: string;
  nodes: NodeId[];
  edges: EdgeId[];
  chips?: string[];
  verdict?: string;
};

const SCENES: Scene[] = [
  {
    title: "Abres un correo",
    agent: "analyst",
    text: "Te llega un correo que te parece raro. Pulsas el botón «Escanear correo» de la extensión.",
    term: "Semiautomático: el agente actúa cuando tú se lo pides.",
    nodes: ["user", "ext"],
    edges: ["user-ext"],
  },
  {
    title: "La extensión lo envía a revisar",
    agent: "analyst",
    text: "Toma lo importante del correo: quién lo envía, el asunto, el texto y los enlaces. Los archivos adjuntos nunca salen de tu correo.",
    term: "Sensores: lo que el agente puede «ver».",
    nodes: ["ext", "gw"],
    edges: ["ext-gw"],
  },
  {
    title: "El Analista busca pistas de estafa",
    agent: "analyst",
    text: "¿El remitente se hace pasar por un banco o una empresa? ¿Los enlaces llevan a sitios raros? También le pregunta a Jev, nuestra inteligencia artificial, si el correo te presiona o te pide datos.",
    term: "Reactivo: reglas del tipo «si pasa esto, entonces…».",
    nodes: ["gw", "analyst"],
    edges: ["gw-analyst"],
    chips: ["Reglas", "Jev"],
  },
  {
    title: "Revisa la lista de estafas conocidas",
    agent: "analyst",
    text: "Consulta las estafas que el Centinela ya descubrió en la comunidad. Así sabe cosas que el correo, por sí solo, no muestra.",
    term: "Basado en modelo: decide con lo que ve y con lo que ya sabe.",
    nodes: ["board", "analyst"],
    edges: ["board-analyst"],
    chips: ["Pizarra"],
  },
  {
    title: "Te da el resultado",
    agent: "analyst",
    text: "Te dice si el correo es seguro, sospechoso o peligroso, con una nota de 0 a 100 y un consejo claro de qué hacer.",
    term: "Actuadores: la forma en que el agente responde.",
    nodes: ["analyst", "verdict", "user"],
    edges: ["analyst-verdict", "verdict-user"],
    verdict: "Peligroso · 12",
  },
  {
    title: "El resultado se guarda",
    agent: "both",
    text: "Queda en tu historial. Si el correo era peligroso, eso le avisa al Centinela que hay algo que revisar.",
    term: "Evento: algo que pone en marcha al otro agente.",
    nodes: ["gw", "history"],
    edges: ["gw-history"],
  },
  {
    title: "El Centinela se activa solo",
    agent: "sentinel",
    text: "Nadie tiene que pulsar nada: se activa cada 30 minutos y cuando llega un correo peligroso. Un administrador también puede activarlo con un botón.",
    term: "Automático: el agente actúa por sí mismo.",
    nodes: ["clock", "sentinel"],
    edges: ["clock-sentinel"],
  },
  {
    title: "Observa a toda la comunidad",
    agent: "sentinel",
    text: "Cuenta cuántas personas recibieron correos peligrosos de cada dirección (por ejemplo, @banco-falso.com). Nunca lee lo que dicen los correos.",
    term: "Percibir: reunir información del entorno.",
    nodes: ["history", "sentinel"],
    edges: ["history-sentinel"],
    chips: ["Percibir"],
  },
  {
    title: "Decide qué hacer",
    agent: "sentinel",
    text: "Compara lo que ve con lo que ya sabía. Si varias personas recibieron estafas de la misma dirección, concluye que es una campaña. Atiende primero lo más grave.",
    term: "Deliberativo: piensa y elige antes de actuar.",
    nodes: ["sentinel"],
    edges: [],
    chips: ["Deliberar"],
  },
  {
    title: "Avisa a todos",
    agent: "sentinel",
    text: "Agrega la campaña a la lista de estafas conocidas y envía una alerta a las personas que recibieron esos correos.",
    term: "Actuar: cambiar el entorno para cumplir su objetivo.",
    nodes: ["sentinel", "board", "alerts"],
    edges: ["sentinel-board", "sentinel-alerts"],
    chips: ["Actuar"],
  },
  {
    title: "Trabajan en equipo",
    agent: "both",
    text: "Si te llega otro correo del mismo estafador, aunque se vea inofensivo, el Analista lo reconoce gracias al Centinela y te avisa que es peligroso.",
    term: "Sistema multiagente: los agentes comparten lo que saben.",
    nodes: ["user", "ext", "gw", "board", "analyst", "verdict"],
    edges: [
      "user-ext",
      "ext-gw",
      "gw-analyst",
      "board-analyst",
      "analyst-verdict",
    ],
    chips: ["Pizarra"],
    verdict: "Peligroso · Centinela",
  },
];

const AGENT_LABEL = {
  analyst: "Agente Analista",
  sentinel: "Agente Centinela",
  both: "Los dos agentes",
} as const;

const STEP_MS = 4200;
/** Por debajo de esta escala el texto deja de leerse: se desplaza de lado. */
const MIN_SCALE = 0.6;

/** Escala para que un lienzo de `width` px quepa en el contenedor. */
function useFitScale(width: number, min: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const available = entry?.contentRect.width ?? width;
      setScale(Math.max(min, Math.min(1, available / width)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [width, min]);
  return [ref, scale] as const;
}

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(onChange: () => void) {
  const query = window.matchMedia(REDUCED_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_QUERY).matches,
    () => false,
  );
}

export default function AgentsFlow() {
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const reduced = usePrefersReducedMotion();
  const [frameRef, scale] = useFitScale(VIEW.w, MIN_SCALE);
  const scene = SCENES[step]!;
  const last = SCENES.length - 1;

  useEffect(() => {
    if (!playing) return;
    const id = window.setTimeout(() => {
      if (step >= last) setPlaying(false);
      else setStep(step + 1);
    }, STEP_MS);
    return () => window.clearTimeout(id);
  }, [playing, step, last]);

  // Lo que ya se recorrió queda tenue; lo de la escena actual, encendido.
  const visitedNodes = new Set(SCENES.slice(0, step).flatMap((s) => s.nodes));
  const visitedEdges = new Set(SCENES.slice(0, step).flatMap((s) => s.edges));
  const activeNodes = new Set(scene.nodes);
  const activeEdges = new Set(scene.edges);
  const activeChips = new Set(scene.chips ?? []);

  const go = (next: number) => setStep(Math.max(0, Math.min(last, next)));
  const togglePlay = () => {
    if (!playing && step >= last) setStep(0);
    setPlaying(!playing);
  };

  return (
    <section
      aria-label="Flujo animado de los agentes"
      className="flex min-w-0 flex-col gap-5 rounded-2xl border border-guard-surface-raised bg-guard-surface-card/60 p-5 md:p-6"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white">
            Cómo funcionan los agentes
          </h3>
          <p className="mt-1 text-xs text-guard-text-muted">
            Recorre el flujo paso a paso o pulsa reproducir.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <IconButton
            label="Paso anterior"
            onClick={() => go(step - 1)}
            disabled={step === 0}
          >
            <ChevronLeft className="h-4 w-4" />
          </IconButton>
          <button
            type="button"
            onClick={togglePlay}
            className="inline-flex h-9 items-center gap-2 rounded-full bg-guard-accent px-4 text-xs font-semibold text-black transition hover:bg-guard-accent-bright"
          >
            {playing ? (
              <Pause className="h-4 w-4" />
            ) : (
              <Play className="h-4 w-4" />
            )}
            {playing ? "Pausar" : step >= last ? "Repetir" : "Reproducir"}
          </button>
          <IconButton
            label="Paso siguiente"
            onClick={() => go(step + 1)}
            disabled={step === last}
          >
            <ChevronRight className="h-4 w-4" />
          </IconButton>
          <IconButton
            label="Volver al inicio"
            onClick={() => {
              setPlaying(false);
              setStep(0);
            }}
          >
            <RotateCcw className="h-4 w-4" />
          </IconButton>
        </div>
      </header>

      {/* Diagrama: un lienzo fijo que se escala al ancho disponible (sin
          recortar textos). En pantallas muy angostas se desplaza de lado. */}
      <div ref={frameRef} className="-mx-1 overflow-x-auto px-1 pb-1">
        <div
          className="relative mx-auto"
          style={{ width: VIEW.w * scale, height: VIEW.h * scale }}
        >
          <div
            className="absolute left-0 top-0 origin-top-left"
            style={{
              width: VIEW.w,
              height: VIEW.h,
              transform: `scale(${scale})`,
            }}
          >
            <svg
              viewBox={`0 0 ${VIEW.w} ${VIEW.h}`}
              className="absolute inset-0 h-full w-full"
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="flow-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0 L10 5 L0 10 z" fill="#c8d400" />
                </marker>
                <marker
                  id="flow-arrow-dim"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0 L10 5 L0 10 z" fill="#3a3a3a" />
                </marker>
                <filter
                  id="flow-glow"
                  x="-50%"
                  y="-50%"
                  width="200%"
                  height="200%"
                >
                  <feGaussianBlur stdDeviation="4" />
                </filter>
              </defs>

              <Lane
                y={30}
                h={200}
                label="AGENTE ANALISTA · semiautomático"
                active={scene.agent !== "sentinel"}
              />
              <Lane
                y={440}
                h={165}
                label="AGENTE CENTINELA · automático"
                active={scene.agent !== "analyst"}
              />

              {(Object.keys(EDGES) as EdgeId[]).map((id) => {
                const active = activeEdges.has(id);
                const visited = visitedEdges.has(id);
                return (
                  <g key={id}>
                    {active && (
                      <path
                        d={EDGES[id]}
                        fill="none"
                        stroke="#c8d400"
                        strokeOpacity={0.35}
                        strokeWidth={8}
                        filter="url(#flow-glow)"
                      />
                    )}
                    <path
                      d={EDGES[id]}
                      fill="none"
                      stroke={
                        active ? "#c8d400" : visited ? "#c8d40055" : "#3a3a3a"
                      }
                      strokeWidth={active ? 2.5 : 1.5}
                      strokeDasharray={
                        active ? "8 6" : visited ? undefined : "4 6"
                      }
                      markerEnd={
                        active || visited
                          ? "url(#flow-arrow)"
                          : "url(#flow-arrow-dim)"
                      }
                      className={
                        active && !reduced ? "animate-flow-dash" : undefined
                      }
                      style={{ transition: "stroke 400ms, stroke-width 400ms" }}
                    />
                    {active && !reduced && (
                      <circle key={`${id}-${step}`} r={5} fill="#e4f132">
                        <animateMotion
                          dur="1.6s"
                          repeatCount="indefinite"
                          path={EDGES[id]}
                        />
                      </circle>
                    )}
                  </g>
                );
              })}
            </svg>

            {(Object.keys(NODES) as NodeId[]).map((id) => (
              <FlowNodeBox
                key={id}
                node={NODES[id]}
                state={
                  activeNodes.has(id)
                    ? "active"
                    : visitedNodes.has(id)
                      ? "visited"
                      : "idle"
                }
                activeChips={activeNodes.has(id) ? activeChips : new Set()}
                badge={
                  id === "verdict" && activeNodes.has(id)
                    ? scene.verdict
                    : undefined
                }
              />
            ))}
          </div>
        </div>
      </div>

      {/* Narración de la escena actual: grande y en lenguaje cotidiano. */}
      <div
        key={step}
        aria-live="polite"
        className="animate-flow-caption flex gap-4 rounded-xl border border-guard-accent/25 bg-black/30 p-4 md:p-5"
      >
        <span
          aria-hidden="true"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-guard-accent text-base font-bold text-black"
        >
          {step + 1}
        </span>
        <div className="min-w-0">
          <p className="text-xs font-semibold text-guard-accent">
            {AGENT_LABEL[scene.agent]} · paso {step + 1} de {SCENES.length}
          </p>
          <p className="mt-1 text-lg font-semibold leading-snug text-white md:text-xl">
            {scene.title}
          </p>
          <p className="mt-2 max-w-3xl text-[15px] leading-relaxed text-white/85 md:text-base">
            {scene.text}
          </p>
          {scene.term && (
            <p className="mt-3 inline-block rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-[13px] leading-snug text-guard-text-muted">
              <span className="mr-1.5 font-semibold text-guard-accent">
                En clase:
              </span>
              {scene.term}
            </p>
          )}
        </div>
      </div>

      {/* Línea de tiempo: cada punto es una escena. */}
      <ol className="flex gap-1.5" aria-label="Pasos">
        {SCENES.map((s, i) => (
          <li key={s.title} className="flex-1">
            <button
              type="button"
              onClick={() => go(i)}
              title={`${i + 1}. ${s.title}`}
              aria-label={`Ir al paso ${i + 1}: ${s.title}`}
              aria-current={i === step ? "step" : undefined}
              className="group block w-full py-1.5"
            >
              <span
                className={cn(
                  "relative block h-1.5 overflow-hidden rounded-full transition-colors",
                  i < step
                    ? "bg-guard-accent/60"
                    : "bg-white/10 group-hover:bg-white/20",
                )}
              >
                {i === step && (
                  <span
                    key={`${step}-${playing}`}
                    className={cn(
                      "absolute inset-y-0 left-0 rounded-full bg-guard-accent",
                      playing && !reduced ? "animate-flow-progress" : "w-full",
                    )}
                    style={
                      playing && !reduced
                        ? { animationDuration: `${STEP_MS}ms` }
                        : undefined
                    }
                  />
                )}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Lane({
  y,
  h,
  label,
  active,
}: {
  y: number;
  h: number;
  label: string;
  active: boolean;
}) {
  return (
    <g style={{ transition: "opacity 400ms" }} opacity={active ? 1 : 0.45}>
      <rect
        x={8}
        y={y}
        width={VIEW.w - 16}
        height={h}
        rx={18}
        fill="#ffffff"
        fillOpacity={0.025}
        stroke="#ffffff"
        strokeOpacity={0.06}
      />
      <text
        x={26}
        y={y + h - 12}
        fill="#c8c8ad"
        fontSize={12}
        fontWeight={700}
        letterSpacing={1.5}
      >
        {label}
      </text>
    </g>
  );
}

function FlowNodeBox({
  node,
  state,
  activeChips,
  badge,
}: {
  node: FlowNode;
  state: "active" | "visited" | "idle";
  activeChips: Set<string>;
  badge?: string;
}) {
  const Icon = node.icon;
  return (
    <div
      className={cn(
        "absolute flex flex-col justify-center rounded-xl border px-2.5 py-2 transition-all duration-500",
        state === "active" &&
          "z-10 scale-[1.04] border-guard-accent bg-[#22240f] shadow-[0_0_28px_-4px_rgba(200,212,0,0.55)]",
        state === "visited" && "border-guard-accent/30 bg-guard-surface-raised",
        state === "idle" &&
          "border-white/10 bg-guard-surface-raised opacity-55",
      )}
      style={{
        left: node.x - node.w / 2,
        top: node.y - node.h / 2,
        width: node.w,
        height: node.h,
      }}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors duration-500",
            state === "active"
              ? "bg-guard-accent text-black"
              : "bg-white/5 text-guard-text-muted",
          )}
        >
          <Icon className="h-4 w-4" strokeWidth={2.25} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="truncate text-[13px] font-semibold leading-tight text-white">
            {node.title}
          </p>
          <p className="truncate text-[10.5px] leading-tight text-guard-text-muted">
            {node.hint}
          </p>
        </div>
      </div>
      {node.chips && (
        <div className="mt-2 flex gap-1">
          {node.chips.map((chip) => (
            <span
              key={chip}
              className={cn(
                "flex-1 truncate rounded-md border px-1 py-0.5 text-center text-[10.5px] font-semibold transition-all duration-500",
                activeChips.has(chip)
                  ? "border-guard-accent bg-guard-accent text-black"
                  : "border-white/10 bg-white/5 text-guard-text-muted",
              )}
            >
              {chip}
            </span>
          ))}
        </div>
      )}
      {badge && (
        <span className="animate-flow-caption absolute -bottom-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-red-400/40 bg-red-500/20 px-2 py-0.5 text-[10.5px] font-semibold text-red-200">
          {badge}
        </span>
      )}
    </div>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-white/10 text-guard-text-muted transition hover:border-guard-accent/40 hover:text-white disabled:opacity-30 disabled:hover:border-white/10 disabled:hover:text-guard-text-muted"
    >
      {children}
    </button>
  );
}
