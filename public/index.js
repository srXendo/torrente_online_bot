// Lanzador del motor de bots: lee los parámetros del formulario y pide al servidor local que conecte los bots.
// Además muestra la precisión de los bots (deslizador) y un mapa 2D en tiempo real con bots y jugadores humanos.

// Conectar automáticamente con los parámetros del formulario al abrir la página.
const AUTO_CONECTAR = false;
const MAX_BOTS = 32;

const $ = (id) => document.getElementById(id);
let conectado = false;

function estado(texto, tipo = '') {
    const caja = $('estado');
    caja.textContent = texto;
    caja.className = 'estado' + (tipo ? ' estado--' + tipo : '');
}

async function conectar() {
    const ip = $('ipv4').value.trim();
    const puerto = parseInt($('puerto').value, 10);
    const numBots = Number($('numbots').value);

    if (!ip) { estado('Escribe la dirección IP del servidor', 'error'); return; }
    if (isNaN(puerto)) { estado('Escribe un puerto válido', 'error'); return; }
    if (!Number.isInteger(numBots) || numBots < 1 || numBots > MAX_BOTS) { estado(`Número de bots permitido: de 1 a ${MAX_BOTS}`, 'error'); return; }

    try {
        await fetch('/api/recive_start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ip_server: ip, port_server: puerto, num_bots: numBots })
        });
    } catch (err) {
        estado('No se pudo contactar con el servidor local: ' + err.message, 'error');
        return;
    }
    conectado = true;
    $('boton').value = 'Desconectar';
    $('boton').classList.add('desconectar');
    estado(`Conectando ${numBots} bots a ${ip}:${puerto}`, 'ok');
}

async function desconectar() {
    try { await fetch('/api/disconnect', { method: 'GET' }); } catch (err) { console.error(err); }
    conectado = false;
    $('boton').value = 'Conectar';
    $('boton').classList.remove('desconectar');
    estado('Bots desconectados');
}

$('boton').addEventListener('click', () => (conectado ? desconectar() : conectar()));

// ---------------------------------------------------------------------------------------
// Mapa en tiempo real
// ---------------------------------------------------------------------------------------
// Calibración de la imagen del escenario (mapa_vertigo.png) con las coordenadas del juego. Se ajustó con 69.764
// posiciones reales de jugadores: el 96 % cae en zona transitable (clara). Norte arriba; 1 px = 20 u en x y 17 u en y.
const MAPA = {
    xmin: -7385, xmax: 12574, ymin: -7571, ymax: 9379,        // rectángulo del escenario en unidades de juego
    recorte: { x: 13, y: 10, ancho: 999, alto: 998 }            // zona útil de la imagen (sin el marco dorado)
};
const COLORES = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#9a6324', '#ffe119', '#008080', '#bfef45', '#000075'];
const SEGUNDOS_PARADO = 15;          // un bot vivo que no se mueve ni dispara más de este tiempo se marca como parado
const INTERVALO_MS = 250;
const K = 2;                         // el lienzo se dibuja al doble de resolución (nítido en pantallas HiDPI)

const lienzo = $('mapa');
lienzo.width = 500 * K;
lienzo.height = 500 * K;
const ctx = lienzo.getContext('2d');

const imagenMapa = new Image();
let imagenLista = false;
imagenMapa.onload = () => { imagenLista = true; };
imagenMapa.onerror = () => console.error('No se pudo cargar mapa_vertigo.png');
imagenMapa.src = '/mapa_vertigo.png';

function colorDe(n) { return COLORES[(n - 1) % COLORES.length]; }

function aPixel(x, y) {
    return [
        (x - MAPA.xmin) / (MAPA.xmax - MAPA.xmin) * lienzo.width,
        (1 - (y - MAPA.ymin) / (MAPA.ymax - MAPA.ymin)) * lienzo.height
    ];
}

function pintarFondo() {
    if (imagenLista) {
        const r = MAPA.recorte;
        ctx.drawImage(imagenMapa, r.x, r.y, r.ancho, r.alto, 0, 0, lienzo.width, lienzo.height);
    } else {
        ctx.fillStyle = '#2b2b27';
        ctx.fillRect(0, 0, lienzo.width, lienzo.height);
    }
}

