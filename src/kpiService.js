const { all } = require('./db');

/*
 * Fórmulas (estándar OEE):
 *   Disponibilidad = tiempo operativo / tiempo planificado
 *   Rendimiento    = unidades producidas / unidades ideales en el tiempo operativo
 *                    (ritmo ideal = meta_unidades / tiempo_planificado_min)
 *   Calidad        = (producidas - defectuosas) / producidas
 *   OEE            = Disponibilidad × Rendimiento × Calidad
 *   Scrap Rate     = defectuosas / producidas
 *   MTTR           = minutos totales de paro / número de paros
 *
 * Al agregar varios turnos se suman numeradores y denominadores antes de dividir
 * (no se promedian porcentajes), para que cada turno pese según su volumen.
 */

// Columnas por las que se permite agrupar. Lista blanca: nunca se interpola texto del usuario.
const AGRUPACIONES = {
  linea: 'linea_produccion',
  turno: 'turno',
  fecha: 'fecha',
  supervisor: 'supervisor'
};

function dividir(numerador, denominador) {
  return denominador > 0 ? numerador / denominador : null;
}

function aPorcentaje(valor) {
  return valor === null ? null : Math.round(valor * 10000) / 100;
}

function clasificarOee(oeePct) {
  if (oeePct === null) return 'sin datos';
  if (oeePct >= 85) return 'clase mundial';
  if (oeePct >= 60) return 'aceptable';
  return 'crítico';
}

// Convierte una fila de totales en indicadores. Función pura: no toca la base de datos.
function calcularIndicadores(totales) {
  const disponibilidad = dividir(totales.tiempo_operativo_min, totales.tiempo_planificado_min);
  const rendimiento = dividir(totales.unidades_producidas, totales.unidades_ideales);
  const calidad = dividir(totales.unidades_producidas - totales.unidades_defectuosas, totales.unidades_producidas);
  const oee = [disponibilidad, rendimiento, calidad].includes(null)
    ? null
    : disponibilidad * rendimiento * calidad;
  const oeePct = aPorcentaje(oee);

  return {
    turnos: totales.turnos,
    oee_pct: oeePct,
    clasificacion_oee: clasificarOee(oeePct),
    disponibilidad_pct: aPorcentaje(disponibilidad),
    rendimiento_pct: aPorcentaje(rendimiento),
    calidad_pct: aPorcentaje(calidad),
    scrap_rate_pct: aPorcentaje(dividir(totales.unidades_defectuosas, totales.unidades_producidas)),
    mttr_min: totales.num_paros > 0 ? Math.round((totales.minutos_paro / totales.num_paros) * 10) / 10 : null,
    num_paros: totales.num_paros,
    minutos_paro: totales.minutos_paro,
    meta_unidades: totales.meta_unidades,
    unidades_producidas: totales.unidades_producidas,
    unidades_defectuosas: totales.unidades_defectuosas,
    cumplimiento_meta_pct: aPorcentaje(dividir(totales.unidades_producidas, totales.meta_unidades))
  };
}

// Filtros opcionales: { fechaInicio, fechaFin, fecha, linea, turno } (fechas en formato YYYY-MM-DD).
function construirWhere(filtros = {}) {
  const condiciones = [];
  const params = [];
  if (filtros.fecha) { condiciones.push('t.fecha = ?'); params.push(filtros.fecha); }
  if (filtros.fechaInicio) { condiciones.push('t.fecha >= ?'); params.push(filtros.fechaInicio); }
  if (filtros.fechaFin) { condiciones.push('t.fecha <= ?'); params.push(filtros.fechaFin); }
  if (filtros.linea) { condiciones.push('t.linea_produccion = ?'); params.push(filtros.linea); }
  if (filtros.turno) { condiciones.push('t.turno = ?'); params.push(filtros.turno); }
  return {
    where: condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '',
    params
  };
}

/**
 * Calcula KPIs agrupados. `agruparPor` es una lista con claves de AGRUPACIONES,
 * p. ej. ['linea', 'turno']. Sin agrupación devuelve una sola fila con el total.
 */
