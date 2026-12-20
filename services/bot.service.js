'use strict';
/*
 * TorrenteOnline - motor de bots (worker_thread).
 *
 * Reescrito a partir del análisis de las capturas de red de jugadores humanos
 * contra el Server Kit 1.1. Puntos clave que descubrió ese análisis:
 *
 *  - El servidor agrupa VARIOS registros en una misma trama 0x3f00. Cada registro es
 *      [id jugador][opcode][argumentos de longitud fija según el opcode]
 *    El motor anterior solo leía el primer registro de cada trama, así que se perdía
 *    sus propios "spawn", sus muertes y el permiso de reaparición (0xce).
 *  - El id del jugador lo asigna el servidor (registro 0xff tras unirse). El motor
 *    anterior lo deducía del nº de jugadores y los bots acababan con ids erróneos
 *    (nombres duplicados, bots "parados", disparos siempre contra el id 0).
 *  - Reaparición humana: muerte (0xfc con vida 0 / 0xf9) -> el cliente suelta el arma (0x05)
 *    -> el servidor responde 0xce -> el cliente pide reaparecer (0x0e) -> el servidor
 *    contesta con 0x0e y la nueva posición.
 *  - Arma de los bots: la PISTOLA, id 5 (confirmado con el HUD de los vídeos: icono de pistola, 50 balas;
 *    otras: 7 recortada, 11 ametralladora, 14 granada, 16 subfusil). Por cada disparo el cliente envía
 *    0x26 (punto de impacto) y, si acierta a un jugador, 0xfc (daño): [id][fc][a b c][zona][víctima][daño][arma].
 *  - Movimiento: 0x0c (estado de animación: base+0 quieto, +1/+2 girar, +3 avanzar),
 *    0x0a (cámara: yaw 16 bits) y 0x01 (posición x,z,y + yaw) cada ~262 ms.
 *    Avance = (sen yaw, cos yaw) a ~720 unidades/s.
 */
const dgram = require('dgram');
const crypto = require('crypto');
const { parentPort, workerData } = require('worker_threads');

// --------------------------------------------------------------------------------------
// Ajustes
// --------------------------------------------------------------------------------------
const CFG = {
    RECONNECT_MS: 3000,          // reintento de conexión mientras no haya sala
    HEARTBEAT_TIMEOUT_MS: 8000,  // sin tráfico del servidor => se considera desconectado
    AI_TICK_MS: 50,
    SYNC_MS: 262,                // cadencia de sincronización de posición de un humano
    CAM_MS: 50,                  // cadencia máxima de actualización de cámara
    SPEED: 720,                  // unidades/segundo caminando
    TURN_RATE: 3.6,              // rad/s (~200 grados/s)
    WEAPON: 5,                   // pistola (HUD de los vídeos: icono de pistola, 50 balas)
    PISTOL_DAMAGE: 0x19,         // daño por impacto de la pistola (observado en el registro 0xfc)
    PISTOL_AMMO: 0x32,           // 50 balas (byte de munición del registro de soltar arma)
    STATE_BASE: 7,               // 0x0c con armas de una mano (pistola): 7 quieto, 8/9 girar, 10 avanzar
    GROUND_Z: 9.34,
    FIRE_MS: 330,                // cadencia de la pistola (semiautomática)
    FIRE_RANGE: 2000,
    ENGAGE_DIST: 800,            // distancia a la que dejan de acercarse al enemigo
    ACCURACY: 0.38,              // probabilidad base de acierto
    SEEN_TTL_MS: 2500,           // un jugador sin sync en este tiempo no es objetivo
    FORGET_MS: 8000,
    MAX_PURSUIT: 9000,
    HUMAN_BIAS: 0.5,             // un jugador que no es BotNN se considera a la mitad de distancia al elegir objetivo
    HUNT_CHANCE: 0.5,            // al elegir destino de patrulla, probabilidad de ir a buscar a un jugador conocido
    LOG: false
};

// Mapeo juego <-> navmesh (el mismo que usaba el motor anterior)
const NAV = { sx: 15 / (1000 * 9.98), sz: 15 / (1000 * 8.47508), ox: -3.90, oz: -1.60 };
const toNav = (x, y) => ({ x: x * NAV.sx + NAV.ox, z: -(y * NAV.sz + NAV.oz) });
const fromNav = (nx, nz) => ({ x: (nx - NAV.ox) / NAV.sx, y: (-nz - NAV.oz) / NAV.sz });

const TAU = Math.PI * 2;
const rnd = (a, b) => a + Math.random() * (b - a);
const rndInt = (a, b) => Math.floor(rnd(a, b + 1));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const angDiff = (a, b) => ((a - b + Math.PI) % TAU + TAU) % TAU - Math.PI;
const yawToU16 = (r) => Math.round((((r % TAU) + TAU) % TAU) / TAU * 65536) & 0xffff;
const u16ToYaw = (v) => v / 65536 * TAU;
const dist2d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// --------------------------------------------------------------------------------------
// Registros del protocolo (longitud de argumentos por opcode, tras [id][op])
// --------------------------------------------------------------------------------------
const REC_ARGS = {
    0x01: 18, 0x02: 0, 0x05: 14, 0x0a: 4, 0x0b: 1, 0x0c: 1, 0x0d: 1, 0x0e: 22,
    0x1e: 30, 0x22: 4, 0x26: 14, 0x27: 0, 0x28: 6,
    0xc3: 4, 0xce: 6, 0xd4: 0, 0xd8: 0, 0xe7: 2, 0xed: 18,
    0xf9: 6, 0xfc: 7, 0xfd: 38, 0xfe: 58, 0xff: 46,
    // acciones de jugadores humanos vistas en las capturas V y VI (otras armas, linterna, objetos destruibles...)
    0x16: 30, 0x1d: 1, 0x29: 8, 0x2a: 4, 0xe0: 26, 0xe1: 18, 0xe2: 4, 0xf4: 4, 0xf8: 0,
    // vistos en la prueba real: 0x04 (marcador del jugador), 0x06 (acción de otro humano con coordenadas), 0x21 (granada)
    0x04: 2, 0x06: 26, 0x21: 30,
    // vistos en las capturas del 31-oct: 0xee (1 byte, selección de arma 4-7) y 0xdb (2 bytes)
    0xdb: 2, 0xee: 1
};
// Registros de longitud variable: ocupan toda la trama
const TERMINAL = new Set([0xd2, 0xfa, 0xfb]);

/** Lectura estricta desde `start`: devuelve los registros solo si la trama se consume exactamente con opcodes conocidos. */
function parseStrict(buf, start) {
    const out = [];
    let i = start;
    while (i + 2 <= buf.length) {
        const id = buf[i], op = buf[i + 1];
        if (TERMINAL.has(op)) { out.push({ id, op, args: buf.subarray(i + 2) }); return out; }
        const n = REC_ARGS[op];
        if (n === undefined || i + 2 + n > buf.length) return null;
        out.push({ id, op, args: buf.subarray(i + 2, i + 2 + n) });
        i += 2 + n;
    }
    return i === buf.length ? out : null;
}

