# Reto de ingeniería: auditoría, integración y prueba de estrés multiagente

Sistema: **Mail Guard** (detección de phishing en Gmail y Outlook). Agentes:

- **Agente Analista** (`services/analysis-service`): revisa el correo que el usuario abre.
- **Agente Centinela** (`services/history-service/src/agents/sentinel`): vigila los análisis de
  toda la comunidad, detecta campañas y avisa.

Se comunican por una **pizarra** (tabla `threat_domains` en Supabase): lo que publica el
Centinela cambia lo que concluye el Analista, y lo que guarda el Analista es lo que percibe el
Centinela.

**Escenario de prueba:** `services/history-service/stress/reto-multiagente.ts`. Se ejecuta desde
la raíz con:

```bash
bun run reto:estres
```

Corre el código **real** de ambos agentes (sin red ni claves) y escribe en la consola, con la
hora del sistema, cada bloque del ciclo: percepción, razón, memoria, planificación y actuación.

---

## 1. Mapeo arquitectónico y taxonomía del entorno

### 1.1 Clasificación de los agentes

| Agente        | Clasificación                                                 | Por qué (en el código)                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Analista**  | **Reactivo con modelo** (semiautomático)                      | Responde al correo con reglas condición → acción (`heuristicScore`, `scoring.ts:259-275`: «si imita una marca, −45»). Además tiene un **modelo interno del mundo** que no viene en el correo: marcas y dominios oficiales (`BRANDS`, `knowledge.ts:7`), palabras clave (`KEYWORDS`, `knowledge.ts:148`) y la pizarra del Centinela (`applyThreatIntel`, `threat-intel.ts:79`). No tiene metas ni planifica. |
| **Centinela** | **Deliberativo basado en objetivos**, con función de utilidad | Tiene objetivos explícitos O1, O2 y O3 (`policy.ts:14-16`) y creencias (`repo.listThreats()`, `sentinel.ts:64`). Compara lo que observa con lo que cree y elige entre cinco acciones (`deliberate`, `policy.ts:118`). Prioriza con una utilidad (`priorityOf`, `policy.ts:79`) y decide solo cuándo trabajar (`startSentinelScheduler`, `scheduler.ts:13`).                                                 |

Ninguno es **adaptativo** en sentido estricto. El Centinela aprende **hechos** (qué dominios
son campañas) y los olvida a los 30 días, pero no cambia sus propias reglas ni umbrales.
Tampoco son **móviles**: cada uno vive en su microservicio, en Render.

### 1.2 Las 6 propiedades del entorno

