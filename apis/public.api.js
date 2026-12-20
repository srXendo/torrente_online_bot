'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');
const routerApi = require('./router.api');

const PUBLIC_DIR = path.join(__dirname, './../public');
const WORKER_PATH = path.join(__dirname, './../services/bot.service.js');
const MAX_BOTS = 32;
const DEFAULT_ACCURACY = 0.38;    // igual que CFG.ACCURACY de bot.service.js: sin tocar el deslizador la mecánica no cambia
const MAP_BOTS = MAX_BOTS;        // la pantalla principal dibuja todos los bots (máximo 12)
const MAP_HUMANS = 16;            // y como máximo 16 humanos (H1..H16)
const HUMAN_EXPIRE_MS = 10000;    // un humano sin señal durante este tiempo desaparece del mapa y libera su sigla
const TELEMETRY_STALE_MS = 3000;  // un bot sin telemetría durante este tiempo se muestra como desconectado
const NEXT_TIMEOUT_MS = 6000;     // si un bot no avisa ('next'), se lanza el siguiente igualmente
const WORKER_GRACE_MS = 2500;     // tiempo para que un bot salga de la partida antes de terminar su hilo


// ----------------------------------------------------------------------------------------
// Navegación: navmesh.glb -> rejilla 2D de celdas transitables.
// La navmesh tiene cientos de miles de vértices: pathfinding sobre ella dentro de cada bot
// bloqueaba los hilos y agotaba la memoria. La rejilla se calcula UNA vez aquí y se comparte.
// ----------------------------------------------------------------------------------------
const NAV_MAP = { sx: 15 / (1000 * 9.98), sz: 15 / (1000 * 8.47508), ox: -3.90, oz: -1.60 }; // navmesh -> unidades de juego
const GRID_CELL = 80;                                                                           // unidades de juego por celda

const GLB_TYPES = { 5120: [1, 'readInt8', 127], 5121: [1, 'readUInt8', 255], 5122: [2, 'readInt16LE', 32767],
  5123: [2, 'readUInt16LE', 65535], 5125: [4, 'readUInt32LE', 0], 5126: [4, 'readFloatLE', 0] };
const GLB_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessor(json, bin, index) {
  const acc = json.accessors[index];
  const view = json.bufferViews[acc.bufferView];
  const [size, reader, norm] = GLB_TYPES[acc.componentType];
  const n = GLB_COMPONENTS[acc.type];
  const base = (view.byteOffset || 0) + (acc.byteOffset || 0);
  const stride = view.byteStride || size * n;
  const out = acc.componentType === 5126 || acc.normalized ? new Float32Array(acc.count * n) : new Uint32Array(acc.count * n);
  for (let i = 0; i < acc.count; i++) {
    for (let k = 0; k < n; k++) {
      let v = bin[reader](base + i * stride + k * size);
      if (acc.normalized && norm) v = Math.max(v / norm, -1);
      out[i * n + k] = v;
    }
  }
  return out;
}

/** Primitivas del nodo "Navmesh_Mesh" (o la primera malla): [{ pos: Float32Array xyz, idx: Uint32Array|null }] */
function readNavmesh(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546C67) throw new Error('no es un fichero glb');
  let json = null, bin = null, off = 12;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 0x4E4F534A) json = JSON.parse(data.toString('utf8'));
    else if (type === 0x004E4942 && !bin) bin = data;
    off += 8 + len;
  }
  if (!json || !bin) throw new Error('glb incompleto');
  const nodes = json.nodes || [];
  const node = nodes.find(n => n.name === 'Navmesh_Mesh' && n.mesh !== undefined)
    || nodes.find(n => n.mesh !== undefined && json.meshes[n.mesh].name === 'Navmesh_Mesh')
    || nodes.find(n => n.mesh !== undefined);
  if (!node) throw new Error('el glb no contiene ninguna malla');
  return json.meshes[node.mesh].primitives.map(p => ({
    pos: readAccessor(json, bin, p.attributes.POSITION),
    idx: p.indices !== undefined ? readAccessor(json, bin, p.indices) : null
  }));
}

