# ShiftCopilot

**Copiloto analítico de producción y cambio de turno para manufactura industrial.**

ShiftCopilot permite a gerentes y supervisores de planta consultar métricas operativas haciendo preguntas en lenguaje natural, monitorear los indicadores clave de eficiencia (OEE, Scrap Rate, MTTR) y generar automáticamente el acta de entrega de turno.

La IA traduce cada pregunta a SQL, el backend valida esa consulta antes de ejecutarla y cada interacción queda registrada en una tabla de auditoría.

![Tablero de KPIs de ShiftCopilot](docs/img/tablero.png)

---

## Funcionalidades

- **Tablero de KPIs** con filtros por rango de fechas, línea y turno:
  - Tarjetas de OEE, Disponibilidad, Rendimiento, Calidad, Scrap Rate, MTTR y cumplimiento de meta.
  - Mapa de calor de OEE por línea × turno para detectar anomalías de un vistazo.
  - Tendencia diaria de OEE con umbrales de referencia (85 % clase mundial, 60 % crítico).
  - Ranking de equipos con más minutos de paro.
- **Copiloto Text-to-SQL:** el usuario pregunta, por ejemplo, *"¿Qué equipo acumula más minutos de paro y cuál es su MTTR?"*, y recibe:
  - el SQL ejecutado, visible para transparencia;
  - la tabla de resultados;
  - un resumen ejecutivo redactado por la IA.
- **Acta de cambio de turno:** la IA redacta en Markdown el resumen del turno, los indicadores por línea, las incidencias, la comparación con el histórico y las recomendaciones para el turno entrante. Usa únicamente datos reales de la base.
- **Auditoría:** cada consulta queda registrada con su SQL, latencia, tokens consumidos y estado, incluidos los intentos bloqueados.

## Capturas de pantalla

### Tablero de KPIs

La imagen del inicio muestra el tablero: tarjetas de indicadores, mapa de calor de OEE por línea y turno, tendencia diaria y principales paros. La anomalía de la Línea 2 en el turno nocturno (OEE de 64,7 %) resalta frente al resto de la planta.

### Copiloto Text-to-SQL

Pregunta en lenguaje natural, resumen ejecutivo de la IA, el SQL validado que se ejecutó y la tabla de resultados, con latencia y tokens consumidos.

![Copiloto Text-to-SQL](docs/img/copiloto.png)

### Acta de cambio de turno

Acta redactada por la IA con los datos reales del turno: resumen, indicadores por línea, incidencias, comparación con el histórico y recomendaciones para el turno entrante.

![Acta de cambio de turno](docs/img/acta.png)

### Auditoría de consultas

Registro de cada consulta con su estado. Incluye las respuestas exitosas, las preguntas que la IA rechazó (`sin_respuesta`) y los fallos de conexión con la IA (`error_ia`).

![Auditoría de consultas IA](docs/img/auditoria.png)

## Stack tecnológico

| Capa | Tecnología |
|---|---|
| Backend | Node.js (≥ 18) + Express 5 |
| Base de datos | SQLite 3 |
| IA | API REST de Google Gemini (`gemini-3.5-flash-lite` por defecto) |
| Frontend | HTML5, CSS3 y JavaScript vanilla, sin dependencias |

## Arquitectura

```
Navegador (public/index.html)
        │  fetch /api/*
        ▼
src/server.js ── Express: endpoints, flujo Text-to-SQL y auditoría
   │        │            │
   │        │            └─► src/aiService.js ──► API de Gemini
   │        │                 (SQL en JSON, resumen ejecutivo, acta)
   │        └─► src/sqlGuard.js  (validación del SQL generado)
   └─► src/kpiService.js ──► src/db.js ──► produccion.db
       (OEE, Scrap, MTTR)     (conexión de escritura + conexión de solo lectura)
```

### Flujo de una pregunta en lenguaje natural

1. `aiService.generarSql` envía la pregunta, el esquema de la base y las fórmulas de OEE a Gemini, que responde un JSON estructurado `{ puede_responder, sql, motivo }`.
2. `sqlGuard.validarSql` revisa la consulta. Si no es segura, se bloquea y se registra como `bloqueado`.
3. La consulta se ejecuta en una **conexión SQLite de solo lectura**.
4. `aiService.explicarResultados` redacta el resumen ejecutivo.
5. Se registra la consulta en `logs_consultas_ia` y se devuelven el SQL, la tabla y el resumen.