/**
 * Divide una trama 0x3f00 en registros. Si aparece un opcode desconocido, se anota y se intenta
 * RESINCRONIZAR: se busca el siguiente punto desde el que el resto de la trama se lee exacto, para no
 * perder registros importantes (daño, muerte, aparición, 0xce) que vengan detrás.
 */
function parseRecords(buf) {
    const out = [];
    let i = 4;
    while (i + 2 <= buf.length) {
        const id = buf[i], op = buf[i + 1];
        if (TERMINAL.has(op)) { out.push({ id, op, args: buf.subarray(i + 2) }); break; }
        const n = REC_ARGS[op];
        if (n === undefined || i + 2 + n > buf.length) {
            let rest = null;
            for (let j = i + 2; j <= Math.min(buf.length - 2, i + 64) && !rest; j++) rest = parseStrict(buf, j);
            out.push({ id, op, unknown: true, resynced: !!rest });
            if (rest) out.push(...rest);
            break;
        }
        out.push({ id, op, args: buf.subarray(i + 2, i + 2 + n) });
        i += 2 + n;
    }
    return out;
}

const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };
function rec(id, op, ...parts) {
    return Buffer.concat([Buffer.from([id & 0xff, op]), ...parts.map(p => Buffer.isBuffer(p) ? p : Buffer.from(p))]);
}
const recSync = (id, p, yaw16) => rec(id, 0x01, [0x7f, 0x55], f32(p.x), f32(p.z), f32(p.y), [yaw16 & 0xff, yaw16 >> 8, 0xd5, 0xd5]);
const recCam = (id, yaw16) => rec(id, 0x0a, [yaw16 & 0xff, yaw16 >> 8, 0xd6, 0xab]);
const recState = (id, s) => rec(id, 0x0c, [s]);
const recWeapon = (id, w) => rec(id, 0x0d, [w]);
const recImpact = (id, x, y, z) => rec(id, 0x26, [0x26, 0x02], f32(x), f32(z), f32(y));
const recHit = (id, victim) => rec(id, 0xfc, [rndInt(12, 24), rndInt(8, 18), rndInt(14, 26), 0x03, victim & 0xff, CFG.PISTOL_DAMAGE, CFG.WEAPON]);
const recDrop = (id, p) => rec(id, 0x05, [CFG.WEAPON, CFG.PISTOL_AMMO], f32(p.x), f32(p.z), f32(p.y));
const recSpawnReq = (id, model) => rec(id, 0x0e, Buffer.from('000000000000000000000363011070b21900', 'hex'), [0x02, model, 0x06, 0x10]);

/** Los bots se llaman Bot01..BotNN (el servidor añade '1-' a los nombres repetidos); cualquier otro nombre es un humano. */
const isHuman = (p) => !!p.name && !/^(\d+-)?Bot\d+$/i.test(p.name);
const cstr = (b, off = 0) => { let e = off; while (e < b.length && b[e] !== 0) e++; return b.toString('latin1', off, e); };

// --------------------------------------------------------------------------------------
// Navegación sobre una rejilla 2D (la calcula una vez public.api.js a partir de navmesh.glb).
// A* sobre ~55.000 celdas tarda milisegundos; el pathfinding sobre la navmesh original
// (cientos de miles de vértices) bloqueaba los hilos y agotaba la memoria.
// --------------------------------------------------------------------------------------
const DIRS = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];