function buildNavGrid(file, cell = GRID_CELL) {
  const prims = readNavmesh(file);

  // vértices -> coordenadas de juego (x, y)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const meshes = prims.map(({ pos, idx }) => {
    const n = pos.length / 3, gx = new Float32Array(n), gy = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const nx = pos[i * 3] * 15, nz = pos[i * 3 + 2] * 15;
      const x = (nx - NAV_MAP.ox) / NAV_MAP.sx, y = (-nz - NAV_MAP.oz) / NAV_MAP.sz;
      gx[i] = x; gy[i] = y;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return { gx, gy, idx, n };
  });
  if (!Number.isFinite(minX)) throw new Error('navmesh vacía');

  const x0 = minX - 2 * cell, y0 = minY - 2 * cell;
  const w = Math.ceil((maxX - x0) / cell) + 3, h = Math.ceil((maxY - y0) / cell) + 3;
  let walk = new Uint8Array(w * h);
  const mark = (x, y) => {
    const cx = Math.floor((x - x0) / cell), cy = Math.floor((y - y0) / cell);
    if (cx >= 0 && cy >= 0 && cx < w && cy < h) walk[cy * w + cx] = 1;
  };

  for (const { gx, gy, idx, n } of meshes) {
    const tris = idx ? idx.length / 3 : Math.floor(n / 3);
    for (let t = 0; t < tris; t++) {
      const a = idx ? idx[t * 3] : t * 3, b = idx ? idx[t * 3 + 1] : t * 3 + 1, c = idx ? idx[t * 3 + 2] : t * 3 + 2;
      const ax = gx[a], ay = gy[a], bx = gx[b], by = gy[b], cx = gx[c], cy = gy[c];
      mark(ax, ay); mark(bx, by); mark(cx, cy); mark((ax + bx + cx) / 3, (ay + by + cy) / 3);
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - x0) / cell)), i1 = Math.min(w - 1, Math.floor((Math.max(ax, bx, cx) - x0) / cell));
      const j0 = Math.max(0, Math.floor((Math.min(ay, by, cy) - y0) / cell)), j1 = Math.min(h - 1, Math.floor((Math.max(ay, by, cy) - y0) / cell));
      if (i0 === i1 && j0 === j1) continue;
      const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
      if (area === 0) continue;
      for (let j = j0; j <= j1; j++) {
        const py = y0 + (j + 0.5) * cell;
        for (let i = i0; i <= i1; i++) {
          const px = x0 + (i + 0.5) * cell;
          const d1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
          const d2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
          const d3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
          if ((d1 >= 0 && d2 >= 0 && d3 >= 0) || (d1 <= 0 && d2 <= 0 && d3 <= 0)) walk[j * w + i] = 1;
        }
      }
    }
  }

  // cerrar huecos de una celda (triángulos finos que no contienen ningún centro)
  const filled = Uint8Array.from(walk);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    if (!walk[i] && walk[i - 1] + walk[i + 1] + walk[i - w] + walk[i + w] >= 3) filled[i] = 1;
  }
  walk = filled;

  let cells = 0; for (let i = 0; i < walk.length; i++) cells += walk[i];
  return { x0, y0, cell, w, h, walk, cells };
}

// ----------------------------------------------------------------------------------------
// Log automático: todo lo que sale por consola (servidor y bots) se guarda también en
// Log-AAAA-MM-DD_HH-MM-SS.txt (hora de inicio), junto al ejecutable. Variable LOG_DIR para cambiar la carpeta.
// ----------------------------------------------------------------------------------------
let logFile = null;