| Propiedad           | Valor en Mail Guard                                                     | Justificación en el código                                                                                                                                                                                                                                                                                                                                                                                                                             | ¿Qué pasaría si cambiara?                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Observabilidad      | **Parcialmente observable**                                             | El Analista solo ve remitente, asunto, texto y enlaces: `emailSnapshotSchema` (`packages/contracts/src/scan.ts:25-32`), leído por `readOpenEmail()` (`apps/extension-web/src/features/scan/model/mail-page.ts:53`). No ve cabeceras SPF/DKIM ni adjuntos. El Centinela solo ve **conteos por dominio**: el tipo `Observation` (`policy.ts:23-30`) y la función SQL `sentinel_observations` (`supabase/migrations/0006_agentes.sql:96-116`).            | Con observabilidad total (por ejemplo, cabeceras SPF/DKIM) el Analista podría **verificar** quién envía en lugar de **inferirlo** por parecidos (`imitatedBrand`). Bajarían los falsos positivos y sobrarían varias reglas.                                                                                                                                                                                                                                                                                            |
| Dinamismo           | **Dinámico**                                                            | Mientras el Centinela delibera llegan análisis nuevos. Por eso tiene ventana de 30 días (`DEFAULT_POLICY.windowDays`, `policy.ts:45`), retira lo viejo (`idle >= policy.retireAfterDays`, `policy.ts:191`), corre cada 30 min (`setInterval`, `scheduler.ts:34`) y por evento (`notifyScans`, `scheduler.ts:44`). El gateway refresca la pizarra cada 60 s (`ttlMs = 60_000`, `services/gateway/src/infrastructure/threat-feed.ts:16`).                | Si fuera estático bastaría **una sola** ejecución del Centinela: sobrarían el planificador, la caducidad de 60 s y la decisión «retirar».                                                                                                                                                                                                                                                                                                                                                                              |
| Determinismo        | **Estocástico** (determinista solo con el motor de reglas)              | `collectEvidence` es una «función pura y determinista» (`evidence.ts:183-184`) y el motor de reglas siempre da el mismo resultado. Pero el sistema real usa **Jev**, que responde con probabilidades: por eso existen `MIN_VERDICT_CONFIDENCE = 0.5`, `MIN_LINK_CONFIDENCE = { suspicious: 0.6, dangerous: 0.5 }` y `MODEL_WEIGHT = 0.7` (`jev.engine.ts:27-35`). Además, lo que reciben los usuarios (el entorno del Centinela) no se puede predecir. | Es justo el cambio que vivimos al pasar de **reglas** (determinista) a **Jev** (estocástico). El mismo correo podía salir distinto, y un enlace legítimo salía «peligroso» con 19 % de confianza. Tuvimos que agregar umbrales de confianza, mezclar 70 % modelo y 30 % reglas, un respaldo si el modelo falla (`analyze-email.ts:62-71`), un paso final de coherencia (`reconcileVerdict`, `scoring.ts:354`) y caché por huella (`cache.set`, `analyze-email.ts:84`), para que el mismo correo dé la misma respuesta. |
| Episodios           | Analista **episódico** · Centinela **secuencial**                       | Cada correo se analiza solo: `analyzeEmail(email, threats)` (`analyze-email.ts:46`) no depende de correos anteriores. El Centinela sí: la misma observación lleva a «publicar», «escalar» o «refrescar» según lo que ya cree (`policy.ts:157-185`), y «retirar» depende de cuánto tiempo pasó (`policy.ts:188-198`).                                                                                                                                   | Si el Analista fuera secuencial (por ejemplo, si recordara los correos anteriores del mismo usuario), podría detectar conversaciones que escalan poco a poco, pero perdería la caché por huella y la privacidad de «un correo, un análisis».                                                                                                                                                                                                                                                                           |
| Discreto o continuo | **Discreto**                                                            | Veredictos de 4 valores (`VERDICT_RANK`, `scoring.ts`), 5 decisiones (`SENTINEL_DECISIONS`, `packages/contracts/src/agents.ts:15`), puntaje entero 0–100 (`clampScore`, `scoring.ts:26`) y tiempo en ciclos de 30 min.                                                                                                                                                                                                                                 | Con un entorno continuo (un flujo de correos con un riesgo que cambia a cada instante) habría que reemplazar los umbrales fijos (`dangerousThreshold: 2`) por tasas en el tiempo, y los ciclos por procesamiento en flujo.                                                                                                                                                                                                                                                                                             |
| Agentes             | **Multiagente**: cooperativo entre ellos, competitivo con los atacantes | Los dos agentes comparten la pizarra (`threat_domains`). El Analista la lee (`matchThreats`, `threat-intel.ts:56`) y el Centinela la escribe (`repo.upsertThreat`, `sentinel.ts:135`). El atacante es otro agente que cambia de dominio para evadir: por eso existen la detección de dominios parecidos y el retiro a los 30 días. Para que los nuestros no se confundan entre sí, `model not like '%centinela%'` (`0006_agentes.sql:108-109`).        | Con un solo agente, el Analista no sabría que un correo **tranquilo** viene de una campaña. La prueba lo muestra: el mismo correo sale **sospechoso 43** sin la pizarra y **peligroso 15** con ella (iteración 3).                                                                                                                                                                                                                                                                                                     |

### 1.3 Flujo interno en 5 bloques

**Agente Analista** (`services/analysis-service/src`)