## Seguridad en Text-to-SQL

El SQL generado por la IA **nunca se ejecuta sin validar**. Hay tres capas de defensa:

1. **Instrucciones al modelo:** solo puede generar `SELECT`/`WITH` sobre las tablas de producción. Si la pregunta pide modificar datos o no se puede responder, debe negarse.
2. **Validador (`src/sqlGuard.js`):**
   - exige que la consulta empiece con `SELECT` o `WITH`;
   - rechaza varias sentencias separadas por `;`;
   - bloquea `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `ATTACH`, `DETACH`, `PRAGMA`, `CREATE`, `REPLACE INTO`, `VACUUM`, entre otras;
   - impide el acceso a las tablas internas `sqlite_*` y a la tabla de auditoría;
   - elimina los comentarios antes de analizar la consulta e ignora el contenido de los literales de texto, para no bloquear búsquedas legítimas como `LIKE '%update%'`.
3. **Conexión de solo lectura (`src/db.js`):** aunque una instrucción de escritura pasara el validador, SQLite la rechaza con `SQLITE_READONLY`.

Otras medidas:
- La clave de la API se lee de `process.env.AI_API_KEY` y nunca se sube al repositorio.
- Las agrupaciones de KPIs usan una lista blanca de columnas y todos los filtros van como parámetros.
- El frontend escapa todo el contenido que llega de la IA o de la base antes de insertarlo en la página.
- Las llamadas a la IA (consultas y actas) tienen un límite por IP y por hora, configurable con `LIMITE_CONSULTAS_IA`, para proteger la cuota de Gemini cuando la app está publicada.

## Indicadores y fórmulas

| Indicador | Fórmula |
|---|---|
| Disponibilidad | tiempo operativo ÷ tiempo planificado |
| Rendimiento | unidades producidas ÷ unidades ideales (ritmo ideal = meta ÷ tiempo planificado, aplicado al tiempo operativo) |
| Calidad | (producidas − defectuosas) ÷ producidas |
| **OEE** | Disponibilidad × Rendimiento × Calidad |
| Scrap Rate | defectuosas ÷ producidas |
| MTTR | minutos totales de paro ÷ número de paros |

Al combinar varios turnos se suman numeradores y denominadores antes de dividir, en lugar de promediar porcentajes, para que cada turno pese según su volumen.

**Clasificación del OEE:**

| Rango | Clasificación |
|---|---|
| ≥ 85 % | clase mundial |
| 60–85 % | aceptable |
| < 60 % | crítico |

## Modelo de datos

| Tabla | Contenido |
|---|---|
| `produccion_turnos` | Un registro por fecha, turno y línea: supervisor, tiempo planificado y operativo, meta, unidades producidas y defectuosas. |
| `paros_equipo` | Paros vinculados a un turno: equipo, categoría de falla, minutos y descripción. |
| `logs_consultas_ia` | Auditoría: pregunta, SQL generado, latencia, tokens, estado y fecha. |

El esquema completo está en [`sql/schema.sql`](sql/schema.sql).

**Datos de prueba:** `src/seed.js` genera 135 turnos (15 días × 3 líneas × 3 turnos). Incluye una **anomalía simulada en la Línea 2, turno Nocturno**: fallas eléctricas recurrentes en la *Selladora Térmica S-02*, con un OEE cercano al 65 % y un scrap del 6,5 %, frente a ~90 % y ~1,7 % en el resto de la planta. Sirve para comprobar que los indicadores, el copiloto y el acta detectan el problema.

## Instalación y uso

**Requisitos:**
- Node.js 24.
- Una clave de API de Google Gemini, que puedes obtener en [Google AI Studio](https://aistudio.google.com/).

```bash
git clone https://github.com/kevvm/ShiftCopilot.git
cd ShiftCopilot
npm install
```

Crea el archivo `.env` a partir del ejemplo y coloca tu clave:

```bash
cp .env.example .env
```

| Variable | Obligatoria | Descripción |
|---|---|---|
| `AI_API_KEY` | Sí | Clave de la API de Gemini. |
| `PORT` | No | Puerto del servidor (por defecto `3000`). |
| `AI_MODEL` | No | Modelo de Gemini (por defecto `gemini-3.5-flash-lite`). |
| `DB_PATH` | No | Ruta de la base SQLite (por defecto `./produccion.db`). |
| `LIMITE_CONSULTAS_IA` | No | Consultas a la IA permitidas por IP y por hora (por defecto `30`). |

Genera los datos de prueba e inicia el servidor:

```bash
npm run seed
npm start
```

Abre <http://localhost:3000>.

> Sin una `AI_API_KEY` válida, el tablero de KPIs sigue funcionando. El copiloto muestra el error de la IA y el acta muestra los indicadores del turno sin la redacción automática.

## Despliegue en Render

El repositorio incluye un Blueprint ([`render.yaml`](render.yaml)) que configura el servicio web automáticamente.

1. Sube el repositorio a GitHub.
2. En [Render](https://render.com), elige **New → Blueprint** y selecciona el repositorio.
3. Cuando Render lo pida, escribe el valor de `AI_API_KEY`. Se guarda solo en Render, nunca en el repositorio.
4. Pulsa **Apply**. Render ejecuta:
   - **Build:** `npm ci --build-from-source=sqlite3 && npm run seed`, que instala las dependencias y genera `produccion.db` con los datos de prueba. `sqlite3` se compila desde el código porque su binario precompilado exige GLIBC 2.38, más nuevo que el del sistema de Render.
   - **Start:** `npm start`.
   - **Health check:** `/api/salud`.

Si prefieres crear el servicio a mano (**New → Web Service**), usa esos mismos comandos de build y start, y agrega las variables de entorno de la tabla de instalación.

**A tener en cuenta en el plan gratuito:**
- El servicio se suspende tras unos 15 minutos sin tráfico, y la primera visita después tarda en responder.
- El disco no es persistente: en cada despliegue o reinicio, la base se regenera con datos de prueba nuevos y la auditoría empieza vacía. Para conservarla, habría que usar un disco persistente de Render y apuntar `DB_PATH` a él.

## API

| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/api/salud` | Health check: estado del servidor y número de turnos en la base. |
| `GET` | `/api/filtros` | Líneas, turnos y rango de fechas disponibles. |
| `GET` | `/api/kpis` | KPIs generales, por línea, por turno, línea × turno, tendencia diaria y principales paros. Filtros opcionales: `fechaInicio`, `fechaFin`, `fecha`, `linea`, `turno`. |
| `POST` | `/api/consulta` | Cuerpo `{ "pregunta": "..." }`. Devuelve SQL, columnas, filas, resumen, latencia y tokens. |
| `GET` | `/api/acta?turno=Nocturno&fecha=YYYY-MM-DD` | Acta de cambio de turno en Markdown. Sin `fecha`, usa la última disponible. |
| `GET` | `/api/logs?limite=20` | Últimos registros de auditoría (máximo 100). |