async function obtenerKpis(filtros = {}, agruparPor = []) {
  const columnas = agruparPor.map((clave) => {
    const columna = AGRUPACIONES[clave];
    if (!columna) throw new Error(`Agrupación no permitida: ${clave}`);
    return `t.${columna}`;
  });

  const { where, params } = construirWhere(filtros);
  const select = columnas.length ? `${columnas.join(', ')},` : '';
  const groupBy = columnas.length ? `GROUP BY ${columnas.join(', ')} ORDER BY ${columnas.join(', ')}` : '';

  const filas = await all(`
    SELECT ${select}
      COUNT(*) AS turnos,
      COALESCE(SUM(t.tiempo_planificado_min), 0) AS tiempo_planificado_min,
      COALESCE(SUM(t.tiempo_operativo_min), 0) AS tiempo_operativo_min,
      COALESCE(SUM(t.meta_unidades), 0) AS meta_unidades,
      COALESCE(SUM(t.unidades_producidas), 0) AS unidades_producidas,
      COALESCE(SUM(t.unidades_defectuosas), 0) AS unidades_defectuosas,
      COALESCE(SUM(t.tiempo_operativo_min * 1.0 * t.meta_unidades / t.tiempo_planificado_min), 0) AS unidades_ideales,
      COALESCE(SUM(p.num_paros), 0) AS num_paros,
      COALESCE(SUM(p.minutos_paro), 0) AS minutos_paro
    FROM produccion_turnos t
    LEFT JOIN (
      SELECT turno_id, COUNT(*) AS num_paros, SUM(minutos_paro) AS minutos_paro
      FROM paros_equipo
      GROUP BY turno_id
    ) p ON p.turno_id = t.id
    ${where}
    ${groupBy}
  `, params);

  return filas.map((fila) => {
    const grupo = {};
    agruparPor.forEach((clave) => { grupo[clave] = fila[AGRUPACIONES[clave]]; });
    return { ...grupo, ...calcularIndicadores(fila) };
  });
}

async function kpisGenerales(filtros = {}) {
  const [total] = await obtenerKpis(filtros);
  return total;
}

const kpisPorLinea = (filtros) => obtenerKpis(filtros, ['linea']);
const kpisPorTurno = (filtros) => obtenerKpis(filtros, ['turno']);
const kpisPorLineaTurno = (filtros) => obtenerKpis(filtros, ['linea', 'turno']);
const tendenciaDiaria = (filtros) => obtenerKpis(filtros, ['fecha']);

// Equipos con más minutos de paro en el periodo filtrado.
async function principalesParos(filtros = {}, limite = 5) {
  const { where, params } = construirWhere(filtros);
  return all(`
    SELECT p.equipo, p.categoria_falla,
      COUNT(*) AS num_paros,
      SUM(p.minutos_paro) AS minutos_paro,
      ROUND(AVG(p.minutos_paro), 1) AS mttr_min
    FROM paros_equipo p
    JOIN produccion_turnos t ON t.id = p.turno_id
    ${where}
    GROUP BY p.equipo, p.categoria_falla
    ORDER BY minutos_paro DESC
    LIMIT ?
  `, [...params, limite]);
}

// Última fecha con datos (útil como valor por defecto para el acta de turno).
async function ultimaFecha() {
  const [fila] = await all('SELECT MAX(fecha) AS fecha FROM produccion_turnos');
  return fila ? fila.fecha : null;
}

/**
 * Reúne todo lo necesario para el acta de cambio de turno:
 * KPIs del turno, desglose por línea, paros registrados y el
 * promedio histórico del mismo turno para comparar.
 */
async function datosCambioTurno({ fecha, turno }) {
  if (!fecha || !turno) throw new Error('Se requieren fecha y turno para el acta de cambio de turno.');

  const [resumen, porLinea, paros, historico] = await Promise.all([
    kpisGenerales({ fecha, turno }),
    kpisPorLinea({ fecha, turno }),
    all(`
      SELECT t.linea_produccion AS linea, t.supervisor, p.equipo, p.categoria_falla,
        p.minutos_paro, p.descripcion
      FROM paros_equipo p
      JOIN produccion_turnos t ON t.id = p.turno_id
      WHERE t.fecha = ? AND t.turno = ?
      ORDER BY p.minutos_paro DESC
    `, [fecha, turno]),
    kpisPorLinea({ turno, fechaFin: fecha })
  ]);

  if (!resumen || resumen.turnos === 0) return null;

  const supervisores = [...new Set((await all(
    'SELECT DISTINCT supervisor FROM produccion_turnos WHERE fecha = ? AND turno = ?',
    [fecha, turno]
  )).map((f) => f.supervisor))];

  return { fecha, turno, supervisores, resumen, porLinea, paros, historicoPorLinea: historico };
}

module.exports = {
  calcularIndicadores,
  clasificarOee,
  obtenerKpis,
  kpisGenerales,
  kpisPorLinea,
  kpisPorTurno,
  kpisPorLineaTurno,
  tendenciaDiaria,
  principalesParos,
  ultimaFecha,
  datosCambioTurno,
  AGRUPACIONES
};