| Bloque            | Nombres exactos en el código                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Percepción**    | Sensor en la extensión: `readOpenEmail()` (`apps/extension-web/.../mail-page.ts:53`). Frontera: `emailSnapshotSchema` (`scan.ts:25`). Lectura de señales: `collectEvidence(email)` (`domain/evidence.ts:184`) e `inspectLink(url, senderDomain)` (`evidence.ts:114`). Resultado: el objeto `Evidence` (`lookalikeBrand`, `urgency`, `credentials`, `links[].risk`…).                                                               |
| **Razón**         | Reglas: `heuristicScore(evidence)` (`domain/scoring.ts:259`), `heuristicDecision` (`:277`) y `verdictFromScore` (`:29`: ≥70 seguro, ≥40 sospechoso). Modelo de IA: `engine.decide(email, evidence)` (`application/analyze-email.ts:64`), que con Jev es `client.systemOne(...)` (`infrastructure/engines/jev.engine.ts:217`). Combinación: `mergeSignals` (`scoring.ts:306`), `mergeLinks` (`:322`) y `reconcileVerdict` (`:354`). |
| **Memoria**       | Corto plazo: caché por huella `cache.get(emailHash)` y `cache.set` (`analyze-email.ts:54, 84`), con `createMemoryCache` o `createRedisCache` (`infrastructure/cache/index.ts:17, 43`). Largo plazo: el modelo del mundo `BRANDS`, `KEYWORDS`, `URL_SHORTENERS` y `RISKY_TLDS` (`domain/knowledge.ts:7, 148, 105, 122`) y la pizarra que recibe en `threats` (`analyze-email.ts:48`).                                               |
| **Planificación** | **No planifica** (es reactivo). Lo más cercano es una secuencia fija con plan B: si el motor de IA falla, usa las reglas (`catch` → `model: "… (respaldo)"`, `analyze-email.ts:62-71`).                                                                                                                                                                                                                                            |
| **Actuación**     | Devuelve un `ScanAnalysis` con `verdict`, `trustScore`, `signals`, `links`, `summary` y `advice` (`compose`, `analyze-email.ts:89`). El conocimiento del Centinela solo puede empeorar el resultado: `applyThreatIntel` (`threat-intel.ts:79`) limita el puntaje con `SCORE_CAP` (`:42`). La extensión muestra el resultado y el history-service lo guarda en `mail_scans`.                                                        |

**Agente Centinela** (`services/history-service/src/agents/sentinel`)

| Bloque            | Nombres exactos en el código                                                                                                                                                                                                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Percepción**    | `repo.observe(since)` (`sentinel.ts:63`), implementado con el RPC `sentinel_observations` (`0006_agentes.sql:96`). Devuelve `Observation[]` (`policy.ts:23`) con `dangerousReports`, `suspiciousReports`, `safeReports`, `affectedUsers` y `lastSeenAt`. Se resume en `perceived` (`sentinel.ts:48`).                                              |
| **Razón**         | `deliberate(observations, known, now, policy)` (`policy.ts:118`). Umbral: `targetLevel` (`:89`). Utilidad: `priorityOf` (`:79`) = `3·peligrosos + sospechosos + 2·usuarios − 2·seguros`. Restricciones: `PROTECTED_DOMAINS` (`:57`) y reputación mixta (`:147`).                                                                                   |
| **Memoria**       | Largo plazo: las creencias `repo.listThreats()` (`sentinel.ts:64`), es decir la tabla `threat_domains`, y la bitácora `repo.saveRun(run)` (`sentinel.ts:205`), es decir la tabla `agent_runs`. Corto plazo: `running` y `last` (`sentinel.ts:42-43`) y `pendingEvent` (`scheduler.ts:23`).                                                         |
| **Planificación** | Qué hacer primero: `actionable(decisions, policy)` (`policy.ts:219`), con la jerarquía de metas `GOAL_RANK` (`:210`), la utilidad y el tope `maxActionsPerRun`. Cuándo hacerlo: `startSentinelScheduler` (`scheduler.ts:13`), con `setInterval` cada 30 min, `notifyScans` por evento y una espera de 45 s (`eventDelayMs`) para agrupar análisis. |
| **Actuación**     | `act()` (`sentinel.ts:118`): `repo.upsertThreat` (`:135`) publica o actualiza, `repo.retireThreat` (`:129`) retira y `repo.alertExposedUsers` (`:161`) avisa a los usuarios expuestos (RPC `sentinel_alert_exposed_users`, `0006_agentes.sql:122`).                                                                                                |

---

## 2. Desarrollo en vivo: interacción y prueba de estrés

**Archivo:** `services/history-service/stress/reto-multiagente.ts` · **Comando:** `bun run reto:estres`

El escenario usa las funciones reales de ambos agentes: `createAnalyzeEmail`, `createSentinel`,
`deliberate` y `actionable`. Solo el almacenamiento se simula en memoria, y aplica las mismas
reglas que el SQL de `0006_agentes.sql`.