class Nav {
    constructor(grid) {
        this.ok = false;
        try {
            if (!grid || !grid.walk) throw new Error('sin rejilla de navegación');
            this.x0 = grid.x0; this.y0 = grid.y0; this.cell = grid.cell; this.w = grid.w; this.h = grid.h;
            this.walk = grid.walk instanceof Uint8Array ? grid.walk : new Uint8Array(grid.walk);
            const { w, h, walk } = this, N = w * h;
            if (walk.length !== N) throw new Error('rejilla inconsistente');

            // celdas "seguras": transitables y con las 8 vecinas transitables (margen respecto a las paredes)
            this.safe = new Uint8Array(N);
            for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
                const i = y * w + x;
                if (walk[i] && walk[i - 1] && walk[i + 1] && walk[i - w] && walk[i + w] &&
                    walk[i - w - 1] && walk[i - w + 1] && walk[i + w - 1] && walk[i + w + 1]) this.safe[i] = 1;
            }
            // componentes conexos (4 vecinos) de las celdas seguras
            this.comp = new Int32Array(N).fill(-1);
            this.safeList = [];
            const stack = new Int32Array(N); let nc = 0;
            for (let i = 0; i < N; i++) {
                if (!this.safe[i]) continue;
                this.safeList.push(i);
                if (this.comp[i] !== -1) continue;
                let sp = 0; stack[sp++] = i; this.comp[i] = nc;
                while (sp) {
                    const c = stack[--sp], cx = c % w;
                    if (cx > 0 && this.safe[c - 1] && this.comp[c - 1] === -1) { this.comp[c - 1] = nc; stack[sp++] = c - 1; }
                    if (cx < w - 1 && this.safe[c + 1] && this.comp[c + 1] === -1) { this.comp[c + 1] = nc; stack[sp++] = c + 1; }
                    if (c >= w && this.safe[c - w] && this.comp[c - w] === -1) { this.comp[c - w] = nc; stack[sp++] = c - w; }
                    if (c < N - w && this.safe[c + w] && this.comp[c + w] === -1) { this.comp[c + w] = nc; stack[sp++] = c + w; }
                }
                nc++;
            }
            if (!this.safeList.length) throw new Error('la rejilla no tiene celdas transitables');
            this.g = new Float32Array(N); this.parent = new Int32Array(N);
            this.seen = new Int32Array(N); this.closed = new Int32Array(N); this.stamp = 0;
            this.ok = true;
        } catch (err) {
            console.error('[nav] navegación no disponible, los bots usarán movimiento directo:', err.message);
        }
    }
    idx(x, y) {
        const cx = Math.floor((x - this.x0) / this.cell), cy = Math.floor((y - this.y0) / this.cell);
        return (cx < 0 || cy < 0 || cx >= this.w || cy >= this.h) ? -1 : cy * this.w + cx;
    }
    center(i) { return { x: this.x0 + ((i % this.w) + 0.5) * this.cell, y: this.y0 + (Math.floor(i / this.w) + 0.5) * this.cell }; }

    /** Celda segura más cercana a (x,y), o -1. */
    nearestSafe(x, y, maxRing = 30) {
        const { w, h } = this;
        const cx0 = clamp(Math.floor((x - this.x0) / this.cell), 0, w - 1), cy0 = clamp(Math.floor((y - this.y0) / this.cell), 0, h - 1);
        for (let r = 0; r <= maxRing; r++) {
            let best = -1, bd = Infinity;
            for (let cy = cy0 - r; cy <= cy0 + r; cy++) {
                if (cy < 0 || cy >= h) continue;
                const edge = (cy === cy0 - r || cy === cy0 + r);
                for (let cx = cx0 - r; cx <= cx0 + r; cx += (edge ? 1 : Math.max(1, 2 * r))) {
                    if (cx < 0 || cx >= w) continue;
                    const i = cy * w + cx;
                    if (!this.safe[i]) continue;
                    const c = this.center(i), d = (c.x - x) ** 2 + (c.y - y) ** 2;
                    if (d < bd) { bd = d; best = i; }
                }
            }
            if (best !== -1) return best;
        }
        return -1;
    }
    lineClear(grid, ax, ay, bx, by) {
        const d = Math.hypot(bx - ax, by - ay), n = Math.max(1, Math.ceil(d / (this.cell * 0.5)));
        for (let k = 0; k <= n; k++) {
            const i = this.idx(ax + (bx - ax) * k / n, ay + (by - ay) * k / n);
            if (i < 0 || !grid[i]) return false;
        }
        return true;
    }
    /** Línea de visión aproximada: el segmento recorre solo celdas transitables. */
    direct(a, b) { return this.ok && this.lineClear(this.walk, a.x, a.y, b.x, b.y); }

    /** Camino (waypoints en coordenadas de juego, sin el punto de partida) o null si no hay. */
    path(from, to) {
        if (!this.ok) return null;
        const s = this.nearestSafe(from.x, from.y), t = this.nearestSafe(to.x, to.y);
        if (s < 0 || t < 0 || this.comp[s] !== this.comp[t]) return null;
        const cells = s === t ? [t] : this.astar(s, t);
        if (!cells) return null;
        const pts = cells.map(c => this.center(c));
        // suavizado: saltar al waypoint más lejano visible (con margen) desde el punto actual
        const out = []; let cur = { x: from.x, y: from.y }, i = -1;
        while (i < pts.length - 1) {
            let j = Math.min(pts.length - 1, i + 40);
            while (j > i + 1 && !this.lineClear(this.safe, cur.x, cur.y, pts[j].x, pts[j].y)) j--;
            out.push(pts[j]); cur = pts[j]; i = j;
        }
        if (this.lineClear(this.walk, cur.x, cur.y, to.x, to.y) && out.length) out[out.length - 1] = { x: to.x, y: to.y };
        return out;
    }
    astar(s, t) {
        const { w, h, safe, g, parent, seen, closed } = this;
        const stamp = ++this.stamp, tx = t % w, ty = (t / w) | 0;
        const hk = [], hv = [];
        const push = (v, k) => { let i = hk.length; hk.push(k); hv.push(v); while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; } hk[i] = k; hv[i] = v; };
        const pop = () => {
            const top = hv[0], lk = hk.pop(), lv = hv.pop(), n = hk.length;
            if (n) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && hk[c + 1] < hk[c]) c++; if (hk[c] >= lk) break; hk[i] = hk[c]; hv[i] = hv[c]; i = c; } hk[i] = lk; hv[i] = lv; }
            return top;
        };
        const heur = (x, y) => { const dx = Math.abs(x - tx), dy = Math.abs(y - ty); return dx + dy - 0.5858 * Math.min(dx, dy); };
        g[s] = 0; parent[s] = -1; seen[s] = stamp; push(s, heur(s % w, (s / w) | 0));
        let guard = 0;
        while (hk.length && guard++ < 200000) {
            const i = pop();
            if (closed[i] === stamp) continue;
            closed[i] = stamp;
            if (i === t) break;
            const x = i % w, y = (i / w) | 0;
            for (const [dx, dy, cost] of DIRS) {
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                const ni = ny * w + nx;
                if (!safe[ni] || closed[ni] === stamp) continue;
                if (dx && dy && (!safe[y * w + nx] || !safe[ny * w + x])) continue;   // sin cortar esquinas
                const ng = g[i] + cost;
                if (seen[ni] !== stamp || ng < g[ni]) { g[ni] = ng; parent[ni] = i; seen[ni] = stamp; push(ni, ng + heur(nx, ny)); }
            }
        }
        if (seen[t] !== stamp || closed[t] !== stamp) return null;
        const path = []; for (let c = t; c !== -1; c = parent[c]) path.push(c);
        return path.reverse();
    }
    /** Punto aleatorio transitable y alcanzable desde `from`. */
    randomPoint(from) {
        if (!this.ok) return null;
        const s = this.nearestSafe(from.x, from.y);
        if (s < 0) return null;
        for (let k = 0; k < 60; k++) {
            const c = this.safeList[Math.floor(Math.random() * this.safeList.length)];
            if (this.comp[c] === this.comp[s]) return this.center(c);
        }
        return null;
    }
}

// Puntos de aparición vistos en las capturas: sirven de patrulla cuando no hay navmesh
const SPAWN_POINTS = [
    { x: 1939, y: -2932 }, { x: -2471, y: 8323 }, { x: 688, y: 6222 }, { x: 5146, y: -7318 },
    { x: 2390, y: 6513 }, { x: 10561, y: -5286 }, { x: 7558, y: 1690 }, { x: -6637, y: 1692 }
];

// --------------------------------------------------------------------------------------
// Bot
// --------------------------------------------------------------------------------------
class Bot {
    constructor(workerNumber, ip, port, nav) {
        this.n = workerNumber;                       // 1..N, fijo (el id real lo asigna el servidor)
        this.name = 'Bot' + String(workerNumber).padStart(2, '0');
        this.model = workerNumber % 15;              // 0..14: modelos válidos observados (0x00..0x0e)
        this.ip = ip; this.port = port;
        this.nav = nav;
        this.sock = dgram.createSocket('udp4');
        this.enabled = true; this.closed = false; this.nextSent = false; this.accepted = false;
        this.helloCount = 0; this.waiting = false; this.waitStart = 0; this.offerCount = 0;
        this.leaving = null; this.leavingUser = false;
        this.connected = false;
        this.lastRx = 0;
        this.party = {};
        this.session = crypto.randomBytes(4).toString('hex');
        this.lastPoll = { seq: 0, nrecv: 0 };
        this.recentSeq = [];
        this.reconnectTimer = null; this.heartbeatTimer = null; this.aiTimer = null;
        this.resetGame();
    }

    log(...a) { if (CFG.LOG) console.log(`[${this.name}${this.id !== null ? '#' + this.id : ''}]`, ...a); }
    toParent(type, data) {
        try { parentPort.postMessage(JSON.stringify({ type, number_worker: this.n, data })); }
        catch (e) { console.error(`[${this.name}] postMessage:`, e.message); }
    }

