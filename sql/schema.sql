CREATE TABLE IF NOT EXISTS produccion_turnos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha TEXT NOT NULL,
    turno TEXT NOT NULL,
    linea_produccion TEXT NOT NULL,
    supervisor TEXT NOT NULL,
    tiempo_planificado_min INTEGER NOT NULL DEFAULT 480,
    tiempo_operativo_min INTEGER NOT NULL,
    meta_unidades INTEGER NOT NULL,
    unidades_producidas INTEGER NOT NULL,
    unidades_defectuosas INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS paros_equipo (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    turno_id INTEGER NOT NULL,
    equipo TEXT NOT NULL,
    categoria_falla TEXT NOT NULL,
    minutos_paro INTEGER NOT NULL,
    descripcion TEXT NOT NULL,
    FOREIGN KEY (turno_id) REFERENCES produccion_turnos(id)
);

CREATE TABLE IF NOT EXISTS logs_consultas_ia (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pregunta_usuario TEXT NOT NULL,
    sql_generado TEXT,
    latencia_ms INTEGER NOT NULL,
    tokens_usados INTEGER DEFAULT 0,
    estado TEXT NOT NULL,
    creado_en DATETIME DEFAULT CURRENT_TIMESTAMP
);