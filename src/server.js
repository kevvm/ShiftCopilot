require('dotenv').config({ quiet: true });

const path = require('path');
const express = require('express');
const db = require('./db');
const kpi = require('./kpiService');
const ia = require('./aiService');
const { validarSql } = require('./sqlGuard');

const PORT = process.env.PORT || 3000;
const MAX_FILAS_RESPUESTA = 500;
const MAX_LARGO_PREGUNTA = 500;
const LIMITE_CONSULTAS_IA = parseInt(process.env.LIMITE_CONSULTAS_IA, 10) || 30; // por IP y por hora
const VENTANA_LIMITE_MS = 60 * 60 * 1000;

const app = express();
// En Render (y otros PaaS) la app corre detrás de un proxy: así req.ip es la IP real del cliente.
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Filtros comunes de query string → objeto para kpiService.
function leerFiltros(query) {
  const filtros = {};
  for (const clave of ['fecha', 'fechaInicio', 'fechaFin', 'linea', 'turno']) {
    if (typeof query[clave] === 'string' && query[clave].trim()) filtros[clave] = query[clave].trim();
  }
  return filtros;
}

// Auditoría: toda consulta en lenguaje natural queda registrada, incluidos los bloqueos y errores.
async function registrarConsulta({ pregunta, sql = null, latenciaMs, tokens = 0, estado }) {
  try {
    await db.run(
      `INSERT INTO logs_consultas_ia (pregunta_usuario, sql_generado, latencia_ms, tokens_usados, estado)
       VALUES (?, ?, ?, ?, ?)`,
      [pregunta, sql, latenciaMs, tokens, estado]
    );
  } catch (err) {
    console.error('No se pudo registrar la consulta en la auditoría:', err.message);
  }
}

// Límite de uso de la IA por IP (ventana deslizante en memoria) para proteger la cuota de Gemini
// cuando la app está publicada. Devuelve true si la petición puede continuar.
const usoIaPorIp = new Map();
function dentroDelLimite(ip) {
  const ahora = Date.now();
  const recientes = (usoIaPorIp.get(ip) || []).filter((t) => ahora - t < VENTANA_LIMITE_MS);
  if (recientes.length >= LIMITE_CONSULTAS_IA) {
    usoIaPorIp.set(ip, recientes);
    return false;
  }
  recientes.push(ahora);
  usoIaPorIp.set(ip, recientes);
  return true;
}
setInterval(() => {
  const ahora = Date.now();
  for (const [ip, tiempos] of usoIaPorIp) {
    if (!tiempos.some((t) => ahora - t < VENTANA_LIMITE_MS)) usoIaPorIp.delete(ip);
  }
}, 10 * 60 * 1000).unref();

const MENSAJE_LIMITE = `Se alcanzó el límite de ${LIMITE_CONSULTAS_IA} consultas a la IA por hora. Inténtalo más tarde.`;

// ---------- Salud (health check de Render) ----------

app.get('/api/salud', async (req, res) => {
  const { n } = await db.get('SELECT COUNT(*) AS n FROM produccion_turnos');
  res.json({ estado: 'ok', turnos: n, modeloIa: ia.MODELO, iaConfigurada: Boolean(process.env.AI_API_KEY) });
});

// ---------- KPIs ----------

app.get('/api/filtros', async (req, res) => {
  const [lineas, turnos, rango] = await Promise.all([
    db.all('SELECT DISTINCT linea_produccion AS valor FROM produccion_turnos ORDER BY valor'),
    db.all(`SELECT DISTINCT turno AS valor FROM produccion_turnos
            ORDER BY CASE turno WHEN 'Matutino' THEN 1 WHEN 'Vespertino' THEN 2 WHEN 'Nocturno' THEN 3 ELSE 4 END`),
    db.get('SELECT MIN(fecha) AS fechaInicio, MAX(fecha) AS fechaFin FROM produccion_turnos')
  ]);
  res.json({
    lineas: lineas.map((f) => f.valor),
    turnos: turnos.map((f) => f.valor),
    fechaInicio: rango.fechaInicio,
    fechaFin: rango.fechaFin
  });
});

app.get('/api/kpis', async (req, res) => {
  const filtros = leerFiltros(req.query);
  const [general, porLinea, porTurno, porLineaTurno, tendencia, principalesParos] = await Promise.all([
    kpi.kpisGenerales(filtros),
    kpi.kpisPorLinea(filtros),
    kpi.kpisPorTurno(filtros),
    kpi.kpisPorLineaTurno(filtros),
    kpi.tendenciaDiaria(filtros),
    kpi.principalesParos(filtros, 5)
  ]);
  res.json({ filtros, general, porLinea, porTurno, porLineaTurno, tendencia, principalesParos });
});

// ---------- Text-to-SQL ----------