    resetGame() {
        this.id = null;
        this.phase = 'offline';       // offline | await_spawn | alive | dead
        this.players = new Map();
        this.events = [];
        this.pending = { state: null, cam: false };
        this.pos = { x: 0, y: 0, z: CFG.GROUND_Z };
        this.yaw = 0;
        this.state = CFG.STATE_BASE;
        this.lastState = -1;
        this.lastSyncAt = 0; this.lastCamAt = 0;
        this.target = null; this.targetSince = 0; this.targetEval = 0;
        this.los = false; this.losAt = 0;
        this.path = []; this.pathAt = 0; this.goal = null; this.pauseUntil = 0;
        this.fireNotBefore = 0; this.burst = 0; this.nextShotAt = 0; this.coolUntil = 0;
        this.spawnReqAt = 0; this.spawnRequested = false; this.joinedAt = 0;
        this.deadAt = 0; this.dropAt = 0; this.respawnAt = 0; this.gotCe = false;
        this.kills = 0; this.deaths = 0; this.shots = 0; this.hits = 0;
        this.refPos = { x: 0, y: 0 }; this.refAt = Date.now();   // última posición de referencia (para detectar bots parados)
        this.ceSeen = false; this.respawnDelay = 3300; this.spawnAttempts = 0; this.lastRequestAt = 0; this.notAliveSince = 0;
        this.pollCount = 0; this.lastPollAt = 0; this.lastPollSeq = -1; this.sameRun = 0; this.syncsSent = 0;
        this.txSeq = null; this.behindRun = 0; this.recentSeq = [];   // sesión nueva: la numeración del servidor empieza de nuevo
        this.lastStatusAt = Date.now(); this.statusPolls = 0;
        this.bad = new Map();
        this.seenUnknown = this.seenUnknown || new Set();
    }

    // ------------------------------------------------------------ red
    start() {
        this.sock.on('listening', () => {
            this.toParent('listening', { port: this.sock.address().port });
            this.startLoops();
        });
        this.sock.on('error', (err) => { console.error(`[${this.name}] socket:`, err.message); if (!this.closed) this.markDisconnected('socket_error'); });
        this.sock.on('message', (msg) => {
            try { this.onDatagram(msg); } catch (e) { console.error(`[${this.name}] error procesando mensaje:`, e.stack); }
        });
        this.sock.bind(0, '0.0.0.0');
    }
    startLoops() {
        clearInterval(this.reconnectTimer); clearInterval(this.heartbeatTimer); clearInterval(this.aiTimer); clearInterval(this.telemetryTimer);
        this.connect();
        this.reconnectTimer = setInterval(() => { if (this.enabled && !this.connected) this.connect(); }, CFG.RECONNECT_MS);
        this.heartbeatTimer = setInterval(() => {
            if (this.connected && this.lastRx && Date.now() - this.lastRx > CFG.HEARTBEAT_TIMEOUT_MS) {
                this.log('el servidor no responde, se reconectará');
                this.markDisconnected('heartbeat_timeout');
                return;
            }
            try { this.watchdog(Date.now()); } catch (e) { console.error(`[${this.name}] vigilante:`, e.stack); }
        }, 2000);
        this.lastTickAt = Date.now();
        this.aiTimer = setInterval(() => {
            const t = Date.now(), dt = clamp((t - this.lastTickAt) / 1000, 0.01, 0.25);
            this.lastTickAt = t;
            try { this.tick(dt); } catch (e) { console.error(`[${this.name}] IA:`, e.stack); }
        }, CFG.AI_TICK_MS);
        this.telemetryTimer = setInterval(() => this.sendTelemetry(), 250);
    }
    /** Estado para la pantalla principal (solo lectura): posición, fase, contadores y tiempo que lleva quieto. */
    sendTelemetry() {
        const now = Date.now();
        this.toParent('telemetry', {
            name: this.name, id: this.id, phase: this.phase,
            x: Math.round(this.pos.x), y: Math.round(this.pos.y),
            deaths: this.deaths, kills: this.kills, shots: this.shots, hits: this.hits,
            target: this.target ? (this.target.name || ('#' + this.target.id)) : null,
            quietS: this.phase === 'alive' ? Math.round((now - this.refAt) / 100) / 10 : 0,
            humanos: this.humansSeen(now)
        });
    }
    /** Jugadores humanos (nombre distinto de BotNN) vistos en los últimos 8 s, para dibujarlos en el mapa. */
    humansSeen(now) {
        const out = [];
        for (const p of this.players.values()) {
            if (p.id === this.id || !p.seen || !isHuman(p) || now - p.seen > 8000) continue;
            out.push({ id: p.id, name: p.name, x: Math.round(p.x), y: Math.round(p.y), alive: p.alive, edad: now - p.seen });
            if (out.length >= 16) break;
        }
        return out;
    }
    raw(buf) {
        if (this.closed) return;
        this.sock.send(buf, this.port, this.ip, (err) => { if (err) this.markDisconnected('send_error'); });
    }
    connect() {
        if (!this.enabled) return;
        this.helloCount++;
        if (this.helloCount === 2) {            // ~3 s sin respuesta: el servidor no está disponible
            this.waiting = true; this.waitStart = Date.now();
            this.log(`esperando al servidor de juegos en ${this.ip}:${this.port} (se reintenta cada ${CFG.RECONNECT_MS / 1000} s)`);
        } else if (this.waiting && this.helloCount % 20 === 0) {
            this.log(`sigue esperando al servidor de juegos (${Math.round((Date.now() - this.waitStart) / 1000)} s)`);
        }
        this.raw(Buffer.from('0002F18A011242191FB8BB154E4401763631007932', 'hex'));
    }
    markDisconnected(reason) {
        if (this.leaving) { clearTimeout(this.leaving.timer); this.leaving = null; }
        const was = this.connected;
        this.connected = false; this.accepted = false; this.lastRx = 0;
        this.resetGame();
        this.session = crypto.randomBytes(4).toString('hex');
        if (was) this.log(`desconectado (${reason}); se reintentará`);
    }
    /**
     * Salida de la partida con el cierre completo del cliente humano: registro 0x02 -> el servidor contesta 7f00 ..df ->
     * se responde 3f08 (en onSessionPacket) -> `done`. Sin completar el cierre el servidor mantiene la sesión ~40-50 s
     * y rechaza nuevas conexiones de ese mismo origen. Si el servidor no contesta, `done` se llama igualmente al agotar el plazo.
     */
    beginLeave(done, timeoutMs) {
        if (this.leaving) return;
        if (!(this.connected && this.id !== null && this.txSeq !== null)) { done(); return; }
        const finish = () => {
            if (!this.leaving) return;
            clearTimeout(this.leaving.timer);
            const callback = this.leaving.done;
            this.leaving = null;
            callback();
        };
        this.phase = 'offline';                      // deja de enviar posición; los sondeos se siguen contestando
        this.leaving = { done, finish, timer: setTimeout(finish, timeoutMs) };
        this.raw(Buffer.concat([Buffer.from([0x3f, 0x00, this.nextTxSeq(), this.lastPoll.nrecv]), rec(this.id, 0x02)]));
    }
    /** Salida limpia pedida por el usuario: cierra la sesión en el servidor y libera sockets y temporizadores. */
    leave() {
        if (this.closed || this.leavingUser) return;
        this.leavingUser = true; this.enabled = false;
        clearInterval(this.reconnectTimer); clearInterval(this.heartbeatTimer); clearInterval(this.aiTimer); clearInterval(this.telemetryTimer);
        this.beginLeave(() => {
            this.closed = true; this.connected = false; this.phase = 'offline';
            this.log('desconectado por petición del usuario');
            setTimeout(() => { try { this.sock.close(); } catch (e) { /* ya cerrado */ } }, 200);
        }, 1000);
    }
    /** Recuperación automática: cierra la sesión completa y vuelve a entrar con un id nuevo (máx. una vez cada 10 s). */
    softReconnect(reason) {
        const now = Date.now();
        if (this.closed || this.leaving || now - (this.lastSoftReconnect || 0) < 10000) return;
        this.lastSoftReconnect = now;
        const texto = {
            sin_sondeos: 'el servidor dejó de sondear (¿servidor caído o desconectado?)',
            secuencia_parada: 'el servidor dejó de aceptar los datos de este bot',
            sin_reaparicion: 'el bot lleva más de 25 s sin poder reaparecer'
        }[reason] || reason;
        this.log(`RECUPERACIÓN (${reason}): ${texto} [fase ${this.phase}, sondeos ${this.pollCount}, seq esperada ${this.lastPollSeq}]; se reconecta con un id nuevo`);
        this.beginLeave(() => this.markDisconnected(reason), 1500);
    }