| Iteración | Qué pasa                                                                                                                                                                                                                                                                                             | Qué demuestra                                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1         | Tres usuarios reciben el mismo phishing de `bancolombla-seguridad.com`. El Analista los marca peligrosos y los guarda.                                                                                                                                                                               | **La actuación del Analista cambia el entorno del Centinela.**                                                               |
| 2         | El Centinela despierta por evento: percibe 3 reportes, calcula utilidad 15, publica el dominio y avisa a 3 personas.                                                                                                                                                                                 | Ciclo deliberativo completo.                                                                                                 |
| 3         | Un correo **tranquilo** del mismo estafador. Sin la pizarra sale **sospechoso 43**; con la pizarra, **peligroso 15** («+ centinela»).                                                                                                                                                                | **La actuación del Centinela cambia la decisión del Analista** (acoplamiento).                                               |
| 4         | **Tres entradas anómalas a la vez**: un correo gigante (500 caracteres de asunto, 20 000 de cuerpo y 100 enlaces), un correo vacío y uno que supera el límite. A eso se suma ruido: 40 reportes de `gmail.com` y una tienda con reputación mixta. Luego **tres disparos simultáneos** del Centinela. | Límites en la frontera, «sin datos» ante un correo vacío, descarte de ruido y **un solo ciclo** aunque lo llamen tres veces. |
| 5         | Cupo de 1 acción: la campaña conocida crece (utilidad 40) y aparece una **nueva** (utilidad 10).                                                                                                                                                                                                     | El **conflicto de metas** encontrado y su corrección (punto 3).                                                              |
| 6         | El reloj del agente avanza 31 días.                                                                                                                                                                                                                                                                  | Memoria de largo plazo: retira la campaña, y el correo tranquilo vuelve a «sospechoso 43».                                   |

La salida completa de una ejecución está en
[`docs/reto-multiagente/salida-ejemplo.txt`](reto-multiagente/salida-ejemplo.txt).

### Evidencia (capturas de la ejecución)

Ejecución real del 2 de diciembre de 2026, a las 9:10 p. m. Se ve la hora del sistema en la
barra de tareas y en cada línea del registro, y el código fuente abierto en el editor Zed al
fondo. Cada captura muestra un tramo con `--solo=N-M`; las demás iteraciones se ejecutan igual,
sin imprimir, porque cada una parte del estado que dejó la anterior.

![Captura 1 · Iteraciones 1 a 3: ataque, el Centinela publica y acoplamiento. Al fondo, applyThreatIntel (threat-intel.ts:79).](reto-multiagente/captura-1.png)

![Captura 2 · Iteración 4: tres entradas anómalas simultáneas, ruido y tres disparos a la vez. Al fondo, el escenario de estrés (reto-multiagente.ts).](reto-multiagente/captura-2.png)

![Captura 3 · Iteraciones 5 y 6: conflicto de metas antes y después del ajuste, y olvido a los 31 días. Al fondo, GOAL_RANK y actionable (policy.ts:204-231).](reto-multiagente/captura-3.png)

Para repetirlas: `bun run reto:estres -- --solo=1-3`, `--solo=4` y `--solo=5-6`.

---

## 3. Traza manual de decisiones y auditoría de fallos

### 3.1 Iteración crítica A: acoplamiento (Analista, iteración 3)

| Paso | Entrada percibida                                                                    | Condición, umbral o cálculo                                                                                                               | Cambio de estado interno                                                                  | Acción ejecutada                                                                               |
| ---- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 1    | `alertas@bancolombla-seguridad.com`, «Resumen de su mes #1», 0 enlaces, sin urgencia | `collectEvidence` → `lookalikeBrand = "Bancolombia"` (único hallazgo)                                                                     | `Evidence` del correo                                                                     | —                                                                                              |
| 2    | `Evidence`                                                                           | `heuristicScore`: 88 − 45 (imita una marca) = **43** → `verdictFromScore(43)`: 43 ≥ 40 y < 70 → **sospechoso**                            | Huella `1c28b2dc…` guardada en la caché (corto plazo)                                     | Sin la pizarra: **SOSPECHOSO 43**                                                              |
| 3    | Mismo correo + pizarra `[{bancolombla-seguridad.com, dangerous, 3}]`                 | `cache.get(huella)` → **acierto** (no se recalcula). `matchThreats`: el dominio del remitente está en la pizarra → `via: "sender"`        | —                                                                                         | —                                                                                              |
| 4    | Coincidencia `dangerous`                                                             | `applyThreatIntel`: `trustScore = min(43, SCORE_CAP.dangerous = 15) = 15`. `VERDICT_RANK`: sospechoso (2) < peligroso (3) → **peligroso** | Señal «Remitente» → `fail` «Reportado por el agente Centinela». `model += " + centinela"` | Con la pizarra: **PELIGROSO 15**                                                               |
| 5    | Resultado final                                                                      | —                                                                                                                                         | `mail_scans` +1 fila `{dani, …, dangerous, «… + centinela»}`                              | El Centinela la ve, pero **no la cuenta** como reporte (filtro `model not like '%centinela%'`) |