function startFileLog() {
  if (logFile) return logFile;
  const d = new Date();
  const p = (n, l = 2) => String(n).padStart(l, '0');
  const name = `Log-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.txt`;
  const dirs = [process.env.LOG_DIR, process.pkg ? path.dirname(process.execPath) : process.cwd(), os.tmpdir()].filter(Boolean);

  for (const dir of dirs) {
    const file = path.join(dir, name);
    try { fs.writeFileSync(file, '\uFEFF'); logFile = file; break; } catch (err) { /* probar la siguiente carpeta */ }
  }
  if (!logFile) { console.error('No se pudo crear el fichero de log: no hay ninguna carpeta con permiso de escritura'); return null; }

  let atLineStart = true;
  // La pantalla principal consulta /api/estado 4 veces por segundo y el proceso principal imprime cada petición
  // ('request on /api/estado GET' y luego el valor devuelto): esas líneas no se anotan en el fichero.
  let omitirNull = false;
  const esRuido = (linea) => {
    if (linea === 'request on /api/estado GET') { omitirNull = true; return true; }
    if (omitirNull && linea === 'null') { omitirNull = false; return true; }
    return false;
  };
  const append = (chunk) => {
    try {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      const t = new Date();
      const stamp = `[${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}.${p(t.getMilliseconds(), 3)}] `;
      let out = '';
      for (const part of text.split(/(?<=\n)/)) {
        if (!part) continue;
        if (esRuido(part.replace(/\r?\n$/, ''))) continue;
        if (atLineStart) out += stamp;
        out += part;
        atLineStart = part.endsWith('\n');
      }
      if (out) fs.appendFileSync(logFile, out);     // síncrono: no se pierde nada si el proceso muere
    } catch (err) { /* el log nunca debe tumbar el servidor */ }
  };
  // La salida de los workers (bots) llega al proceso principal por process.stdout / process.stderr
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    stream.write = (chunk, ...args) => { append(chunk); return original(chunk, ...args); };
  }
  process.on('exit', (code) => append(`Proceso finalizado (código ${code})\n`));

  console.log(`Inicio: ${d.toISOString()} | log guardado en: ${logFile}`);
  return logFile;
}

// ----------------------------------------------------------------------------------------
// JUGADORES.txt: registro ACUMULATIVO (se añade en cada ejecución, nunca se borra) de los jugadores
// que entran en la sala: fecha y hora, nombre y tipo (HUMANO / BOT del motor). Sin IP: no viaja en el protocolo.
// Lo escribe solo este proceso (los 11 bots le informan de lo que ven y aquí se eliminan los duplicados).
// ----------------------------------------------------------------------------------------
const PLAYERS_FILE_NAME = 'JUGADORES.txt';
const BOT_NAME = /^(\d+-)?Bot\d+$/i;        // los bots se llaman Bot01..BotNN; cualquier otro nombre es un humano
const DUP_WINDOW_MS = 5000;                  // el mismo jugador visto por varios bots a la vez se anota una sola vez
let playersFile = null;

function two(n) { return String(n).padStart(2, '0'); }
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

function startPlayersLog() {
  if (playersFile) return playersFile;
  const dirs = [logFile ? path.dirname(logFile) : null, process.env.LOG_DIR, process.pkg ? path.dirname(process.execPath) : process.cwd(), os.tmpdir()].filter(Boolean);
  for (const dir of dirs) {
    const file = path.join(dir, PLAYERS_FILE_NAME);
    try {
      if (!fs.existsSync(file)) fs.writeFileSync(file, '\uFEFF# fecha hora | nombre | tipo | evento\n');
      else fs.accessSync(file, fs.constants.W_OK);
      playersFile = file;
      break;
    } catch (err) { /* probar la siguiente carpeta */ }
  }
  if (playersFile) console.log(`Registro de jugadores (acumulativo): ${playersFile}`);
  else console.error(`No se pudo crear ${PLAYERS_FILE_NAME}: no hay ninguna carpeta con permiso de escritura`);
  return playersFile;
}

function playersAppend(line) {
  if (!playersFile) return;
  try { fs.appendFileSync(playersFile, line + '\n'); } catch (err) { /* el registro nunca debe tumbar el servidor */ }
}

// ----------------------------------------------------------------------------------------
// PARAMETROS.json: parámetros de la pantalla principal (IP, puerto, nº de bots y precisión de los bots).
// Se guarda cada vez que cambian y se lee al arrancar, para dejar la pantalla como en la sesión anterior.
// Está junto al log y a JUGADORES.txt. Es un JSON editable a mano; si se borra, vuelven los valores por defecto.
// ----------------------------------------------------------------------------------------
const PARAMS_FILE_NAME = 'PARAMETROS.json';
const PARAMS_DEFAULT = { ip: '192.168.1.4', puerto: 8884, bots: 11, precision: 38 };   // los mismos valores que trae la página
let paramsFile = null;