function etiqueta(texto, px, py) {
    ctx.font = `bold ${11 * K}px "Segoe UI", Arial, sans-serif`;
    ctx.lineWidth = 3 * K; ctx.strokeStyle = 'rgba(0,0,0,0.85)'; ctx.strokeText(texto, px + 8 * K, py - 7 * K);
    ctx.fillStyle = '#fff'; ctx.fillText(texto, px + 8 * K, py - 7 * K);
}

function estadoDe(bot) {
    if (!bot.activo || bot.phase === 'offline') return { texto: 'sin conexión', clase: '', parado: false };
    if (bot.phase === 'alive') {
        return bot.quietS > SEGUNDOS_PARADO
            ? { texto: 'PARADO ' + Math.round(bot.quietS) + ' s', clase: 'parado', parado: true }
            : { texto: 'viva', clase: '', parado: false };
    }
    return { texto: 'muerta', clase: 'muerta', parado: false };
}

const filas = new Map();             // nº de bot -> elementos de la leyenda
function filaDe(n) {
    let fila = filas.get(n);
    if (!fila) {
        const caja = document.createElement('div'); caja.className = 'fila';
        const punto = document.createElement('span'); punto.className = 'sw'; punto.style.background = colorDe(n);
        const nombre = document.createElement('span'); nombre.className = 'nombre';
        const situacion = document.createElement('span'); situacion.className = 'estado-bot';
        const datos = document.createElement('span'); datos.className = 'datos';
        caja.append(punto, nombre, situacion, datos);
        fila = { caja, nombre, situacion, datos };
        filas.set(n, fila);
    }
    return fila;
}
function sincronizarLeyenda(bots) {
    const presentes = new Set(bots.map((b) => b.n));
    for (const [n, fila] of filas) if (!presentes.has(n)) { fila.caja.remove(); filas.delete(n); }
    for (const bot of [...bots].sort((a, b) => a.n - b.n)) {
        const fila = filaDe(bot.n);
        if (!fila.caja.isConnected) $('leyenda').appendChild(fila.caja);
    }
}

function dibujarBot(bot, estadoBot) {
    const [px, py] = aPixel(bot.x, bot.y);
    const color = colorDe(bot.n);
    ctx.beginPath(); ctx.arc(px, py, 6 * K, 0, 2 * Math.PI);
    if (bot.phase === 'alive') {
        ctx.fillStyle = color; ctx.fill(); ctx.lineWidth = 1.6 * K; ctx.strokeStyle = '#111'; ctx.stroke();
    } else {                          // muerto o esperando reaparecer: círculo hueco
        ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.fill(); ctx.lineWidth = 2.6 * K; ctx.strokeStyle = color; ctx.stroke();
    }
    if (estadoBot.parado) { ctx.beginPath(); ctx.arc(px, py, 10.5 * K, 0, 2 * Math.PI); ctx.lineWidth = 2 * K; ctx.strokeStyle = '#ff0000'; ctx.stroke(); }
    etiqueta(String(bot.n), px, py);
}

function dibujarHumano(humano) {      // cuadrado blanco con sigla (H1, H2...), sin nombre
    const [px, py] = aPixel(humano.x, humano.y);
    const lado = 11 * K;
    ctx.beginPath(); ctx.rect(px - lado / 2, py - lado / 2, lado, lado);
    if (humano.vivo) { ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 2 * K; ctx.strokeStyle = '#111'; ctx.stroke(); }
    else { ctx.fillStyle = 'rgba(255,255,255,0.25)'; ctx.fill(); ctx.lineWidth = 2 * K; ctx.strokeStyle = '#fff'; ctx.stroke(); }
    etiqueta('H' + humano.h, px, py);
}

