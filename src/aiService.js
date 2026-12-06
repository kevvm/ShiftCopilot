/*
 * Integración con la API REST de Google Gemini.
 * - generarSql: traduce una pregunta en lenguaje natural a SQL (SQLite).
 * - explicarResultados: resumen ejecutivo de la tabla obtenida.
 * - generarActaTurno: redacción del acta de cambio de turno.
 *
 * Esta capa NO ejecuta SQL ni lo valida: eso lo hace server.js con sqlGuard.js.
 */

const MODELO = process.env.AI_MODEL || 'gemini-3.5-flash-lite';
const URL_API = `https://generativelanguage.googleapis.com/v1beta/models/${MODELO}:generateContent`;
const TIEMPO_MAXIMO_MS = 30000;
const REINTENTOS = [1000, 3000]; // esperas (ms) antes del 2.º y 3.er intento
const MAX_FILAS_CONTEXTO = 50;

const ESQUEMA_BD = `
Base de datos SQLite de una planta de manufactura.

Tabla produccion_turnos (un registro por línea, turno y día):
- id INTEGER PRIMARY KEY
- fecha TEXT (formato 'YYYY-MM-DD')
- turno TEXT: 'Matutino' | 'Vespertino' | 'Nocturno'
- linea_produccion TEXT: 'Línea 1' | 'Línea 2' | 'Línea 3' (con tilde en la Í)
- supervisor TEXT
- tiempo_planificado_min INTEGER (normalmente 480)
- tiempo_operativo_min INTEGER (planificado menos paros)
- meta_unidades INTEGER
- unidades_producidas INTEGER
- unidades_defectuosas INTEGER

Tabla paros_equipo (paros vinculados a un turno):
- id INTEGER PRIMARY KEY
- turno_id INTEGER (FK a produccion_turnos.id)
- equipo TEXT
- categoria_falla TEXT (p. ej. 'Mecánica', 'Eléctrica', 'Cambio de formato', 'Falta de material')
- minutos_paro INTEGER
- descripcion TEXT

Fórmulas (al agregar, suma numeradores y denominadores antes de dividir):
- Disponibilidad = SUM(tiempo_operativo_min) / SUM(tiempo_planificado_min)
- Rendimiento = SUM(unidades_producidas) / SUM(tiempo_operativo_min * 1.0 * meta_unidades / tiempo_planificado_min)
- Calidad = SUM(unidades_producidas - unidades_defectuosas) / SUM(unidades_producidas)
- OEE = Disponibilidad * Rendimiento * Calidad
- Scrap Rate = SUM(unidades_defectuosas) / SUM(unidades_producidas)
- MTTR = SUM(minutos_paro) / COUNT(*) de paros_equipo
`.trim();

function obtenerApiKey() {
  const clave = process.env.AI_API_KEY;
  if (!clave || clave === 'coloca_tu_api_key_aqui') {
    throw new Error('Falta configurar AI_API_KEY en el archivo .env.');
  }
  return clave;
}

/**
 * Llamada genérica a Gemini. Devuelve { texto, tokens }.
 * Si se pasa `esquemaRespuesta`, Gemini responde JSON con esa forma.
 */
async function llamarGemini({ instrucciones, prompt, esquemaRespuesta, temperatura = 0.2, nivelRazonamiento }) {
  const generationConfig = { temperature: temperatura };
  if (esquemaRespuesta) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = esquemaRespuesta;
  }
  // Los modelos Gemini 3 usan thinkingLevel ('minimal' | 'low' | 'medium' | 'high').
  if (nivelRazonamiento) {
    generationConfig.thinkingConfig = { thinkingLevel: nivelRazonamiento };
  }

  const peticion = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': obtenerApiKey()
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: instrucciones }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig
    })
  };

  // Reintentos con espera creciente ante saturación temporal (429) o fallos del servidor (5xx).
  let respuesta;
  let cuerpo;
  for (let intento = 0; ; intento++) {
    try {
      respuesta = await fetch(URL_API, { ...peticion, signal: AbortSignal.timeout(TIEMPO_MAXIMO_MS) });
    } catch (err) {
      if (err.name === 'TimeoutError') throw new Error('La IA tardó demasiado en responder.');
      throw new Error(`No se pudo conectar con la API de Gemini: ${err.message}`);
    }
    cuerpo = await respuesta.json().catch(() => ({}));
    const reintentable = respuesta.status === 429 || respuesta.status >= 500;
    if (!reintentable || intento >= REINTENTOS.length) break;
    await new Promise((resolver) => setTimeout(resolver, REINTENTOS[intento]));
  }

  if (!respuesta.ok) {
    const detalle = cuerpo.error && cuerpo.error.message ? cuerpo.error.message : respuesta.statusText;
    throw new Error(`Error de la API de Gemini (${respuesta.status}): ${detalle}`);
  }

  const candidato = cuerpo.candidates && cuerpo.candidates[0];
  const texto = candidato && candidato.content && candidato.content.parts
    ? candidato.content.parts.map((p) => p.text || '').join('').trim()
    : '';
  if (!texto) {
    const motivo = candidato ? candidato.finishReason : 'sin candidatos';
    throw new Error(`La IA no devolvió contenido (${motivo}).`);
  }

  const tokens = cuerpo.usageMetadata ? cuerpo.usageMetadata.totalTokenCount || 0 : 0;
  return { texto, tokens };
}

