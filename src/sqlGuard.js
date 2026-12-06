/*
 * Validación del SQL generado por la IA antes de ejecutarlo.
 * Primera capa de defensa; la segunda es la conexión de solo lectura de db.js.
 */

const PALABRAS_PROHIBIDAS = [
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'TRUNCATE', 'ATTACH', 'DETACH',
  'PRAGMA', 'CREATE', 'VACUUM', 'REINDEX', 'ANALYZE', 'GRANT', 'REVOKE'
];

/**
 * Valida una consulta. Devuelve { valido: true, sql } con la consulta normalizada
 * (sin comentarios ni punto y coma final) o { valido: false, motivo }.
 */
function validarSql(sqlOriginal) {
  if (typeof sqlOriginal !== 'string' || !sqlOriginal.trim()) {
    return { valido: false, motivo: 'La IA no devolvió ninguna consulta SQL.' };
  }

  // Quitar comentarios para que no oculten instrucciones.
  let sql = sqlOriginal
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .trim();

  // Se admite un único punto y coma al final; cualquier otro indica varias sentencias.
  sql = sql.replace(/;\s*$/, '').trim();

  // Para buscar palabras clave se ignora el contenido de los textos entre comillas,
  // así una búsqueda como descripcion LIKE '%update%' no se bloquea por error.
  const sinLiterales = sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');

  if (sinLiterales.includes(';')) {
    return { valido: false, motivo: 'Se detectaron varias sentencias SQL (";" múltiples).' };
  }

  if (!/^(SELECT|WITH)\b/i.test(sinLiterales)) {
    return { valido: false, motivo: 'Solo se permiten consultas que inicien con SELECT o WITH.' };
  }

  const encontrada = PALABRAS_PROHIBIDAS.find((palabra) =>
    new RegExp(`\\b${palabra}\\b`, 'i').test(sinLiterales)
  );
  if (encontrada) {
    return { valido: false, motivo: `Instrucción no permitida detectada: ${encontrada}.` };
  }

  // REPLACE() es una función de texto válida; solo se bloquea la sentencia REPLACE INTO.
  if (/\bREPLACE\s+INTO\b/i.test(sinLiterales)) {
    return { valido: false, motivo: 'Instrucción no permitida detectada: REPLACE INTO.' };
  }

  // Bloquear acceso a tablas internas de SQLite y a la tabla de auditoría.
  if (/\bsqlite_\w+/i.test(sinLiterales) || /\blogs_consultas_ia\b/i.test(sinLiterales)) {
    return { valido: false, motivo: 'La consulta intenta acceder a tablas no permitidas.' };
  }

  return { valido: true, sql };
}

module.exports = { validarSql, PALABRAS_PROHIBIDAS };