    /** Detecta bloqueos que el servidor no anuncia y fuerza la recuperación; escribe una línea de estado periódica. */
    watchdog(now) {
        if (!this.connected || this.id === null || this.phase === 'offline') return;
        if (this.lastPollAt && now - this.lastPollAt > 5000) return this.softReconnect('sin_sondeos');
        // El servidor sondea ~37 veces/s y la secuencia que espera avanza en cada sondeo (humano: rachas de 1-2).
        // Si se queda fija, el servidor ha dejado de aceptar nuestros datos.
        if (this.sameRun > 250) return this.softReconnect('secuencia_parada');
        if (this.phase !== 'alive' && this.notAliveSince && now - this.notAliveSince > 25000) return this.softReconnect('sin_reaparicion');
        if (now - this.lastStatusAt >= 30000) {
            const secs = (now - this.lastStatusAt) / 1000;
            this.log(`estado: ${this.phase} pos(${Math.round(this.pos.x)},${Math.round(this.pos.y)}) sondeos ${((this.pollCount - this.statusPolls) / secs).toFixed(0)}/s syncs enviados ${this.syncsSent} muertes ${this.deaths} bajas ${this.kills} jugadores vistos ${this.players.size}`);
            this.lastStatusAt = now; this.statusPolls = this.pollCount;
        }
    }

    onDatagram(msg) {
        if (this.closed || msg.length < 2) return;
        const first = msg.readUInt16BE(0);
        // Solo cuenta como conectado cuando el servidor acepta NUESTRA sesión (0x8802). Mientras tanto se ignora
        // el tráfico de una sesión anterior (tras una recuperación el servidor puede seguir sondeando un rato).
        if (first === 0x8802 && !this.accepted) {
            this.accepted = true; this.connected = true; this.offerCount = 0;
            this.log('conectado a la sala');
        }
        if (!this.accepted && first !== 0x0003 && first !== 0x8802) return;
        this.lastRx = Date.now();
        const head = msg.readUInt16BE(0);
        const S = this.session;
        switch (head) {
            case 0x0003:   // respuesta de enumeración de la sala
                if (this.waiting) { this.log(`servidor de juegos disponible (tras ${Math.round((Date.now() - this.waitStart) / 1000)} s)`); this.waiting = false; }
                this.helloCount = 0;
                if (!this.accepted && ++this.offerCount % 6 === 0) this.log('el servidor responde pero no acepta la conexión (¿sala llena o cerrada?); se sigue intentando');
                this.party = this.extractData(msg);
                this.raw(Buffer.from('8801000006000100' + S + 'c2091002', 'hex'));
                break;
            case 0x8802: { // aceptada la conexión
                const sess = Buffer.from('7f000100c100000002000000070000005800000014000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000430068006100760061006c006f00740065000000', 'hex');
                this.raw(Buffer.from('8002010006000100' + S + 'e665f602', 'hex'));
                this.raw(Buffer.from('3f020000' + S, 'hex'));
                this.raw(sess);
                break;
            }
            case 0x7f00:
                this.onSessionPacket(msg);
                break;
            case 0x3f00:
            case 0x3700: {
                this.raw(this.ackFor(msg));
                const seq = msg[2];
                if (this.recentSeq.includes(seq)) break;            // retransmisión
                this.recentSeq.push(seq); if (this.recentSeq.length > 24) this.recentSeq.shift();
                if (head === 0x3f00) this.onRecords(parseRecords(msg));
                break;
            }
            case 0x3f01: case 0x3f03: case 0x3701: {
                const ok = Buffer.from('80060106' + '90b00009d043b0', 'hex');
                ok[4] = msg[3]; ok[5] = msg[2];
                this.raw(ok);
                break;
            }
            case 0x8006:
                this.onPoll(msg);
                break;
            default:
                break;   // 0x3f02 (ack), 0x3f08 (cierre), etc.
        }
    }
    /** Número de secuencia de la próxima trama. El servidor exige numeración consecutiva (cliente humano: +1 por trama, 99,9 %). */
    nextTxSeq() {
        const seq = this.txSeq;
        this.txSeq = (seq + 1) & 0xff;
        return seq;
    }
    /** Alinea el contador con la secuencia que espera el servidor (campo [5] del sondeo) sin reutilizar números ya enviados. */
    syncTxSeq(expected) {
        if (this.txSeq === null) { this.txSeq = expected; this.behindRun = 0; return; }
        const ahead = (expected - this.txSeq) & 0xff;
        if (ahead === 0) { this.behindRun = 0; return; }
        if (ahead < 128) { this.txSeq = expected; this.behindRun = 0; return; }           // el servidor va por delante
        if (++this.behindRun > 12) { this.txSeq = expected; this.behindRun = 0; }          // tramas perdidas: retomar donde espera el servidor
    }
    ackFor(msg) {
        const ack = Buffer.from('3f020404' + this.session, 'hex');
        ack[2] = this.txSeq === null ? msg[3] : this.nextTxSeq();      // antes de los sondeos (handshake) se mantiene el valor del servidor
        ack[3] = (msg[2] + 1) & 0xff;
        return ack;
    }
    onSessionPacket(msg) {
        if (msg[4] === 0xdf) {                       // el servidor cierra la sesión: se completa el cierre como el humano (3f08)
            this.raw(Buffer.from([0x3f, 0x08, this.txSeq === null ? msg[3] : this.nextTxSeq(), (msg[2] + 1) & 0xff]));
            if (this.leaving) { this.leaving.finish(); return; }
            this.log('el servidor cerró la sesión');
            this.markDisconnected('servidor');
            return;
        }
        const stage2 = Buffer.from('7f000202c3000000', 'hex');
        stage2[2] = msg[3]; stage2[3] = (msg[2] + 1) & 0xff;
        if (!this.party || !this.party.mapNameBuff) { this.raw(stage2); return; }
        const head = Buffer.from('3f0003020000', 'hex');
        head[2] = (msg[3] + 1) & 0xff; head[3] = msg[2];
        const name = Buffer.alloc(16); Buffer.from(this.name, 'ascii').copy(name);
        const afterName = Buffer.from('0b0200000000000000000000080600000003', 'hex');
        afterName[0] = this.model;
        const mapName = Buffer.alloc(21); this.party.mapNameBuff.copy(mapName, 0, 0, 20);
        const afterMap = Buffer.from('90b51900be000000b0b4190001000000010000000500000074b31900c7932b5380b3190001000000102d6903', 'hex');
        const join = this.replaceNameMap(Buffer.concat([head, name, afterName, mapName, afterMap]), this.party.mapName, this.party.currentPlayers, this.party.maxPlayers);
        this.raw(stage2);
        this.raw(join);
    }