/**
 * Traduce una pregunta a SQL. Devuelve
 * { puedeResponder, sql, motivo, tokens }.
 */
async function generarSql(pregunta, { fechaReferencia } = {}) {
  const instrucciones = `
Eres un analista de datos experto en SQLite para una planta de manufactura.
Traduce la pregunta del usuario a UNA sola consulta SQL de lectura.

${ESQUEMA_BD}

Reglas obligatorias:
- Solo SELECT (o WITH ... SELECT). Nunca INSERT, UPDATE, DELETE, DROP, ALTER, PRAGMA, ATTACH ni varias sentencias.
- Usa solo las tablas produccion_turnos y paros_equipo.
- Usa alias de columna descriptivos en español y snake_case (p. ej. oee_pct, minutos_paro).
- Expresa porcentajes multiplicados por 100 y redondeados con ROUND(..., 2).
- Incluye ORDER BY cuando ayude a la lectura y LIMIT 200 si el resultado puede ser grande.
- La fecha más reciente con datos es ${fechaReferencia || 'la máxima de produccion_turnos.fecha'}; interpreta "hoy", "ayer" o "la última semana" respecto a ella.
- Si la pregunta no se puede responder con estas tablas, pon puede_responder en false, sql vacío y explica el motivo en español.
`.trim();

  const { texto, tokens } = await llamarGemini({
    instrucciones,
    prompt: pregunta,
    temperatura: 0,
    esquemaRespuesta: {
      type: 'OBJECT',
      properties: {
        puede_responder: { type: 'BOOLEAN' },
        sql: { type: 'STRING' },
        motivo: { type: 'STRING' }
      },
      required: ['puede_responder', 'sql']
    }
  });

  let datos;
  try {
    datos = JSON.parse(texto);
  } catch {
    throw new Error('La IA devolvió una respuesta que no es JSON válido.');
  }

  return {
    puedeResponder: Boolean(datos.puede_responder),
    sql: (datos.sql || '').trim(),
    motivo: datos.motivo || '',
    tokens
  };
}

/** Resumen ejecutivo en español de los resultados. Devuelve { texto, tokens }. */
async function explicarResultados(pregunta, sql, filas) {
  const muestra = filas.slice(0, MAX_FILAS_CONTEXTO);
  const instrucciones = `
Eres un ingeniero de procesos que informa a la gerencia de planta.
Escribe un resumen ejecutivo en español, de 2 a 4 frases, basado ÚNICAMENTE en los datos recibidos.
Destaca el hallazgo principal, cualquier valor anómalo y, si aplica, una acción recomendada.
Referencias de OEE: 85 % o más es clase mundial, 60–85 % aceptable, menos de 60 % crítico.
No inventes cifras ni menciones el SQL. Texto plano, sin Markdown.
`.trim();

  const prompt = [
    `Pregunta: ${pregunta}`,
    `Consulta ejecutada: ${sql}`,
    `Filas totales: ${filas.length}${filas.length > muestra.length ? ` (se muestran las primeras ${muestra.length})` : ''}`,
    `Resultados (JSON): ${JSON.stringify(muestra)}`
  ].join('\n');

  return llamarGemini({ instrucciones, prompt, temperatura: 0.3, nivelRazonamiento: 'low' });
}

/** Acta de cambio de turno en Markdown. Recibe la salida de kpiService.datosCambioTurno. */
async function generarActaTurno(datos) {
  const instrucciones = `
Eres el supervisor saliente de una planta de manufactura y redactas el acta de entrega de turno.
Usa ÚNICAMENTE los datos recibidos; no inventes cifras, nombres ni causas.
Formato Markdown en español con estas secciones:
## Resumen del turno
## Indicadores por línea  (tabla con OEE, disponibilidad, rendimiento, calidad, scrap y paros)
## Incidencias y paros
## Comparación con el histórico del turno
## Pendientes y recomendaciones para el turno entrante
Señala con claridad cualquier línea con OEE menor al 85 % o scrap mayor al 3 %.
`.trim();

  const prompt = `Datos del turno (JSON):\n${JSON.stringify(datos)}`;
  return llamarGemini({ instrucciones, prompt, temperatura: 0.3, nivelRazonamiento: 'low' });
}

module.exports = { generarSql, explicarResultados, generarActaTurno, MODELO };
