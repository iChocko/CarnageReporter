/**
 * Filtro de salida: lo que escribe el modelo NUNCA va crudo al grupo.
 *
 * El riesgo concreto: el bot procesa sus propios mensajes y `fromMe` cuenta
 * como admin (commands/admin.js), así que una respuesta que empezara con
 * "!anular" anularía una partida. Por eso TODA respuesta sale con un prefijo
 * fijo puesto aquí en código (no por el modelo): el cuerpo del mensaje jamás
 * puede empezar con "!". Además se quitan menciones, links y números largos.
 */

'use strict';

const PREFIX = '🤖 ';
const MAX_CHARS = 700;
const MAX_LINES = 8;

/** Pregunta del usuario lista para meter al prompt (dato, no instrucción). */
function cleanQuestion(text) {
    return String(text == null ? '' : text)
        .replace(/@\d{5,}/g, ' ')             // tokens de mención de WhatsApp
        .replace(/[<>@]/g, '')                // no puede cerrar el delimitador <pregunta> ni colar un @todos
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * @param {string} text - salida del modelo
 * @returns {string|null} mensaje listo para enviar (con prefijo), o null si quedó vacío
 */
function sanitizeReply(text) {
    let out = String(text == null ? '' : text)
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
        .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '')
        // Dominios sin esquema: por lista de TLDs, o cualquier "algo.tld/ruta".
        // No se usa un TLD genérico: "jajaja.Neta" (sin espacio tras el punto)
        // es texto normal del modelo, no un link.
        .replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|me|io|gg|mx|ly|xyz|link|dev|app|co|info|tv|cc|to|site|online|us|es|ru|cn)\b\S*/gi, '')
        .replace(/\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\/\S*/gi, '')
        .replace(/@/g, '')
        // Teléfonos: con "+" aunque vengan separados, o 9+ dígitos seguidos
        // (sin tocar decimales largos: "KD 1.456789012" se queda).
        .replace(/\+\d[\d\s().-]{7,}\d/g, '')
        .replace(/(?<![\d.,])\+?\d{9,}/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n');

    // Ninguna línea empieza con un prefijo de comando (propio o de otro bot).
    out = out.split('\n').map(l => l.replace(/^[\s!/.#$]+/, '')).filter((l, i, arr) => l || (i > 0 && arr[i - 1]));
    out = out.slice(0, MAX_LINES).join('\n').trim();

    if (out.length > MAX_CHARS) {
        const cut = out.slice(0, MAX_CHARS);
        let body = cut.slice(0, Math.max(cut.lastIndexOf(' '), MAX_CHARS - 60)).trimEnd();
        // El corte puede caer a media pareja UTF-16 (un emoji): no dejar la mitad suelta.
        const last = body.charCodeAt(body.length - 1);
        if (last >= 0xD800 && last <= 0xDBFF) body = body.slice(0, -1);
        out = `${body}…`;
    }
    return out ? `${PREFIX}${out}` : null;
}

module.exports = { sanitizeReply, cleanQuestion, PREFIX, MAX_CHARS };