    // El servidor sondea (0x8006) ~65 veces/s: cada sondeo se contesta con UNA trama
    onPoll(msg) {
        const expected = msg[5], nrecv = msg[4];
        this.lastPoll = { seq: expected, nrecv };
        this.lastPollAt = Date.now(); this.pollCount++;
        if (expected === this.lastPollSeq) this.sameRun++; else { this.sameRun = 0; this.lastPollSeq = expected; }
        this.syncTxSeq(expected);
        const seq = this.nextTxSeq();
        const body = this.collectRecords();
        if (body.length) this.raw(Buffer.concat([Buffer.from([0x3f, 0x00, seq, nrecv]), ...body]));
        else this.raw(Buffer.from([0x3f, 0x02, seq, nrecv, ...Buffer.from(this.session, 'hex')]));
    }
    collectRecords() {
        if (this.phase === 'offline' || this.id === null) return [];
        const out = []; let size = 0;
        const add = (b) => { out.push(b); size += b.length; };
        const now = Date.now();
        if (this.phase === 'alive') {
            if (this.pending.state !== null) { add(recState(this.id, this.pending.state)); this.pending.state = null; }
            if (this.pending.cam && now - this.lastCamAt >= CFG.CAM_MS) { add(recCam(this.id, yawToU16(this.yaw))); this.pending.cam = false; this.lastCamAt = now; }
            if (now - this.lastSyncAt >= CFG.SYNC_MS) { add(recSync(this.id, this.pos, yawToU16(this.yaw))); this.lastSyncAt = now; this.syncsSent++; }
        }
        while (this.events.length && size + this.events[0].length <= 100) add(this.events.shift());
        return out;
    }

    // ------------------------------------------------------------ registros del servidor
    onRecords(records) {
        const now = Date.now();
        for (const r of records) {
            if (r.unknown) {   // opcode no catalogado: se anota una vez; si se pudo resincronizar se sigue con el resto
                if (!this.seenUnknown.has(r.op)) { this.seenUnknown.add(r.op); this.log(`registro desconocido 0x${r.op.toString(16)}${r.resynced ? ' (resincronizado)' : ' (se ignora el resto de la trama)'}`); }
                if (!r.resynced) break;
                continue;
            }
            const a = r.args;
            switch (r.op) {
                case 0xff:   // el servidor nos asigna id
                    if (this.id === null || this.phase === 'offline') {
                        this.id = r.id;
                        this.phase = 'await_spawn';
                        this.joinedAt = now; this.notAliveSince = now;
                        this.log('id asignado por el servidor');
                        this.toParent('player', { event: 'self', id: r.id, name: this.name });   // solo informativo (JUGADORES-HUMANOS.txt)
                        // public.api.js arranca el siguiente bot cuando este avisa con 'next' (una sola vez)
                        if (!this.nextSent) { this.nextSent = true; this.toParent('next', null); }
                    }
                    break;
                case 0xfe: case 0xfd: {   // ficha de jugador (nombre): 0xfd = acaba de entrar, 0xfe = ya estaba en la sala
                    const nombre = cstr(a, 0);
                    if (r.id !== this.id) this.player(r.id).name = nombre;
                    if (nombre) this.toParent('player', { event: r.op === 0xfd ? 'fd' : 'fe', id: r.id, name: nombre });   // solo informativo (JUGADORES-HUMANOS.txt)
                    break;
                }
                case 0x01: {
                    if (r.id === this.id) break;
                    const p = this.player(r.id);
                    p.x = a.readFloatLE(2); p.z = a.readFloatLE(6); p.y = a.readFloatLE(10);
                    p.yaw = u16ToYaw(a[14] | (a[15] << 8));
                    p.seen = now;
                    if (p.deadAt && now - p.deadAt > 1500) p.alive = true;
                    if (!p.deadAt) p.alive = true;
                    break;
                }
                case 0x0e: {
                    if (r.id === this.id) { this.onOwnSpawn(a); break; }
                    const p = this.player(r.id);
                    p.x = a.readFloatLE(2); p.z = a.readFloatLE(6); p.y = a.readFloatLE(10);
                    p.alive = true; p.deadAt = 0; p.seen = now;
                    break;
                }
                case 0xfc: {   // [victima][fc][d d d][atacante][vida][zona][00]
                    const shooter = a[3], life = a[4];
                    const dead = life === 0 || life > 100;
                    if (r.id === this.id) this.onDamaged(shooter, life, dead);
                    else {
                        const p = this.player(r.id);
                        p.life = life;
                        if (dead) { p.alive = false; p.deadAt = now; }
                    }
                    break;
                }
                case 0xf9: {   // aviso de baja: [victima][f9][asesino]...
                    if (r.id === this.id) { if (this.phase === 'alive') this.die(a[0]); }
                    else { const p = this.player(r.id); p.alive = false; p.deadAt = now; }
                    if (a[0] === this.id) this.kills++;
                    break;
                }
                case 0xce:    // pulso del servidor (cada 3 s) para jugadores muertos / sin aparecer
                    this.ceSeen = true;
                    if (this.phase === 'await_spawn') {
                        if (!this.spawnRequested) this.spawnReqAt = now + rndInt(300, 900);       // entrada en la sala
                        else if (now - this.lastRequestAt > 2500) this.requestSpawn();             // reintento en cada pulso
                    }
                    break;
                default:
                    break;
            }
        }
    }
    player(id) {
        let p = this.players.get(id);
        if (!p) { p = { id, name: '', x: 0, y: 0, z: 0, yaw: 0, seen: 0, alive: false, life: 100, deadAt: 0 }; this.players.set(id, p); }
        return p;
    }