function paramsDirs() {
  return [logFile ? path.dirname(logFile) : null, process.env.LOG_DIR, process.pkg ? path.dirname(process.execPath) : process.cwd(), os.tmpdir()].filter(Boolean);
}

function asNumber(v) { return typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN; }

/** Devuelve solo los campos válidos de src: nunca se guarda un valor fuera de rango. */
function sanitizeParams(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  if (typeof src.ip === 'string') {
    const ip = src.ip.trim();
    if (ip.length >= 1 && ip.length <= 253 && /^[A-Za-z0-9._:\-\[\]]+$/.test(ip)) out.ip = ip;
  }
  const port = asNumber(src.puerto);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) out.puerto = port;
  const bots = asNumber(src.bots);
  if (Number.isInteger(bots) && bots >= 1 && bots <= MAX_BOTS) out.bots = bots;
  const precision = asNumber(src.precision);
  if (Number.isFinite(precision) && precision >= 0 && precision <= 100) out.precision = Math.round(precision);
  return out;
}

function loadParams() {
  for (const dir of paramsDirs()) {
    const file = path.join(dir, PARAMS_FILE_NAME);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) { continue; }     // no existe en esta carpeta
    paramsFile = file;
    try {
      const saved = sanitizeParams(JSON.parse(text.replace(/^\uFEFF/, '')));
      console.log(`Parámetros cargados de ${file}:`, JSON.stringify(saved));
      return { ...PARAMS_DEFAULT, ...saved };
    } catch (err) {
      console.error(`${file} no es un JSON válido (${err.message}): se usan los valores por defecto`);
      return { ...PARAMS_DEFAULT };
    }
  }
  return { ...PARAMS_DEFAULT };
}

function writeParams(params) {
  const text = JSON.stringify(params, null, 2) + '\n';
  const candidates = [paramsFile, ...paramsDirs().map((dir) => path.join(dir, PARAMS_FILE_NAME))].filter(Boolean);
  for (const file of candidates) {
    try {
      fs.writeFileSync(file, text);
      if (file !== paramsFile) { paramsFile = file; console.log(`Parámetros de la pantalla guardados en ${file}`); }
      return true;
    } catch (err) { /* probar la siguiente carpeta */ }
  }
  console.error(`No se pudo guardar ${PARAMS_FILE_NAME}: no hay ninguna carpeta con permiso de escritura`);
  return false;
}

class publicApi {
  router = new routerApi('');
  ip_server = '';
  port_server = 0;
  num_bots = 0;
  #grid = undefined;              // rejilla de navegación (se calcula una vez, al primer arranque)

  #workers = [];
  #started = 0;                   // nº del último bot lanzado
  #generation = 0;                // invalida arranques pendientes al desconectar / reconectar
  #timers = new Set();
  #seenPlayers = new Map();       // 'nombre|id' -> última vez que se anotó (para no duplicar)
  #accuracy = DEFAULT_ACCURACY;   // precisión base de los bots (0..1), ajustable en caliente desde la pantalla principal
  #telemetry = new Map();         // nº de bot -> { data, at } (último estado enviado por cada hilo)
  #params = { ...PARAMS_DEFAULT };   // parámetros de la pantalla principal (los de PARAMETROS.json)
  #humans = new Map();            // 'nombre|id' -> { slot, x, y, alive, seenAt } (humanos vistos por los bots)
  #crashes = {};                  // relanzados seguidos por bot (para la espera creciente)

  constructor(bot) {
    //startFileLog();
    startPlayersLog();
    this.#params = loadParams();
    this.#accuracy = this.#params.precision / 100;    // la precisión guardada se aplica desde el primer bot
    this.bot = bot;
    this.registerRoutes();
  }

