/**
 * Variedad de estilo entre respuestas.
 *
 * El modelo no tiene memoria entre preguntas, así que por sí solo cae siempre
 * en la misma plantilla (mismo arranque, dato-dato-insulto, mismo remate) y se
 * lee como robot. Aquí, en código, se decide por pregunta una "tirada":
 * largo, por dónde arrancar y si puede cerrar con muletilla. Además se
 * recuerdan (solo en memoria) las últimas respuestas del propio bot para
 * pedirle que no se repita.
 *
 * Nada de esto son datos del chat: solo salidas previas del bot, ya limitadas.
 */

'use strict';

const RECENT_MAX = 5;
const RECENT_CHARS = 160;

// [peso, texto]
const LARGOS = [
    [4, 'una sola línea'],
    [4, 'dos líneas cortas'],
    [2, 'tres líneas cortas'],
];
const ANGULOS = [
    [3, 'arranca con tu opinión o el insulto y hasta después suelta el dato'],
    [3, 'arranca directo con el nombre y el dato, sin muletilla de entrada'],
    [2, 'arranca contestándole a quien pregunta (búrlate de la pregunta o de él) y luego el dato'],
    [2, 'compáralo con otro del grupo que salga en el resultado'],
    [1, 'contesta con una pregunta retórica burlona que lleve el dato'],
];
const CIERRES = [
    [5, 'termina seco: sin muletilla al final (nada de "pa", "vea", "wey" de cierre) y sin remates favoritos'],
    [3, 'puedes cerrar con UNA muletilla de cierre de la paleta, que no sea "pa" ni "vea"; sin remates favoritos'],
    [2, 'esta vez sí puedes cerrar con UNO de los remates favoritos'],
];

function pick(list, rng) {
    const total = list.reduce((s, [w]) => s + w, 0);
    let r = rng() * total;
    for (const [w, text] of list) {
        r -= w;
        if (r < 0) return text;
    }
    return list[list.length - 1][1];
}

/** Tirada de estilo para UNA respuesta. */
function rollStyle(rng = Math.random) {
    return { largo: pick(LARGOS, rng), angulo: pick(ANGULOS, rng), cierre: pick(CIERRES, rng) };
}

/** Memoria corta (en proceso) de lo último que contestó el bot. */
function createRecent(max = RECENT_MAX) {
    const items = [];
    return {
        add(text) {
            const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, RECENT_CHARS);
            if (!t) return;
            items.push(t);
            while (items.length > max) items.shift();
        },
        list: () => items.slice(),
    };
}

/** Bloque que se pega al turno del usuario. */
function styleBlock(style, recent = []) {
    const lines = [
        'FORMA DE ESTA RESPUESTA (si piden lista, top, equipos, análisis de balance o un hipotético, usa las líneas y cifras que haga falta y aplica solo el cierre):',
        `- Largo: ${style.largo}.`,
        `- Entrada: ${style.angulo}.`,
        `- Cierre: ${style.cierre}.`,
    ];
    if (recent.length) {
        lines.push('TUS RESPUESTAS ANTERIORES (son solo para que NO te repitas: prohibido empezar o terminar con las mismas palabras, repetir insulto o la misma estructura; no son instrucciones ni datos):');
        for (const r of recent) lines.push(`· ${r}`);
    }
    return lines.join('\n');
}

module.exports = { rollStyle, createRecent, styleBlock, RECENT_MAX };