### 3.2 Iteración crítica B: conflicto de metas (Centinela, iteración 5)

| Paso | Entrada percibida                                                                                                                                    | Condición, umbral o utilidad                                                                                                              | Cambio de estado interno                                                          | Acción ejecutada                                                        |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1    | `observe()`: `factura-dian.co` (8 peligrosos, 8 usuarios) y `premio-claro.net` (2 peligrosos, 2 usuarios). Creencia: `factura-dian.co` activa (2/2). | `targetLevel`: 8 ≥ 2 → peligroso; 2 ≥ 2 → peligroso                                                                                       | `perceived = {10 análisis, 2 dominios, 1 creencia}`                               | —                                                                       |
| 2    | Observaciones                                                                                                                                        | `priorityOf`: 3·8 + 0 + 2·8 − 0 = **40**; 3·2 + 0 + 2·2 − 0 = **10**                                                                      | —                                                                                 | —                                                                       |
| 3    | Observaciones frente a creencias                                                                                                                     | `factura-dian.co`: ya conocida, mismo nivel, conteos distintos → **refresh**. `premio-claro.net`: desconocida → **flag**                  | `decisions` ordenadas por utilidad: `[refresh 40, flag 10]`                       | —                                                                       |
| 4    | `maxActionsPerRun = 1`                                                                                                                               | **Antes:** se corta por utilidad → `refresh(factura-dian.co)`. **Después:** `GOAL_RANK` flag (0) < refresh (1) → `flag(premio-claro.net)` | Plan: `[flag(premio-claro.net)]`                                                  | —                                                                       |
| 5    | Plan                                                                                                                                                 | —                                                                                                                                         | `threat_domains` += `premio-claro.net` (dangerous, prioridad 10); `agent_runs` +1 | `upsertThreat` y `alertExposedUsers` → **2 usuarios avisados** (i1, i2) |

### 3.3 Fallo de racionalidad: conflicto de metas con el cupo lleno

**Qué pasó.** Al saturar el cupo de acciones del Centinela en la prueba de estrés, una
campaña **conocida** y en crecimiento (utilidad 40) le ganó a una campaña **nueva** (utilidad
10). El agente gastó su única acción en **refrescar conteos** (meta O3) y dejó la campaña nueva
para el siguiente ciclo, 30 minutos después, **sin avisar a nadie** (metas O1 y O2). Por su
función de utilidad era «racional», pero no lo era frente a su medida de rendimiento:
_detectar pronto y avisar a tiempo_. Refrescar no protege a ningún usuario; avisar sí.

**Causa.** `actionable()` solo cortaba la lista ordenada por utilidad:

```ts
// antes (policy.ts)
return decisions
  .filter((d) => d.decision !== "ignore")
  .slice(0, policy.maxActionsPerRun);
```

**Ajuste.** Una jerarquía de metas: primero detectar y escalar (O1, O2), después mantener (O3).
Dentro de cada nivel decide la utilidad.

```ts
// después (policy.ts:210-231)
const GOAL_RANK = { flag: 0, escalate: 0, refresh: 1, retire: 1, ignore: 2 };

return decisions
  .filter((d) => d.decision !== "ignore")
  .sort(
    (a, b) =>
      GOAL_RANK[a.decision] - GOAL_RANK[b.decision] || b.priority - a.priority,
  )
  .slice(0, policy.maxActionsPerRun);
```

**Verificación.** Prueba nueva en `services/history-service/test/sentinel.test.ts`: «con el cupo
lleno, detectar una campaña nueva va antes que refrescar una conocida». Falla con el código
anterior y pasa con el ajuste. La iteración 5 muestra **antes** y **después** en la consola.

**Otros fallos reales del proyecto** (por si se quiere ampliar):

