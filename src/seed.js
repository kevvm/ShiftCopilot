

const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, '..', 'produccion.db');
const schemaPath = path.join(__dirname, '..', 'sql', 'schema.sql');

if (fs.existsSync(dbPath)) {
  fs.unlinkSync(dbPath);
}

const db = new sqlite3.Database(dbPath);
const schema = fs.readFileSync(schemaPath, 'utf8');

const lineas = ['Línea 1', 'Línea 2', 'Línea 3'];
const turnos = [
  { nombre: 'Matutino', supervisor: 'Carlos Mendoza' },
  { nombre: 'Vespertino', supervisor: 'Ana Lucia Reyes' },
  { nombre: 'Nocturno', supervisor: 'Jorge Salgado' }
];
const fallasNormales = [
  { equipo: 'Banda Transportadora', categoria: 'Mecánica', min: 18, desc: 'Ajuste de tensión en rodillo' },
  { equipo: 'Etiquetadora Automática', categoria: 'Cambio de formato', min: 15, desc: 'Cambio de rollo y calibración' },
  { equipo: 'Empacadora Secundaria', categoria: 'Falta de material', min: 20, desc: 'Espera de cajas corrugadas' }
];

db.serialize(() => {
  db.exec(schema);

  const stmtTurno = db.prepare(`
    INSERT INTO produccion_turnos 
    (fecha, turno, linea_produccion, supervisor, tiempo_planificado_min, tiempo_operativo_min, meta_unidades, unidades_producidas, unidades_defectuosas)
    VALUES (?, ?, ?, ?, 480, ?, ?, ?, ?)
  `);

  const stmtParo = db.prepare(`
    INSERT INTO paros_equipo (turno_id, equipo, categoria_falla, minutos_paro, descripcion)
    VALUES (?, ?, ?, ?, ?)
  `);

  let turnoId = 1;
  const hoy = new Date();

  for (let d = 14; d >= 0; d--) {
    const fechaObj = new Date(hoy);
    fechaObj.setDate(hoy.getDate() - d);
    const fechaStr = fechaObj.toISOString().split('T')[0];

    for (const linea of lineas) {
      for (const turno of turnos) {
        const esAnomaliaNocturna = (linea === 'Línea 2' && turno.nombre === 'Nocturno');

        const paroTotal = esAnomaliaNocturna
          ? 65 + Math.floor(Math.random() * 35)
          : 10 + Math.floor(Math.random() * 25);

        const tiempoOperativo = 480 - paroTotal;
        const meta = 1200;
        const factorRendimiento = esAnomaliaNocturna ? 0.84 : 0.94 + Math.random() * 0.05;
        const producidas = Math.round((tiempoOperativo / 480) * meta * factorRendimiento);
        const tasaScrap = esAnomaliaNocturna ? 0.065 : 0.012 + Math.random() * 0.01;
        const defectuosas = Math.round(producidas * tasaScrap);

        stmtTurno.run(
          fechaStr,
          turno.nombre,
          linea,
          turno.supervisor,
          tiempoOperativo,
          meta,
          producidas,
          defectuosas
        );

        if (esAnomaliaNocturna) {
          stmtParo.run(turnoId, 'Selladora Térmica S-02', 'Eléctrica', paroTotal, 'Sobrecalentamiento de resistencia y disparo térmico');
        } else if (paroTotal > 20) {
          const falla = fallasNormales[Math.floor(Math.random() * fallasNormales.length)];
          stmtParo.run(turnoId, falla.equipo, falla.categoria, paroTotal, falla.desc);
        }

        turnoId++;
      }
    }
  }

  stmtTurno.finalize();
  stmtParo.finalize(() => {
    console.log(`Base de datos creada con éxito: ${turnoId - 1} turnos registrados en produccion.db`);
    db.close();
  });
});