  registerRoutes() {
    this.router.set_route('GET', '/', this.#serve('index.html', 'text/html; charset=utf-8'));
    this.router.set_route('GET', '/index.js', this.#serve('index.js', 'text/javascript; charset=utf-8'));
    this.router.set_route('GET', '/styles.css', this.#serve('styles.css', 'text/css; charset=utf-8'));

    this.router.set_route('GET', '/api/estado', this.#json(() => this.#state()));
    this.router.set_route('GET', '/mapa_vertigo.png', this.#serve('mapa_vertigo.png', 'image/png'));
    this.router.set_route('POST', '/api/precision', this.set_precision.bind(this));
    this.router.set_route('GET', '/api/parametros', this.#json(() => this.#params));
    this.router.set_route('POST', '/api/parametros', this.set_parametros.bind(this));

    this.router.set_route('POST', '/api/recive_start', this.recive_start.bind(this));
    this.router.set_route('GET', '/api/disconnect', this.disconnect_from_api.bind(this));
  }

  // ------------------------------------------------------------------ estáticos
  #headers(contentType, extra = {}) {
    return {
      ...extra,
      'access-control-allow-origin': `${process.env.PROT_FRONT}://${process.env.DOMAIN_FRONT}:${process.env.PORT_FRONT}`,
      'access-control-allow-methods': 'GET,POST,OPTIONS,PUT',
      'Access-Control-Allow-Credentials': true,
      'access-control-allow-headers': 'Content-Type, Cookies',
      'content-type': contentType,
      ':status': 200
    };
  }

  #json(producer) {
    return async (stream) => {
      try {
        const body = JSON.stringify(producer());
        stream.respond(this.#headers('application/json; charset=utf-8', { 'cache-control': 'no-store' }));
        stream.end(body);
      } catch (err) {
        console.error('respuesta JSON:', err.message);
        if (!stream.headersSent) stream.respond({ ':status': 500 });
        stream.end();
      }
      return null;
    };
  }

  /** Estado de los bots y de los jugadores humanos para la pantalla principal. */
  #state() {
    const now = Date.now();
    const bots = [];
    for (const [n, t] of [...this.#telemetry.entries()].sort((a, b) => a[0] - b[0]).slice(0, MAP_BOTS)) {
      const { humanos, ...datos } = t.data;
      bots.push({ n, ...datos, activo: now - t.at < TELEMETRY_STALE_MS });
      for (const h of humanos || []) this.#trackHuman(h, t.at - h.edad);
    }
    return { precision: Math.round(this.#accuracy * 100), bots, humanos: this.#humansForMap(now) };
  }

  /** Cada bot ve a todos los jugadores; aquí se unifican (clave nombre|id) y se les asigna una sigla H1, H2... estable mientras estén en la sala. */
  #trackHuman(h, seenAt) {
    const key = `${h.name}|${h.id}`;
    let cur = this.#humans.get(key);
    if (!cur) {
      const used = new Set([...this.#humans.values()].map((v) => v.slot));
      let slot = 1;
      while (used.has(slot)) slot++;
      cur = { slot, seenAt: 0 };
      this.#humans.set(key, cur);
    }
    if (seenAt >= cur.seenAt) Object.assign(cur, { x: h.x, y: h.y, alive: h.alive, seenAt });
  }

  #humansForMap(now) {
    for (const [key, h] of this.#humans) if (now - h.seenAt > HUMAN_EXPIRE_MS) this.#humans.delete(key);
    return [...this.#humans.values()].sort((a, b) => a.slot - b.slot).slice(0, MAP_HUMANS)
      .map((h) => ({ h: h.slot, x: h.x, y: h.y, vivo: h.alive }));   // sin nombres: solo siglas
  }

  #serve(file, contentType) {
    return async (stream) => {
      try {
        const data = fs.readFileSync(path.join(PUBLIC_DIR, file));
        stream.respond(this.#headers(contentType));
        stream.end(data);
      } catch (err) {
        console.error(`No se pudo servir ${file}:`, err.message);
        if (!stream.headersSent) stream.respond({ ':status': 404 });
        stream.end();
      }
      return null;
    };
  }

  // ------------------------------------------------------------------ API
  async recive_start(stream) {
    const body = await this.get_body(stream);
    const ip = body && typeof body.ip_server === 'string' ? body.ip_server.trim() : '';
    const port = body ? parseInt(body.port_server, 10) : NaN;
    const num = body ? parseInt(body.num_bots, 10) : NaN;

    if (!ip || !(port > 0 && port < 65536) || !(num >= 1 && num <= MAX_BOTS)) {
      console.error('recive_start: parámetros no válidos', body);
      stream.write('');
      stream.end();
      return Promise.resolve([false, 204]);
    }

    this.#saveParams({ ip, puerto: port, bots: num });   // la próxima sesión arranca con estos datos
    this.#stopWorkers();                       // evita bots duplicados si ya había una sesión
    this.ip_server = ip;
    this.port_server = port;
    this.num_bots = num;
    this.#seenPlayers.clear();
    this.#telemetry.clear();
    this.#humans.clear();
    playersAppend(`\n=== ${stamp()} | motor iniciado: ${num} bots -> ${ip}:${port} ===`);
    console.log('body', body);

    this.#started = 0;
    this.#launch(1);

    stream.write('');
    stream.end();
    return Promise.resolve([false, 204]);
  }

  /** Guarda los campos válidos de `partial` en PARAMETROS.json (solo si algo cambia). Devuelve los campos válidos. */
  #saveParams(partial) {
    const valid = sanitizeParams(partial);
    const next = { ...this.#params, ...valid };
    if (Object.keys(valid).length && JSON.stringify(next) !== JSON.stringify(this.#params)) {
      this.#params = next;
      writeParams(next);
    }
    return valid;
  }

  #applyAccuracy(percent) {
    this.#accuracy = percent / 100;
    for (const worker of this.#workers) {
      try { worker.postMessage(JSON.stringify({ type: 'accuracy', data: this.#accuracy })); } catch (err) { console.error(err.message); }
    }
  }

  async set_precision(stream) {
    const body = await this.get_body(stream);
    const value = body ? Number(body.valor) : NaN;
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      stream.respond({ ...this.#headers('application/json; charset=utf-8'), ':status': 400 });
      stream.end(JSON.stringify({ error: 'valor debe estar entre 0 y 100' }));
      return null;
    }
    this.#applyAccuracy(value);
    this.#saveParams({ precision: value });
    stream.respond(this.#headers('application/json; charset=utf-8', { 'cache-control': 'no-store' }));
    stream.end(JSON.stringify({ precision: Math.round(value) }));
    return null;
  }

  /** La pantalla principal envía aquí los campos que el usuario cambia (ip, puerto, bots, precision). */
  async set_parametros(stream) {
    const body = await this.get_body(stream);
    const valid = sanitizeParams(body);
    if (!Object.keys(valid).length) {
      stream.respond({ ...this.#headers('application/json; charset=utf-8'), ':status': 400 });
      stream.end(JSON.stringify({ error: 'ningún parámetro válido' }));
      return null;
    }
    if (valid.precision !== undefined) this.#applyAccuracy(valid.precision);
    this.#saveParams(valid);
    stream.respond(this.#headers('application/json; charset=utf-8', { 'cache-control': 'no-store' }));
    stream.end(JSON.stringify({ ...this.#params }));
    return null;
  }

  async disconnect_from_api(stream) {
    console.log('!disconnect all bots');
    this.#stopWorkers();
    stream.write('');
    stream.end();
    return [];
  }

  async disconnect() {
    this.#stopWorkers();
  }

  // ------------------------------------------------------------------ bots
  #getGrid() {
    if (this.#grid !== undefined) return this.#grid;
    const file = path.join(PUBLIC_DIR, 'navmesh.glb');
    try {
      const t0 = Date.now();
      this.#grid = buildNavGrid(file);
      const g = this.#grid;
      console.log(`rejilla de navegación: ${g.w}x${g.h} celdas, ${(100 * g.cells / (g.w * g.h)).toFixed(1)}% transitable (${Date.now() - t0} ms)`);
    } catch (err) {
      console.error(`navegación no disponible (${err.message}): los bots se moverán sin mapa`);
      this.#grid = null;
    }
    return this.#grid;
  }

  /** Lanza el bot nº i. El siguiente se lanza cuando este avisa con 'next' (o al agotarse el plazo). */
  #launch(i, restart = false) {
    const generation = this.#generation;
    if (!restart) this.#started = i;

    let worker;
    try {
      worker = new Worker(WORKER_PATH, {
        workerData: {
          number_bot: i,
          nav_grid: this.#getGrid(),
          accuracy: this.#accuracy,
          ip_connect: this.ip_server,
          port_connect: this.port_server
        }
      });
    } catch (err) {
      console.error(`No se pudo lanzar el bot ${i}:`, err.message);
      return;
    }

    let advanced = restart;      // un relanzado no encadena el arranque del siguiente bot
    const startedAt = Date.now();
    const advance = () => {
      if (advanced || generation !== this.#generation) return;
      advanced = true;
      clearTimeout(timer);
      this.#timers.delete(timer);
      if (this.#started < this.num_bots) this.#launch(this.#started + 1);
    };
    const timer = restart ? null : setTimeout(advance, NEXT_TIMEOUT_MS);
    if (timer) this.#timers.add(timer);

    worker.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch (err) { console.error('mensaje de bot no válido:', err.message); return; }
      switch (msg.type) {
        case 'listening': console.log(msg.type, msg.number_worker, msg.data); break;
        case 'next': advance(); break;
        case 'player': this.#onPlayer(msg.data); break;
        case 'telemetry': if (generation === this.#generation) this.#telemetry.set(msg.number_worker, { data: msg.data, at: Date.now() }); break;
        default: console.warn(`mensaje de bot no reconocido: ${msg.type}`);
      }
    });
    // Un fallo de un bot no debe tumbar el proceso principal
    worker.on('error', (err) => console.error(`bot ${i} falló:`, err && err.stack));
    // El motor debe seguir siempre activo: si el hilo de un bot muere por un error, se relanza (con espera creciente)
    worker.on('exit', (code) => {
      const idx = this.#workers.indexOf(worker);
      if (idx >= 0) this.#workers.splice(idx, 1);
      if (worker.stopping || generation !== this.#generation) return;
      const ran = Date.now() - startedAt;
      this.#crashes[i] = ran > 60000 ? 0 : (this.#crashes[i] || 0) + 1;
      const wait = Math.min(30000, 3000 * 2 ** Math.max(0, this.#crashes[i] - 1));
      console.warn(`bot ${i} terminó inesperadamente (código ${code}); se relanza en ${wait / 1000} s`);
      const t = setTimeout(() => { this.#timers.delete(t); if (generation === this.#generation) this.#launch(i, true); }, wait);
      this.#timers.add(t);
    });

    this.#workers.push(worker);
  }

  /**
   * Un bot informa de una ficha de jugador: 'fd' = acaba de entrar, 'fe' = ya estaba en la sala al entrar el bot,
   * 'self' = el propio bot. Los 11 bots ven lo mismo, así que aquí se eliminan los duplicados.
   */
  #onPlayer(data) {
    if (!data) return;
    const name = String(data.name || '').replace(/[^\x20-\x7e\u00a0-\u00ff]/g, '').trim();
    if (!name) return;
    const key = `${name}|${data.id}`, now = Date.now(), last = this.#seenPlayers.get(key);
    const kind = BOT_NAME.test(name) ? 'BOT del motor' : 'HUMANO';
    let event;
    if (data.event === 'fe') {
      if (last !== undefined) return;                                   // ya anotado en esta ejecución
      event = 'ya estaba en la sala';
    } else {                                                           // 'fd' o 'self': entra ahora
      if (last !== undefined && now - last < DUP_WINDOW_MS) return;     // el mismo ingreso visto por otro bot
      event = kind === 'HUMANO' ? 'se conecta' : 'entra';
    }
    this.#seenPlayers.set(key, now);
    playersAppend(`${stamp()} | ${name} | ${kind} | ${event}`);
  }

  /** Pide a todos los bots que salgan de la partida y termina sus hilos. */
  #stopWorkers() {
    this.#generation++;
    this.#telemetry.clear();
    this.#humans.clear();
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();

    const workers = this.#workers;
    this.#workers = [];
    if (workers.length) playersAppend(`=== ${stamp()} | bots desconectados ===`);
    for (const w of workers) {
      w.stopping = true;
      try { w.postMessage(JSON.stringify({ type: 'disconnect' })); } catch (err) { console.error(err.message); }
      setTimeout(() => { w.terminate().catch(() => { }); }, WORKER_GRACE_MS);
    }
  }

  get_body(stream) {
    return new Promise((resolve) => {
      let body = '';
      stream.on('data', (chunk) => { body += chunk; });
      stream.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { resolve(false); }
      });
    });
  }
}

publicApi.buildNavGrid = buildNavGrid;
module.exports = publicApi;