function dibujar(bots, humanos) {
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    pintarFondo();
    sincronizarLeyenda(bots);
    for (const bot of bots) {
        const estadoBot = estadoDe(bot);
        const fila = filaDe(bot.n);
        const acierto = bot.shots ? Math.round(100 * bot.hits / bot.shots) : 0;
        fila.nombre.textContent = bot.name;
        fila.situacion.textContent = estadoBot.texto;
        fila.situacion.className = 'estado-bot ' + estadoBot.clase;
        fila.datos.textContent = `M${bot.deaths} B${bot.kills} · ${acierto} %`;
        fila.datos.title = 'M = muertes · B = bajas · % = impactos / disparos';
        if (!bot.activo || bot.phase === 'offline') continue;
        dibujarBot(bot, estadoBot);
    }
    for (const humano of humanos || []) dibujarHumano(humano);
}

// ---------------------------------------------------------------------------------------
// Precisión de los bots (deslizador): se aplica en caliente a todos los bots
// ---------------------------------------------------------------------------------------
const deslizador = $('precision');
let envioPendiente = null;
async function enviarPrecision() {
    envioPendiente = null;
    try {
        await fetch('/api/precision', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ valor: Number(deslizador.value) })
        });
    } catch (err) { console.error('No se pudo cambiar la precisión:', err); }
}
deslizador.addEventListener('input', () => {
    $('precisionValor').textContent = deslizador.value;
    clearTimeout(envioPendiente);
    envioPendiente = setTimeout(enviarPrecision, 150);
});
function aplicarPrecision(valor) {   // refleja el valor del servidor salvo mientras el usuario lo está moviendo
    if (envioPendiente !== null || document.activeElement === deslizador) return;
    deslizador.value = valor; $('precisionValor').textContent = valor;
}

let consultando = false;
async function actualizar() {
    if (consultando) return;
    consultando = true;
    try {
        const respuesta = await fetch('/api/estado', { cache: 'no-store' });
        if (!respuesta.ok) throw new Error('HTTP ' + respuesta.status);
        const datos = await respuesta.json();
        aplicarPrecision(datos.precision);
        dibujar(datos.bots, datos.humanos);
    } catch (err) {
        /* servidor local no disponible: se reintenta en el siguiente ciclo */
    } finally { consultando = false; }
}
setInterval(actualizar, INTERVALO_MS);

// ---------------------------------------------------------------------------------------
// Parámetros guardados (PARAMETROS.json en el servidor local): se cargan al abrir y se guardan al cambiarlos.
// La precisión se guarda sola al mover el deslizador; IP, puerto y nº de bots, al confirmar el cambio y al conectar.
// ---------------------------------------------------------------------------------------
async function cargarParametros() {
    try {
        const respuesta = await fetch('/api/parametros', { cache: 'no-store' });
        if (!respuesta.ok) throw new Error('HTTP ' + respuesta.status);
        const p = await respuesta.json();
        if (typeof p.ip === 'string' && p.ip) $('ipv4').value = p.ip;
        if (Number.isInteger(p.puerto)) $('puerto').value = p.puerto;
        if (Number.isInteger(p.bots)) $('numbots').value = p.bots;
        if (Number.isFinite(p.precision)) { deslizador.value = p.precision; $('precisionValor').textContent = p.precision; }
    } catch (err) {
        console.error('No se pudieron cargar los parámetros guardados:', err);
    }
}
function guardarParametros(cambio) {
    fetch('/api/parametros', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cambio)
    }).catch((err) => console.error('No se pudieron guardar los parámetros:', err));
}
// Solo se envían valores válidos (el servidor también los valida y descarta los que no lo sean).
$('ipv4').addEventListener('change', () => {
    const ip = $('ipv4').value.trim();
    if (ip && ip.length <= 253 && /^[A-Za-z0-9._:\-\[\]]+$/.test(ip)) guardarParametros({ ip });
});
$('puerto').addEventListener('change', () => {
    const puerto = Number($('puerto').value);
    if (Number.isInteger(puerto) && puerto >= 1 && puerto <= 65535) guardarParametros({ puerto });
});
$('numbots').addEventListener('change', () => {
    const bots = Number($('numbots').value);
    if (Number.isInteger(bots) && bots >= 1 && bots <= MAX_BOTS) guardarParametros({ bots });
});

cargarParametros().then(() => { if (AUTO_CONECTAR) conectar(); });