    onOwnSpawn(a) {
        this.pos = { x: a.readFloatLE(2), z: CFG.GROUND_Z, y: a.readFloatLE(10) };
        const yf = a.readFloatLE(14);
        this.yaw = Number.isFinite(yf) ? ((yf % TAU) + TAU) % TAU : rnd(0, TAU);
        this.phase = 'alive';
        this.spawnRequested = false; this.gotCe = false; this.respawnAt = 0; this.dropAt = 0; this.notAliveSince = 0; this.spawnAttempts = 0;
        this.target = null; this.path = []; this.goal = null; this.burst = 0;
        this.events.length = 0;
        this.state = CFG.STATE_BASE; this.lastState = -1;
        this.events.push(recState(this.id, CFG.STATE_BASE), recWeapon(this.id, CFG.WEAPON));
        this.lastSyncAt = 0; this.pending.cam = true;
        this.refPos = { x: this.pos.x, y: this.pos.y }; this.refAt = Date.now();
        this.pauseUntil = Date.now() + rndInt(300, 1200);
        this.log(`aparece en (${Math.round(this.pos.x)}, ${Math.round(this.pos.y)})`);
    }
    onDamaged(shooter, life, dead) {
        if (this.phase !== 'alive') return;
        if (dead) { this.die(shooter); return; }
        const p = this.players.get(shooter);
        if (p && p.alive && shooter !== this.id && Math.random() < 0.6) { this.target = p; this.targetSince = Date.now(); this.fireNotBefore = Date.now() + rndInt(200, 500); }
    }
    die(killer) {
        if (this.phase !== 'alive') return;
        const now = Date.now();
        this.phase = 'dead'; this.deaths++;
        this.deadAt = now; this.notAliveSince = now;
        this.dropAt = now + rndInt(1180, 1320);          // el humano suelta el arma siempre a ~1,25 s
        this.respawnDelay = rndInt(3050, 3600);          // y pide reaparecer a los 3,1-3,6 s, tras ver algún 0xce
        this.ceSeen = false; this.spawnAttempts = 0; this.respawnAt = 0; this.gotCe = false;
        this.events.length = 0; this.burst = 0; this.target = null;
        this.log(`muere (abatido por ${killer})`);
    }
    requestSpawn() {
        const now = Date.now();
        this.spawnAttempts++;
        if (this.spawnAttempts >= 3) this.log(`pide reaparecer (intento ${this.spawnAttempts})`);
        this.events.push(recSpawnReq(this.id, this.model));
        this.spawnRequested = true;
        this.lastRequestAt = now;
        this.spawnReqAt = now + 3000;            // reintento si no llega el 0x0e (también se reintenta en cada 0xce)
        if (!this.notAliveSince) this.notAliveSince = now;
        this.phase = 'await_spawn';
    }

    // ------------------------------------------------------------ IA
    tick(dt) {
        const now = Date.now();
        if (!this.connected || this.id === null) return;

        if (this.phase === 'await_spawn') {
            if (!this.spawnRequested && !this.spawnReqAt) this.spawnReqAt = this.joinedAt + 5000;
            if (this.spawnReqAt && now >= this.spawnReqAt) this.requestSpawn();
            return;
        }
        if (this.phase === 'dead') {
            if (this.dropAt && now >= this.dropAt) { this.events.push(recDrop(this.id, this.pos)); this.dropAt = 0; }
            const since = now - this.deadAt;
            // como el humano: no antes de 3,1-3,6 s y después de haber visto un 0xce (si no llega, a los 6 s igualmente)
            if (!this.dropAt && since >= this.respawnDelay && (this.ceSeen || since > 6000)) this.requestSpawn();
            return;
        }
        if (this.phase !== 'alive') return;

        for (const [id, p] of this.players) if (now - p.seen > CFG.FORGET_MS && p.seen) this.players.delete(id);
        for (const [id, until] of this.bad) if (until < now) this.bad.delete(id);
        if (this.events.length > 120) this.events.splice(0, this.events.length - 120);

        this.chooseTarget(now);
        const tgt = this.target;
        const dist = tgt ? dist2d(this.pos, tgt) : Infinity;
        const visible = !!tgt && dist <= CFG.FIRE_RANGE && this.hasLos(now);

        // --- navegación
        let moving = false, wantYaw = null;
        if (now < this.pauseUntil) {
            // pausa "humana": mirar alrededor
        } else if (tgt && (!visible || dist > CFG.ENGAGE_DIST)) {
            this.pathTo(tgt, now, 800);
            moving = this.follow(dt);
            if (visible && this.path.length) wantYaw = Math.atan2(tgt.x - this.pos.x, tgt.y - this.pos.y);
        } else if (!tgt) {
            if (!this.goal || !this.path.length) this.pickPatrol(now);
            moving = this.follow(dt, true);
            if (!this.path.length && this.goal) { this.goal = null; if (Math.random() < 0.35) this.pauseUntil = now + rndInt(1000, 2500); }
        }
        if (visible) wantYaw = Math.atan2(tgt.x - this.pos.x, tgt.y - this.pos.y);
        // giro hacia el objetivo cuando está quieto / disparando
        let turning = 0;
        if (wantYaw !== null && !moving) {
            const d = angDiff(wantYaw, this.yaw);
            const step = clamp(d, -CFG.TURN_RATE * dt, CFG.TURN_RATE * dt);
            this.yaw = (this.yaw + step + TAU) % TAU;
            turning = Math.abs(step) > 1e-4 ? Math.sign(step) : 0;
        } else if (moving) turning = this.lastTurn || 0;

        // --- combate
        if (visible) this.fire(now, tgt, Math.abs(angDiff(wantYaw, this.yaw)) < 0.12, dist);
        else this.burst = 0;

        // --- estado de animación y cámara
        const st = CFG.STATE_BASE + (moving ? 3 : (turning > 0 ? 1 : turning < 0 ? 2 : 0));
        if (st !== this.lastState) { this.pending.state = st; this.lastState = st; }
        if (this.yawSent === undefined || Math.abs(angDiff(this.yaw, this.yawSent)) > 0.002) { this.pending.cam = true; this.yawSent = this.yaw; }
        if (dist2d(this.pos, this.refPos) > 60) { this.refPos = { x: this.pos.x, y: this.pos.y }; this.refAt = now; }
    }