**Estados de auditoría y códigos de respuesta de `/api/consulta`:**

| Estado | Significado | HTTP |
|---|---|---|
| `exito` | Consulta ejecutada correctamente. | 200 |
| `bloqueado` | El validador rechazó el SQL generado. | 422 |
| `sin_respuesta` | La IA indicó que la pregunta no se puede responder con los datos. | 422 |
| `error_sql` | El SQL era válido, pero falló al ejecutarse. | 422 |
| `error_ia` | No se pudo obtener respuesta de Gemini. | 502 |
| `limitado` | Se superó el límite de consultas a la IA por hora. | 429 |

## Estructura del proyecto

```
ShiftCopilot/
├── docs/
│   └── img/              # Capturas de pantalla del README
├── public/
│   └── index.html        # Interfaz: tablero, copiloto, acta y auditoría
├── sql/
│   └── schema.sql        # Esquema de la base de datos
├── src/
│   ├── server.js         # Servidor Express y endpoints
│   ├── db.js             # Conexión SQLite con Promesas (escritura y solo lectura)
│   ├── kpiService.js     # Cálculo de OEE, Scrap Rate y MTTR
│   ├── aiService.js      # Integración con Gemini
│   ├── sqlGuard.js       # Validación del SQL generado por la IA
│   └── seed.js           # Generador de datos de prueba
├── .env.example
├── render.yaml           # Blueprint de despliegue en Render
└── package.json
```

## Roadmap

- [x] Esquema SQL y generador de historial con anomalía simulada.
- [x] Capa de datos y cálculo de KPIs (OEE, Scrap Rate, MTTR).
- [x] Text-to-SQL seguro y acta de cambio de turno con Gemini.
- [x] Interfaz analítica.
- [ ] Guía de usuario (`docs/guia-usuario.md`).
- [x] Configuración de despliegue en Render (`render.yaml`).
- [ ] Publicar el servicio en Render.