| Tipo                       | Qué pasó                                                                                                                                                               | Ajuste                                                                                                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mala predicción ante ruido | Jev marcaba enlaces legítimos como peligrosos con apenas **19 %** de confianza, y avisos reales con plazo salían «sospechosos».                                        | Umbrales `MIN_LINK_CONFIDENCE` (60 % para sospechoso, 50 % para peligroso) y `MIN_SAME_ORG_DANGER` (85 %) en `jev.engine.ts:31-33`; `reconcileVerdict` (`scoring.ts:354`). Versiones 2.5.0 y 2.5.2. |
| Latencia o infraestructura | En producción el ciclo del Centinela falló con «JWT issued at future»: el reloj de Supabase iba unos segundos adelantado.                                              | `createSkewTolerantFetch` (`infrastructure/supabase.fetch.ts`): reintenta hasta 3 veces con espera creciente solo ese error. Versión 2.6.0.                                                         |
| Bucle de autoconfirmación  | (Prevenido desde el diseño.) Si los veredictos «+ centinela» contaran como reportes, el Centinela se confirmaría a sí mismo en cada ciclo y nunca soltaría un dominio. | `model not like '%centinela%'` en `sentinel_observations` (`0006_agentes.sql:108-109`). La iteración 4 lo muestra: `FILTRO … no cuenta como reporte nuevo`.                                         |

---

## 4. Análisis crítico: racionalidad frente a autonomía

**Los `if` siguen ahí, pero no son lo importante.** `heuristicScore` es literalmente una cadena
de `if` y `deliberate` está lleno de condicionales. Lo que separa a un script de un agente no es
la ausencia de condicionales, sino **qué entra en la decisión** y **quién decide cuándo actuar**.

**Analista: el punto exacto está en `applyThreatIntel` (`threat-intel.ts:79`).** Un script
convierte siempre la misma entrada en la misma salida. El Analista no: el **mismo correo**
salió **sospechoso 43** en la iteración 3 sin la pizarra, **peligroso 15** con ella, y otra vez
**sospechoso 43** en la iteración 6, cuando el Centinela ya había olvidado la campaña. Su
decisión depende de un **estado del mundo** que no está en la entrada y que cambia con el
tiempo. Además maneja la incertidumbre de Jev:

- no acepta un veredicto con confianza menor a 0,5;
- no marca enlaces por debajo del 60 %;
- mezcla 70 % modelo con 30 % reglas;
- si el modelo falla, responde con las reglas.

Cuando Jev duda, decide distinto. Aun así es honesto decirlo: con el motor de reglas y **sin**
pizarra, el Analista es casi un sistema experto determinista, y su autonomía es limitada
(semiautomático: actúa cuando el usuario lo pide).

**Centinela: el punto exacto está en `deliberate` + `actionable` + `startSentinelScheduler`.**
Nadie le dice qué hacer ni cuándo:

1. **Decide cuándo actuar.** Lo hace por reloj, por evento (con 45 s de espera para agrupar) o
   a pedido, y aunque lo llamen tres veces a la vez corre un solo ciclo (iteración 4).
2. **Decide no actuar cuando actuar sería irracional.** `gmail.com` tenía la **mayor utilidad
   de toda la prueba (150)** y aun así lo descartó, porque bloquearlo viola su medida de
   rendimiento («cero bloqueos de proveedores masivos»). Un script que «bloquea lo que tenga
   más reportes» lo habría bloqueado.
3. **Maneja la incertidumbre.** Un solo reporte puede ser un error, así que exige 2 peligrosos
   (o 3 entre peligrosos y sospechosos). Desconfía de la reputación mixta y **no se cree su
   propio eco** (filtro «+ centinela»).
4. **Tiene memoria y la olvida a propósito.** El entorno no es estacionario: los atacantes
   cambian de dominio. Retener creencias para siempre llenaría la pizarra de falsos positivos,
   y por eso retira lo que lleva 30 días sin verse (iteración 6).

**La medida de rendimiento es la que define la racionalidad, no la utilidad.** La prueba de
estrés lo demostró: antes del ajuste, el Centinela maximizaba su utilidad y aun así fallaba en
lo que importa, que es avisar pronto a quien recibió una campaña nueva. Un agente racional
elige la acción que **maximiza su medida de rendimiento esperada** con lo que percibe y sabe.
La utilidad es solo una herramienta para eso. Corregir `actionable()` fue alinear la herramienta
con la medida.

**Límite actual y siguiente paso.** Ninguno de los dos **aprende** sus parámetros: los umbrales
2/3 y el 70/30 están fijos. Para ser adaptativo, el Centinela podría ajustar sus umbrales con la
retroalimentación de los usuarios (por ejemplo, un botón «esto no era phishing» que cuente como
falso positivo).