app.post('/api/consulta', async (req, res) => {
  const pregunta = typeof req.body.pregunta === 'string' ? req.body.pregunta.trim() : '';
  if (pregunta.length < 3 || pregunta.length > MAX_LARGO_PREGUNTA) {
    return res.status(400).json({ error: `La pregunta debe tener entre 3 y ${MAX_LARGO_PREGUNTA} caracteres.` });
  }

  if (!dentroDelLimite(req.ip)) {
    await registrarConsulta({ pregunta, latenciaMs: 0, estado: 'limitado' });
    return res.status(429).json({ estado: 'limitado', error: MENSAJE_LIMITE });
  }

  const inicio = Date.now();
  let sqlGenerado = null;
  let tokens = 0;

  // 1. Traducir la pregunta a SQL.
  let traduccion;
  try {
    traduccion = await ia.generarSql(pregunta, { fechaReferencia: await kpi.ultimaFecha() });
    tokens += traduccion.tokens;
    sqlGenerado = traduccion.sql || null;
  } catch (err) {
    await registrarConsulta({ pregunta, latenciaMs: Date.now() - inicio, tokens, estado: 'error_ia' });
    return res.status(502).json({ error: err.message });
  }

  if (!traduccion.puedeResponder || !traduccion.sql) {
    await registrarConsulta({ pregunta, sql: sqlGenerado, latenciaMs: Date.now() - inicio, tokens, estado: 'sin_respuesta' });
    return res.status(422).json({
      estado: 'sin_respuesta',
      error: traduccion.motivo || 'La pregunta no se puede responder con los datos disponibles.',
      sql: sqlGenerado
    });
  }

  // 2. Validar antes de ejecutar (nunca se ejecuta el SQL de la IA sin pasar por aquí).
  const validacion = validarSql(traduccion.sql);
  if (!validacion.valido) {
    await registrarConsulta({ pregunta, sql: sqlGenerado, latenciaMs: Date.now() - inicio, tokens, estado: 'bloqueado' });
    return res.status(422).json({ estado: 'bloqueado', error: validacion.motivo, sql: sqlGenerado });
  }

  // 3. Ejecutar en la conexión de solo lectura.
  let filas;
  try {
    filas = await db.allSoloLectura(validacion.sql);
  } catch (err) {
    await registrarConsulta({ pregunta, sql: validacion.sql, latenciaMs: Date.now() - inicio, tokens, estado: 'error_sql' });
    return res.status(422).json({ estado: 'error_sql', error: `La consulta generada falló: ${err.message}`, sql: validacion.sql });
  }

  const truncado = filas.length > MAX_FILAS_RESPUESTA;
  const filasRespuesta = truncado ? filas.slice(0, MAX_FILAS_RESPUESTA) : filas;
  const columnas = filasRespuesta.length ? Object.keys(filasRespuesta[0]) : [];

  // 4. Resumen ejecutivo. Si falla, se devuelven igualmente el SQL y la tabla.
  let resumen = null;
  let errorResumen = null;
  try {
    const explicacion = await ia.explicarResultados(pregunta, validacion.sql, filas);
    resumen = explicacion.texto;
    tokens += explicacion.tokens;
  } catch (err) {
    errorResumen = err.message;
  }

  const latenciaMs = Date.now() - inicio;
  await registrarConsulta({ pregunta, sql: validacion.sql, latenciaMs, tokens, estado: 'exito' });

  res.json({
    estado: 'exito',
    pregunta,
    sql: validacion.sql,
    columnas,
    filas: filasRespuesta,
    totalFilas: filas.length,
    truncado,
    resumen,
    errorResumen,
    latenciaMs,
    tokens
  });
});

// ---------- Acta de cambio de turno ----------

app.get('/api/acta', async (req, res) => {
  const turno = typeof req.query.turno === 'string' ? req.query.turno.trim() : '';
  const fecha = typeof req.query.fecha === 'string' && req.query.fecha.trim()
    ? req.query.fecha.trim()
    : await kpi.ultimaFecha();

  if (!turno) return res.status(400).json({ error: 'Indica el turno (Matutino, Vespertino o Nocturno).' });

  const datos = await kpi.datosCambioTurno({ fecha, turno });
  if (!datos) return res.status(404).json({ error: `No hay registros para el turno ${turno} del ${fecha}.` });

  if (!dentroDelLimite(req.ip)) return res.status(429).json({ error: MENSAJE_LIMITE, datos });

  try {
    const { texto, tokens } = await ia.generarActaTurno(datos);
    res.json({ fecha, turno, acta: texto, datos, tokens });
  } catch (err) {
    // Sin IA se devuelven los datos para que el frontend pueda mostrarlos igualmente.
    res.status(502).json({ error: err.message, datos });
  }
});

// ---------- Auditoría ----------

app.get('/api/logs', async (req, res) => {
  const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 20, 1), 100);
  const logs = await db.all('SELECT * FROM logs_consultas_ia ORDER BY id DESC LIMIT ?', [limite]);
  res.json(logs);
});

// Rutas /api inexistentes.
app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada.' }));

// Express 5 propaga aquí los errores de los manejadores async.
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Error interno del servidor.' });
});

const servidor = app.listen(PORT, () => {
  console.log(`ShiftCopilot escuchando en http://localhost:${PORT} (modelo IA: ${ia.MODELO})`);
});

async function apagar() {
  servidor.close();
  await db.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', apagar);
process.on('SIGTERM', apagar);

module.exports = app;