    chooseTarget(now) {
        if (this.target && (!this.target.alive || now - this.target.seen > CFG.SEEN_TTL_MS)) this.target = null;
        if (this.target && now - this.targetEval < 1500) return;
        this.targetEval = now;
        const cands = [];
        for (const p of this.players.values()) {
            if (p.id === this.id || !p.alive || now - p.seen > CFG.SEEN_TTL_MS) continue;
            if ((this.bad.get(p.id) || 0) > now) continue;
            const d = dist2d(this.pos, p);
            if (d <= CFG.MAX_PURSUIT) cands.push({ p, d: d * (isHuman(p) ? CFG.HUMAN_BIAS : 1) });
        }
        if (!cands.length) { this.target = null; return; }
        cands.sort((a, b) => a.d - b.d);
        const pick = (cands.length > 1 && Math.random() < 0.25) ? cands[1].p : cands[0].p;
        if (!this.target || pick.id !== this.target.id) {
            this.target = pick; this.targetSince = now;
            this.fireNotBefore = now + rndInt(350, 800);
            this.path = []; this.pathAt = 0; this.los = false; this.losAt = 0;
        }
    }
    hasLos(now) {
        if (now - this.losAt > 400) {
            this.losAt = now;
            this.los = this.nav.ok ? this.nav.direct(this.pos, this.target) : dist2d(this.pos, this.target) < 1200;
        }
        return this.los;
    }
    pathTo(tgt, now, every) {
        if (this.path.length && now - this.pathAt < every) return;
        this.pathAt = now;
        let p = this.nav.ok ? this.nav.path(this.pos, tgt) : [{ x: tgt.x, y: tgt.y }];
        if (!p) {   // sin camino sobre la navmesh: no atravesar paredes, olvidar este objetivo un rato
            this.bad.set(tgt.id, now + 6000);
            this.target = null; this.path = []; this.targetEval = 0;
            return;
        }
        this.path = p;
    }
    pickPatrol(now) {
        let goal = null;
        // Búsqueda: con probabilidad HUNT_CHANCE, ir hacia un jugador conocido aunque esté lejos
        if (Math.random() < CFG.HUNT_CHANCE) {
            const known = [...this.players.values()].filter(p => p.id !== this.id && p.alive && now - p.seen < 6000 && (this.bad.get(p.id) || 0) < now);
            if (known.length) {
                const t = known[rndInt(0, known.length - 1)];
                const p = this.nav.ok ? this.nav.path(this.pos, t) : [{ x: t.x, y: t.y }];
                if (p && p.length) { goal = { x: t.x, y: t.y }; this.path = p; }
            }
        }
        for (let i = 0; i < 6 && !goal; i++) {
            const c = this.nav.randomPoint(this.pos) || SPAWN_POINTS[rndInt(0, SPAWN_POINTS.length - 1)];
            if (dist2d(c, this.pos) < 1500) continue;
            const p = this.nav.ok ? this.nav.path(this.pos, c) : [{ x: c.x, y: c.y }];
            if (p && p.length) { goal = c; this.path = p; }
        }
        if (!goal) { this.pauseUntil = now + 1000; return; }
        this.goal = goal;
    }
    /** Avanza por el camino. Devuelve true si se está desplazando. */
    follow(dt) {
        while (this.path.length && dist2d(this.pos, this.path[0]) < 120) this.path.shift();
        if (!this.path.length) { this.lastTurn = 0; return false; }
        const w = this.path[0];
        const want = Math.atan2(w.x - this.pos.x, w.y - this.pos.y);
        const d = angDiff(want, this.yaw);
        const step = clamp(d, -CFG.TURN_RATE * dt, CFG.TURN_RATE * dt);
        this.yaw = (this.yaw + step + TAU) % TAU;
        this.lastTurn = Math.abs(step) > 1e-4 ? Math.sign(step) : 0;
        if (Math.abs(angDiff(want, this.yaw)) > 0.35) return false;       // primero girar
        const len = Math.min(CFG.SPEED * dt, dist2d(this.pos, w));
        this.pos.x += Math.sin(want) * len;
        this.pos.y += Math.cos(want) * len;
        return true;
    }
    fire(now, tgt, aimed, dist) {
        if (now < this.fireNotBefore || !aimed) return;
        if (this.burst <= 0) {
            if (now < this.coolUntil) return;
            this.burst = rndInt(2, 4); this.nextShotAt = now;
        }
        if (now < this.nextShotAt) return;
        this.nextShotAt = now + CFG.FIRE_MS; this.burst--;
        if (this.burst <= 0) this.coolUntil = now + rndInt(600, 1400);
        const p = clamp(CFG.ACCURACY * clamp(1.3 - dist / 3000, 0.35, 1), 0, 1);
        this.shots++; this.refAt = now;                // disparar también cuenta como actividad (un tiroteo de pie no es un atasco)
        if (Math.random() < p) {
            this.hits++;
            this.events.push(recImpact(this.id, tgt.x, tgt.y, tgt.z || CFG.GROUND_Z), recHit(this.id, tgt.id));
        } else {
            const a = rnd(0, TAU), r = rnd(120, 350);
            this.events.push(recImpact(this.id, tgt.x + Math.cos(a) * r, tgt.y + Math.sin(a) * r, CFG.GROUND_Z));
        }
        if (this.events.length > 60) this.events.splice(0, this.events.length - 60);
    }

    // ------------------------------------------------------------ utilidades de enumeración
    extractData(buffer) {
        let currentPlayers = 0, maxPlayers = 0, mapName = null, mapNameBuff = null;
        try {
            if (!buffer || buffer.length < 8) return { currentPlayers, maxPlayers, mapName, mapNameBuff };
            let off = buffer.readUInt8(4), nameStart = -1;
            if (off + 2 < buffer.length && buffer[off + 1] !== 0x00 && buffer[off + 2] === 0x00) off += 2;
            for (let i = off + 1; i < buffer.length; i++) { const b = buffer[i]; if (b > 0x20 && b < 0x7e) { nameStart = i; break; } }
            if (nameStart >= 2) { currentPlayers = buffer[nameStart - 2]; maxPlayers = buffer[nameStart - 1]; }
            const mo = buffer.indexOf(Buffer.from('4d505f', 'hex'));
            if (mo !== -1) {
                const chars = [];
                for (let i = mo; i < buffer.length; i++) { const b = buffer[i]; if (b < 0x20 || b > 0x7e) break; chars.push(String.fromCharCode(b)); }
                const cand = chars.join('');
                if (cand.startsWith('MP_')) { mapName = cand; mapNameBuff = Buffer.from(cand, 'ascii'); }
            }
        } catch (e) { console.error('extractData:', e.message); }
        return { currentPlayers, maxPlayers, mapName, mapNameBuff };
    }
    replaceNameMap(buffer, newName, cur, max) {
        const copy = Buffer.from(buffer);
        if (newName) {
            const mo = copy.indexOf(Buffer.from('4d505f', 'hex'));
            if (mo >= 2) {
                const mb = Buffer.from(newName, 'ascii');
                mb.copy(copy, mo);
                if (mb.length < 20) {
                    copy.fill(0x00, mo + mb.length, mo + 20);
                    if (newName.startsWith('MP_DMT')) copy.writeUInt8(0x03, mo - 1);
                    else if (newName.startsWith('MP_DM')) copy.writeUInt8(0x00, mo - 1);
                    else if (newName.startsWith('MP_B')) copy.writeUInt8(0x01, mo - 1);
                    else if (newName.startsWith('MP_DO')) copy.writeUInt8(0x02, mo - 1);
                }
                copy.writeUInt8(cur & 0xff, mo - 2);
                copy.writeUInt8(max & 0xff, mo - 1);
            }
        }
        return copy;
    }
}

module.exports = { Bot, Nav, parseRecords, REC_ARGS, CFG };

// --------------------------------------------------------------------------------------
// Arranque como worker
// --------------------------------------------------------------------------------------
if (parentPort && workerData) {
    process.on('uncaughtException', (e) => console.error('[worker] excepción no controlada:', e && e.stack));
    process.on('unhandledRejection', (e) => console.error('[worker] promesa rechazada:', e && e.stack));

    const nav = new Nav(workerData.nav_grid);
    const bot = new Bot(workerData.number_bot, workerData.ip_connect, workerData.port_connect, nav);
    const setAccuracy = (value) => { const v = Number(value); if (Number.isFinite(v)) CFG.ACCURACY = clamp(v, 0, 1); };
    if (workerData.accuracy !== undefined) setAccuracy(workerData.accuracy);
    parentPort.on('message', (raw) => {
        try {
            const { type, data } = JSON.parse(raw);
            if (type === 'disconnect') bot.leave();
            else if (type === 'accuracy') setAccuracy(data);
        } catch (e) { console.error(`[${bot.name}] mensaje del padre:`, e.message); }
    });
    bot.start();
}
