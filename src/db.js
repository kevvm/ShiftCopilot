const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');

const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'produccion.db');

if (!fs.existsSync(dbPath)) {
  throw new Error(`No se encontró la base de datos en ${dbPath}. Ejecuta "npm run seed" para generarla.`);
}

// Conexión principal (lectura/escritura): KPIs y registro de auditoría.
// Se abre sin OPEN_CREATE para no generar una base vacía por error.
const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READWRITE, (err) => {
  if (err) console.error('Error al abrir produccion.db:', err.message);
});
db.run('PRAGMA foreign_keys = ON');

// Conexión de solo lectura para ejecutar el SQL generado por la IA.
// Es una segunda capa de defensa: aunque una consulta de escritura
// pasara la validación, SQLite la rechazaría a nivel de conexión.
let dbLectura = null;
function obtenerConexionLectura() {
  if (!dbLectura) {
    dbLectura = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, (err) => {
      if (err) console.error('Error al abrir la conexión de solo lectura:', err.message);
    });
  }
  return dbLectura;
}

function all(sql, params = [], conexion = db) {
  return new Promise((resolve, reject) => {
    conexion.all(sql, params, (err, filas) => (err ? reject(err) : resolve(filas)));
  });
}

function get(sql, params = [], conexion = db) {
  return new Promise((resolve, reject) => {
    conexion.get(sql, params, (err, fila) => (err ? reject(err) : resolve(fila)));
  });
}

// Devuelve { lastID, changes } para inserciones y actualizaciones.
function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

// Ejecuta una consulta ya validada sobre la conexión de solo lectura.
function allSoloLectura(sql, params = []) {
  return all(sql, params, obtenerConexionLectura());
}

function cerrarConexion(conexion) {
  return new Promise((resolve, reject) => {
    conexion.close((err) => (err ? reject(err) : resolve()));
  });
}

async function close() {
  if (dbLectura) {
    await cerrarConexion(dbLectura);
    dbLectura = null;
  }
  await cerrarConexion(db);
}

module.exports = { db, all, get, run, allSoloLectura, close };
