// ============================================================
// index.js
// MARTIN IA SELLER
// VERSIÓN HÍBRIDA + CONTEXTO + HORARIOS CONTROLADOS
// ============================================================

import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import cors from 'cors';
import dotenv from 'dotenv';
import Groq from 'groq-sdk';
import { AsyncLocalStorage } from 'node:async_hooks';

import { loadSeller } from './utils/loader.js';

import {
    listarModelosDisponibles as listarModelosDisponiblesOriginal,
    obtenerVehiculo as obtenerVehiculoOriginal
} from './utils/dataSource.js';

import {
    guardarLead as guardarLeadEnSheets
} from './config/googleSheets.js';


// Catálogo por mensaje: evita descargar VEHICULOS varias veces durante
// la misma conversación, sin mantener datos comerciales entre mensajes.
// Las solicitudes de distintos clientes nunca comparten el catálogo.
const contextoCatalogo = new AsyncLocalStorage();

async function listarModelosDisponibles() {
    const contexto = contextoCatalogo.getStore();
    if (!contexto) return listarModelosDisponiblesOriginal();
    if (!contexto.catalogo) {
        const inicio = Date.now();
        contexto.catalogo = Promise.resolve().then(() => listarModelosDisponiblesOriginal());
        contexto.catalogo.then(
            () => console.log(`⏱️ [${contexto.requestId}] catálogo Sheets: ${Date.now() - inicio} ms (una lectura por mensaje)`),
            error => console.warn(`⚠️ [${contexto.requestId}] Error catálogo:`, error.message)
        );
    } else {
        contexto.reutilizaciones += 1;
    }
    return contexto.catalogo;
}

// Conserva la consulta específica: obtenerVehiculo incluye CUOTAS en Apps Script.
async function obtenerVehiculo(modeloKey) {
    return obtenerVehiculoOriginal(modeloKey);
}

dotenv.config();


// ============================================================
// 1. APP
// ============================================================

const app = express();

app.use(cors());
app.use(express.json({
    verify(req, res, buf) {
        if (req.method === 'POST' && req.path === '/webhook') {
            req.rawMetaBody = Buffer.from(buf);
        }
    }
}));
app.use(express.static('public'));


// ============================================================
// 2. CONFIGURACIÓN SELLER
// ============================================================

const seller = await loadSeller();

// Identidad independiente del nombre interno de la carpeta del seller.
const ASESOR_ID = String(process.env.ASESOR_ID || 'cristian').trim();
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(ASESOR_ID)) throw new Error('ASESOR_ID invalido');

const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY
});

const GROQ_MODEL =
    process.env.GROQ_MODEL ||
    'qwen/qwen3.8-27b';


// ============================================================
// PRESUPUESTO DE LATENCIA
// ============================================================
// ManyChat necesita recibir la respuesta con margen. El objetivo operativo
// es <= 9 s punta a punta; por eso la llamada de interpretación a Qwen tiene
// un presupuesto acotado y existe un fallback conversacional seguro.
//
// IMPORTANTE: Martín NO mantiene catálogo ni datos comerciales en caché.
// VEHICULOS y CUOTAS se consultan en Google Sheets cuando hacen falta.

const MAX_MS_INTERPRETACION_IA = 4200;

function conTimeout(promise, ms, etiqueta = 'operación') {
    let timer;
    const limite = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`${etiqueta} excedió ${ms} ms`);
            error.code = 'MARTIN_TIMEOUT';
            reject(error);
        }, ms);
    });

    return Promise.race([promise, limite])
        .finally(() => clearTimeout(timer));
}


// ============================================================
// WHATSAPP CLOUD API - CONFIGURACIÓN
// ============================================================
//
// Estas variables se configuran en Render.
// No escribir tokens ni secretos directamente en este archivo.
//
// ============================================================

const WHATSAPP_TOKEN =
    process.env.WHATSAPP_TOKEN;

const WHATSAPP_PHONE_NUMBER_ID =
    process.env.WHATSAPP_PHONE_NUMBER_ID;

const WHATSAPP_VERIFY_TOKEN =
    process.env.WHATSAPP_VERIFY_TOKEN;

const WHATSAPP_API_VERSION =
    process.env.WHATSAPP_API_VERSION || 'v25.0';

const MARTIN_SHEETS_WEBAPP_URL =
    process.env.MARTIN_SHEETS_WEBAPP_URL ||
    'https://script.google.com/macros/s/AKfycbw6jYaY3JU5I79i5BoUX9jP_hcOljlwuASSZhZ-RE7wkTVb-yExuVA9Nfv1UhgB9w3o/exec';



// ============================================================
// 3. MEMORIA TEMPORAL
// ============================================================
//
// Por ahora vive en RAM.
//
// Leads de WhatsApp → Google Sheets (activo).
// Memoria conversacional → RAM por ahora.
// Seguimientos automáticos → próxima etapa.
//
// ============================================================

const clientes = {};


const modosAtencion = new Map();

// V5: una cola por contacto. Nunca procesamos dos mensajes del mismo
// teléfono al mismo tiempo. Esto evita carreras de estado cuando el cliente
// escribe rápido o ManyChat reintenta una solicitud.
const colasPorContacto = new Map();
let secuenciaSolicitudes = 0;

function ejecutarEnColaContacto(clave, tarea) {
    const id = String(clave || 'sin-id');
    const anterior = colasPorContacto.get(id) || Promise.resolve();

    const actual = anterior
        .catch(() => {})
        .then(tarea);

    colasPorContacto.set(id, actual);

    // No crear una promesa rechazada sin manejador cuando falle una tarea.
    actual.then(
        () => { if (colasPorContacto.get(id) === actual) colasPorContacto.delete(id); },
        () => { if (colasPorContacto.get(id) === actual) colasPorContacto.delete(id); }
    );

    return actual;
}

const MINUTOS_REACTIVACION = 30;
const FRASE_CIERRE_HUMANO =
    'perfecto cualquier otra consulta podes escribirnos por aca';

function normalizarTelefono(valor = '') {
    return String(valor || '')
        .replace(/\D/g, '')
        .trim();
}

function normalizarComandoHumano(texto = '') {
    return normalizar(texto)
        .replace(/[^\p{L}\p{N}\s]/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function getEstadoAtencion(telefono) {
    const clave = normalizarTelefono(telefono);

    if (!clave) {
        return {
            modo: 'IA',
            reactivarDespuesDe: null,
            historialHumano: []
        };
    }

    if (!modosAtencion.has(clave)) {
        modosAtencion.set(clave, {
            modo: 'IA',
            reactivarDespuesDe: null,
            historialHumano: []
        });
    }

    return modosAtencion.get(clave);
}

function getModoAtencion(telefono) {
    const estado = getEstadoAtencion(telefono);

    // Tanto HUMANO como ESPERA tienen vencimiento. El reloj representa
    // 30 minutos desde el ÚLTIMO mensaje del asesor, nunca del cliente.
    if (
        (estado.modo === 'HUMANO' || estado.modo === 'ESPERA') &&
        estado.reactivarDespuesDe &&
        Date.now() >= estado.reactivarDespuesDe
    ) {
        estado.modo = 'IA';
        estado.reactivarDespuesDe = null;

        console.log(
            `🤖 Martín reactivado automáticamente para ${normalizarTelefono(telefono)} tras ${MINUTOS_REACTIVACION} min sin mensajes del asesor`
        );
    }

    return estado.modo;
}

function setModoAtencion(telefono, modo, opciones = {}) {
    const clave = normalizarTelefono(telefono);
    if (!clave) return;

    const estado = getEstadoAtencion(clave);
    const solicitado = String(modo || '').toUpperCase();
    const nuevoModo =
        ['IA', 'HUMANO', 'ESPERA'].includes(solicitado)
            ? solicitado
            : 'IA';

    estado.modo = nuevoModo;

    // Una intervención humana siempre duerme a Martín por 30 minutos
    // desde el último mensaje DEL ASESOR. ESPERA conserva la compatibilidad
    // con el cierre manual, pero usa exactamente la misma caducidad.
    if (nuevoModo === 'HUMANO' || nuevoModo === 'ESPERA') {
        estado.reactivarDespuesDe =
            opciones.reactivarDespuesDe ||
            Date.now() + MINUTOS_REACTIVACION * 60 * 1000;
    } else {
        estado.reactivarDespuesDe = null;
    }

    console.log(`🧭 Modo ${nuevoModo} para ${clave}`);
}

function registrarHistorialHumano(telefono, rol, mensaje) {
    const estado = getEstadoAtencion(telefono);
    const texto = String(mensaje || '').trim();
    if (!texto) return;

    estado.historialHumano.push({
        rol,
        mensaje: texto,
        fecha: Date.now()
    });

    if (estado.historialHumano.length > 20) {
        estado.historialHumano = estado.historialHumano.slice(-20);
    }
}

function volcarHistorialHumanoEnCliente(telefono, cliente) {
    const estado = getEstadoAtencion(telefono);

    if (!Array.isArray(estado.historialHumano) ||
        estado.historialHumano.length === 0) {
        return;
    }

    for (const item of estado.historialHumano) {
        guardarHistorial(
            cliente,
            item.rol === 'humano' ? 'asesor' : 'cliente',
            item.mensaje
        );
    }

    estado.historialHumano = [];
    console.log(
        `🧠 Contexto humano incorporado para ${normalizarTelefono(telefono)}`
    );
}

function esFraseCierreHumano(texto) {
    return normalizarComandoHumano(texto) === FRASE_CIERRE_HUMANO;
}

function reiniciarEsperaSiCorresponde(telefono) {
    const estado = getEstadoAtencion(telefono);
    if (estado.modo !== 'ESPERA') return;

    estado.reactivarDespuesDe =
        Date.now() + MINUTOS_REACTIVACION * 60 * 1000;

    console.log(
        `⏳ Espera reiniciada ${MINUTOS_REACTIVACION} min para ${normalizarTelefono(telefono)}`
    );
}

function esperar(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}


const memoriasCargadas = new Set();

async function leerMemoriaSheets(telefono) {
    const clave = normalizarTelefono(telefono);
    if (!clave) return null;
    try {
        const url = `${MARTIN_SHEETS_WEBAPP_URL}?action=memoria&telefono=${encodeURIComponent(clave)}&asesorId=${encodeURIComponent(ASESOR_ID)}`;
        // Abort real de la consulta y límite que incluye también leer el JSON.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3500);
        try {
            const r = await fetch(url, { signal: controller.signal });
            const data = await r.json();
            if (!r.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${r.status}`);
            return data?.memoria || null;
        } finally {
            clearTimeout(timer);
        }
    } catch (e) {
        console.error('⚠️ No se pudo leer MEMORIA:', e.message);
        throw e; // No confundir fallo de red con memoria inexistente.
    }
}

async function escribirMemoriaSheets(memoria) {
    const clave = normalizarTelefono(memoria?.telefono);
    if (!clave) return false;
    try {
        const r = await fetch(MARTIN_SHEETS_WEBAPP_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({
                action: 'guardarMemoria',
                memoria: { ...memoria, telefono: clave, asesorId: ASESOR_ID }
            })
        });
        const data = await r.json();
        if (!r.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${r.status}`);
        return true;
    } catch (e) {
        console.error('⚠️ No se pudo guardar MEMORIA:', e.message);
        return false;
    }
}

function resumenConversacionPersistente(cliente) {
    return (cliente?.historial || [])
        .slice(-12)
        .map(x => `${x.rol}: ${x.mensaje}`)
        .join(' | ')
        .slice(0, 3500);
}

function resumenHumanoPersistente(telefono) {
    const estado = getEstadoAtencion(telefono);
    return (estado?.historialHumano || [])
        .slice(-20)
        .map(x => `${x.rol === 'humano' ? 'asesor' : 'cliente'}: ${x.mensaje}`)
        .join(' | ')
        .slice(0, 3500);
}

async function cargarMemoriaPersistente(telefono, cliente) {
    const clave = normalizarTelefono(telefono);
    if (!clave || memoriasCargadas.has(clave)) return;

    let m;
    try {
        m = await leerMemoriaSheets(clave);
    } catch {
        // Se podrá reintentar en el siguiente mensaje; no marcar como cargada.
        return;
    }
    memoriasCargadas.add(clave);
    if (!m) return;

    if (!cliente.nombre && m.nombre) cliente.nombre = String(m.nombre);
    if (!cliente.modelo && m.modeloInteres) cliente.modelo = String(m.modeloInteres);
    if (!cliente.metodo && m.metodoInteres) cliente.metodo = String(m.metodoInteres);
    if (m.estadoConversacion) cliente.etapa = String(m.estadoConversacion);
    if (m.ultimaIntencion) cliente.ultimaIntencionPersistente = String(m.ultimaIntencion);

    if (m.resumenConversacion) {
        guardarHistorial(cliente, 'contexto',
            `Resumen de conversación anterior: ${String(m.resumenConversacion)}`);
    }
    if (m.resumenIntervencionHumana) {
        guardarHistorial(cliente, 'contexto',
            `Resumen de la última intervención humana: ${String(m.resumenIntervencionHumana)}`);
    }

    if (getModoAtencion(clave) !== 'IA') return;

    const modo = String(m.modo || 'IA').toUpperCase();
    const reactivar = m.reactivarDespuesDe ? new Date(m.reactivarDespuesDe).getTime() : 0;

    if (
        (modo === 'HUMANO' || modo === 'ESPERA') &&
        reactivar > Date.now()
    ) {
        setModoAtencion(clave, modo, { reactivarDespuesDe: reactivar });
    } else {
        // Compatibilidad con memorias antiguas: un HUMANO viejo sin fecha
        // de reactivación no puede dejar a Martín dormido indefinidamente.
        setModoAtencion(clave, 'IA');
    }

    console.log(`🧠 Memoria recuperada: ${clave}`);
}

async function guardarMemoriaPersistente(telefono, cliente, extras = {}) {
    const clave = normalizarTelefono(telefono);
    if (!clave) return false;

    const modo = getModoAtencion(clave);
    const estado = getEstadoAtencion(clave);

    const memoria = {
        telefono: clave,
        nombre: extras.nombre || cliente?.nombre || '',
        modeloInteres: cliente?.modelo || '',
        metodoInteres: cliente?.metodo || '',
        estadoConversacion: cliente?.etapa || 'inicio',
        ultimaIntencion: extras.ultimaIntencion || cliente?.ultimaIntencionPersistente || '',
        resumenConversacion: resumenConversacionPersistente(cliente),
        resumenIntervencionHumana:
            extras.resumenIntervencionHumana !== undefined
                ? extras.resumenIntervencionHumana
                : resumenHumanoPersistente(clave),
        ultimaInteraccion: new Date().toISOString(),
        modo,
        reactivarDespuesDe:
            (modo === 'HUMANO' || modo === 'ESPERA') && estado?.reactivarDespuesDe
                ? new Date(estado.reactivarDespuesDe).toISOString()
                : '',
        ultimaRespuestaMartin: cliente?.ultimoMensajeMartin || ''
    };

    const ok = await escribirMemoriaSheets(memoria);
    if (ok) console.log(`💾 Memoria sincronizada: ${clave} (${modo})`);
    return ok;
}


function getCliente(userId) {

    if (!clientes[userId]) {

        clientes[userId] = {

            etapa: 'inicio',

            nombre: null,

            modelo: null,

            metodo: null,

            usoVehiculo: null,

            decisionCompra: null,

            capitalDirectaTipo: null,

            capitalDirectaDetalle: null,

            calificacionCompletada: false,

            llamadaConjuntaOfrecida: false,

            llamadaConjuntaRechazada: false,

            historial: [],

            esperandoRespuesta: null,

            opcionesEsperadas: [],

            // Variantes de un mismo modelo pendientes de elección.
            // Se completa dinámicamente desde VEHICULOS cuando una consulta
            // coincide con más de una versión (por ejemplo MT / AT).
            variantesPendientes: [],

            derivacionSolicitada: false,

            horarioContacto: null,

            ultimaInteraccion: Date.now(),

            ultimoMensajeMartin: null,

            seguimiento20mEnviado: false,

            seguimiento24hEnviado: false
        };
    }

    return clientes[userId];
}


function guardarHistorial(cliente, rol, mensaje) {

    if (rol === 'martin') mensaje = aproximarImportes(mensaje);
    cliente.historial.push({
        rol,
        mensaje,
        fecha: Date.now()
    });


    if (cliente.historial.length > 30) {

        cliente.historial =
            cliente.historial.slice(-30);
    }


    cliente.ultimaInteraccion =
        Date.now();


    if (rol === 'martin') {

        cliente.ultimoMensajeMartin =
            mensaje;
    }
}


// ============================================================
// 4. UTILIDADES
// ============================================================

function normalizar(texto = '') {

    return String(texto)
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}



function numeroDesdeMonto(valor) {

    if (
        typeof valor === 'number' &&
        Number.isFinite(valor)
    ) {
        return valor;
    }

    if (
        valor === null ||
        valor === undefined ||
        valor === ''
    ) {
        return null;
    }

    let texto =
        String(valor)
            .trim()
            .replace(/ARS/gi, '')
            .replace(/\$/g, '')
            .replace(/\s/g, '');

    if (!texto) {
        return null;
    }

    if (texto.includes(',')) {

        texto =
            texto
                .replace(/\./g, '')
                .replace(',', '.');

    } else {

        const puntos =
            (texto.match(/\./g) || []).length;

        if (puntos >= 1) {
            texto =
                texto.replace(/\./g, '');
        }
    }

    texto =
        texto.replace(
            /[^0-9.-]/g,
            ''
        );

    const numero =
        Number(texto);

    return Number.isFinite(numero)
        ? numero
        : null;
}


function formatearPesos(valor) {

    const numero =
        numeroDesdeMonto(valor);

    if (numero === null) {

        return String(
            valor || ''
        ).trim();
    }

    return (
        '$' +
        Math.round(numero)
            .toLocaleString('es-AR')
    );
}


function formatearPorcentaje(valor) {

    if (
        valor === null ||
        valor === undefined ||
        valor === ''
    ) {
        return '';
    }

    if (
        typeof valor === 'string' &&
        valor.includes('%')
    ) {

        const limpio =
            valor.trim();

        return limpio;
    }

    let numero =
        Number(
            String(valor)
                .replace(',', '.')
                .trim()
        );

    if (!Number.isFinite(numero)) {
        return String(valor).trim();
    }

    // Compatibilidad con celdas antiguas de Sheets:
    // 0.20 -> 20%
    if (
        numero > 0 &&
        numero <= 1
    ) {
        numero *= 100;
    }

    return (
        Number.isInteger(numero)
            ? String(numero)
            : String(
                Number(
                    numero.toFixed(2)
                )
            )
    ) + '%';
}


function textoCuotasEntrega(valor) {

    const texto =
        String(
            valor || ''
        ).trim();

    if (!texto) {
        return '';
    }

    const varias =
        /[,y\/-]/i.test(texto);

    return varias
        ? `en las cuotas ${texto}`
        : `en la cuota ${texto}`;
}


function respuestaUsoVehiculo(mensaje) {

    const t = normalizar(mensaje);

    if (
        contieneAlguna(t, [
            'trabajo',
            'laburo',
            'trabajar',
            'reparto',
            'repartir',
            'uber',
            'cabify',
            'taxi',
            'comercial'
        ])
    ) {
        return 'trabajo';
    }

    if (
        contieneAlguna(t, [
            'uso general',
            'personal',
            'familia',
            'familiar',
            'pasear',
            'viajar',
            'particular'
        ])
    ) {
        return 'uso general';
    }

    return String(mensaje || '').trim();
}


function decisionEsCompartida(mensaje) {

    const t = normalizar(mensaje);

    return contieneAlguna(t, [
        'con mi esposa',
        'con mi esposo',
        'con mi pareja',
        'con mi novia',
        'con mi novio',
        'con mi marido',
        'con mi mujer',
        'con mi socio',
        'con mi socia',
        'con alguien',
        'entre los dos',
        'entre ambos',
        'los dos',
        'mi pareja',
        'mi esposa',
        'mi esposo',
        'mi socio',
        'mi socia'
    ]);
}


function decisionEsIndividual(mensaje) {

    const t = normalizar(mensaje);

    return contieneAlguna(t, [
        'solo',
        'sola',
        'yo solo',
        'yo sola',
        'decido yo',
        'por mi cuenta',
        'yo mismo',
        'yo misma'
    ]);
}


async function sincronizarLeadWhatsApp(
    telefono,
    nombre,
    cliente
) {

    try {

        const resumen =
            cliente.historial
                .slice(-6)
                .map(
                    item =>
                        `${item.rol}: ${item.mensaje}`
                )
                .join(' | ')
                .slice(0, 1500);

        await guardarLeadEnSheets({
            asesorId: ASESOR_ID,

            telefono:
                String(
                    telefono || ''
                ).trim(),

            nombre:
                nombre ||
                cliente.nombre ||
                '',

            modelo:
                cliente.modelo ||
                '',

            metodo:
                cliente.metodo ||
                '',

            estado:
                cliente.etapa ||
                'inicio',

            ultimaInteraccion:
                new Date(
                    cliente.ultimaInteraccion ||
                    Date.now()
                ).toISOString(),

            resumen,

            derivadoA:
                (
                    cliente.derivacionSolicitada ||
                    cliente.etapa === 'derivado'
                )
                    ? (
                        'Edgardo u Orlando'
                    )
                    : '',

            horarioContacto:
                cliente.horarioContacto ||
                '',

            seguimiento20m:
                cliente.seguimiento20mEnviado
                    ? 'SI'
                    : 'NO',

            seguimiento24h:
                cliente.seguimiento24hEnviado
                    ? 'SI'
                    : 'NO'
        });


        console.log(
            `📊 Lead sincronizado: ${telefono}`
        );


    } catch (error) {

        // Un problema de Sheets no debe bloquear la conversación.
        console.error(
            '⚠️ No se pudo sincronizar LEADS:',
            error.message
        );
    }
}


function contieneAlguna(texto, palabras) {

    const t =
        normalizar(texto);


    return palabras.some(
        palabra =>
            t.includes(
                normalizar(palabra)
            )
    );
}


function esConfirmacionSimple(texto) {

    const t =
        normalizar(texto);


    const confirmaciones = [

        'si',
        'dale',
        'ok',
        'okay',
        'bueno',
        'perfecto',
        'claro',
        'de una',
        'esta bien',
        'me sirve',
        'si dale',
        'dale si',
        'si claro',
        'si por favor'
    ];


    return confirmaciones.includes(t);
}


function esNegacionSimple(texto) {

    const t =
        normalizar(texto);


    const negaciones = [

        'no',
        'no gracias',
        'ahora no',
        'por ahora no',
        'despues',
        'mas adelante',
        'dejalo'
    ];


    return negaciones.includes(t);
}


function esSaludo(texto) {

    const t =
        normalizar(texto);


    const saludos = [

        'hola',
        'buenas',
        'buen dia',
        'buenas tardes',
        'buenas noches',
        'que tal',
        'como estas'
    ];


    return saludos.includes(t);
}


function tieneSaludoInicial(texto) {

    const t = normalizar(texto);

    return /^(hola|buenas|buen dia|buenas tardes|buenas noches|que tal|como estas)(\b|[,!.?])/i.test(t);
}


function nombreVehiculo(vehiculo, fallback) {

    return (
        vehiculo?.modelo ||
        fallback?.toUpperCase() ||
        'el vehículo'
    );
}


// ============================================================
// 5. DETECTAR REFERENCIA TEMPORAL
// ============================================================
//
// IMPORTANTE:
//
// Martin NO debe considerar cualquier texto como horario.
//
// Ejemplos válidos:
//
// mañana a las 10
// hoy a las 20
// el lunes a la tarde
// esta tarde
// tipo 10 de la mañana
// después de las 18
// enseguida a las 8 de la noche
//
// Ejemplos NO válidos:
//
// detalle de las cuotas
// esperá
// ok
// antes decime el precio
//
// ============================================================

function tieneReferenciaTemporal(mensaje) {

    const texto =
        normalizar(mensaje);


    const referencias = [

        'hoy',
        'manana',
        'pasado manana',

        'lunes',
        'martes',
        'miercoles',
        'jueves',
        'viernes',
        'sabado',
        'domingo',

        'esta manana',
        'esta tarde',
        'esta noche',

        'a la manana',
        'por la manana',
        'a la tarde',
        'por la tarde',
        'a la noche',
        'por la noche',

        'temprano',
        'mediodia',
        'medio dia',
        'despues del mediodia',

        'enseguida',
        'en un rato'
    ];


    if (
        referencias.some(
            referencia =>
                texto.includes(referencia)
        )
    ) {

        return true;
    }


    // --------------------------------------------------------
    // HORAS EXPLÍCITAS
    // --------------------------------------------------------
    //
    // a las 8
    // a las 20
    // tipo 10
    // tipo 10:30
    // 18:00
    // 8 pm
    //
    // --------------------------------------------------------

    const patronesHora = [

        /\ba las?\s+\d{1,2}(?::\d{2})?\b/,

        /\btipo\s+\d{1,2}(?::\d{2})?\b/,

        /\b\d{1,2}:\d{2}\b/,

        /\b\d{1,2}\s*(am|pm)\b/,

        /\bdespues de las?\s+\d{1,2}\b/,

        /\bantes de las?\s+\d{1,2}\b/
    ];


    return patronesHora.some(
        patron =>
            patron.test(texto)
    );
}


// ============================================================
// 6. DETECCIÓN DIRECTA DE MODELO
// ============================================================

function patronTokenVehiculo(token) {

    return new RegExp(
        `(^|[^a-z0-9])${String(token || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`
    );
}


function descripcionTransmisionVehiculo(vehiculo) {

    const key = normalizar(vehiculo?.key || '');
    const modelo = normalizar(vehiculo?.modelo || '');
    const texto = `${key} ${modelo}`;

    if (
        /(^|[^a-z0-9])at([^a-z0-9]|$)/.test(texto) ||
        texto.includes('automatico') ||
        texto.includes('automatica')
    ) {
        return {
            codigo: 'AT',
            nombre: 'automático'
        };
    }

    if (
        /(^|[^a-z0-9])mt([^a-z0-9]|$)/.test(texto) ||
        texto.includes('manual')
    ) {
        return {
            codigo: 'MT',
            nombre: 'manual'
        };
    }

    return null;
}


function etiquetaVersionVehiculo(vehiculo) {

    const transmision =
        descripcionTransmisionVehiculo(vehiculo);

    if (transmision) {
        return transmision.nombre;
    }

    const modelo =
        String(vehiculo?.modelo || vehiculo?.key || '')
            .trim();

    return modelo || 'otra versión';
}


function nombreFamiliaVehiculos(vehiculos = []) {

    if (!Array.isArray(vehiculos) || vehiculos.length === 0) {
        return 'este modelo';
    }

    const modelos = vehiculos
        .map(v => String(v?.modelo || '').trim())
        .filter(Boolean);

    if (modelos.length === 0) {
        return String(vehiculos[0]?.key || 'este modelo').toUpperCase();
    }

    const tokenizados = modelos.map(modelo => modelo.split(/\s+/));
    const limite = Math.min(...tokenizados.map(tokens => tokens.length));
    const comunes = [];

    for (let i = 0; i < limite; i++) {
        const base = normalizar(tokenizados[0][i]);
        if (tokenizados.every(tokens => normalizar(tokens[i]) === base)) {
            comunes.push(tokenizados[0][i]);
        } else {
            break;
        }
    }

    // Marca + modelo suele ser suficiente: "Peugeot 208", "Citroën C3", etc.
    if (comunes.length >= 2) {
        return comunes.slice(0, 2).join(' ');
    }

    return comunes.join(' ') || modelos[0];
}


function respuestaElegirVersion(vehiculos = []) {

    const familia = nombreFamiliaVehiculos(vehiculos);
    const etiquetas = vehiculos.map(etiquetaVersionVehiculo);
    const unicas = [...new Set(etiquetas)];

    let opciones;

    if (unicas.length === vehiculos.length) {
        opciones = unicas;
    } else {
        // Si dos variantes comparten la misma transmisión, mostramos el nombre
        // comercial para no ocultar una segunda diferencia relevante.
        opciones = vehiculos.map(v => String(v?.modelo || v?.key || '').trim());
    }

    const textoOpciones =
        opciones.length === 1
            ? opciones[0]
            : opciones.length === 2
                ? `${opciones[0]} y ${opciones[1]}`
                : `${opciones.slice(0, -1).join(', ')} y ${opciones[opciones.length - 1]}`;

    return `Tengo ${vehiculos.length} versiones del ${familia}: ${textoOpciones}. ¿Cuál te interesa?`;
}



function cuotaIngresoVehiculo(vehiculo) {
    return numeroDesdeMonto(
        vehiculo?.cuota_1 ||
        vehiculo?.cuota1 ||
        vehiculo?.suscripcion ||
        null
    );
}


function extraerReferenciasDeMonto(mensaje) {
    const texto = String(mensaje || '').replace(/(\d)\s*(?:gambas?|k)\b/gi, '$1 mil');
    const coincidencias = texto.match(/\$?\s*\d[\d.\s]*(?:,\d+)?\s*(?:mil|lucas?)?/gi) || [];
    const montos = [];

    for (const coincidencia of coincidencias) {
        const normal = normalizar(coincidencia);
        const usaMiles = /\b(mil|luca|lucas)\b/.test(normal);
        const limpio = normal
            .replace(/\$/g, '')
            .replace(/\b(mil|luca|lucas)\b/g, '')
            .trim();

        let numero = numeroDesdeMonto(limpio);
        if (numero === null) continue;

        if (usaMiles) {
            numero *= 1000;
        } else if (numero > 0 && numero < 1000) {
            // En una conversación sobre cuotas, "la de 135" suele ser una
            // referencia abreviada a 135 mil. Solo se usará si identifica
            // inequívocamente una de las opciones reales de Sheets.
            numero *= 1000;
        }

        montos.push(numero);
    }

    return [...new Set(montos)];
}


function consultaPresupuestoRetiro(mensaje) {
    const t = normalizar(mensaje);
    return /\b(retirar|retirarlo|retiro|sacar|sacarlo)\b/.test(t) && /\b(cuanto|monto|pagar|necesito|necesitaria|dinero|plata)\b/.test(t) && !/\b(gastos|bonific|promocion|contado|directa)\w*/.test(t) && !/cuota\s+\d/.test(t);
}
function consultaPautaExplicita(mensaje) {
    return /\b(promocion|pauta|bonific\w*|gastos de entrega)\b/.test(normalizar(mensaje));
}
function respuestaPautaComun(vehiculos, mensaje, inicial = false) {
    if ((!inicial && !consultaPautaExplicita(mensaje)) || consultaFueraDePauta(mensaje) || !vehiculos.length) return '';
    const pautas = vehiculos.map(v => redactarPauta(pautaVigente(v)));
    // Comparar beneficio comunicado, no diferencias de espacios o puntuación.
    const canon = p => normalizar(p).replace(/\s+/g, ' ').replace(/[.!]+$/g, '').trim();
    if (!pautas[0] || !pautas.every(p => canon(p) === canon(pautas[0]))) return '';
    const requisitos = vehiculos.length === 1 && pideRequisitosParaEmpezar(mensaje) ? textoIngresoComercial(vehiculos[0]) : '';
    return [pautas[0], requisitos].filter(Boolean).join(' ');
}
function textoIngresoComercial(v) {
    const requisitos = v.requisitos || (v.soloDNI ? 'DNI' : '');
    const cuota = cuotaIngresoVehiculo(v);
    return [requisitos ? `Para ingresar necesitás ${requisitos}.` : '', cuota > 0 ? `La primera cuota es de ${formatearPesos(cuota)} aproximadamente.` : ''].filter(Boolean).join(' ');
}
function preguntaPresupuestoRetiro() {
    return 'Para orientarte mejor, ¿qué monto de cuota mensual se adapta a tu presupuesto? Así puedo recomendarte la versión que más te convenga.';
}
function respuestaVersionComercial(v, anterior = '') {
    return [`Te recomendaría el ${v.codigo || nombreVehiculo(v)}.`, textoIngresoComercial(v), /bonific|promocion/.test(normalizar(anterior)) ? '' : redactarPauta(pautaVigente(v))].filter(Boolean).join(' ');
}

function seleccionarVariantePorContexto(mensaje, vehiculos = [], ultimaRespuestaMartin = '') {
    if (!Array.isArray(vehiculos) || vehiculos.length === 0) return null;

    // 1) Nombre, versión, transmisión u otro detalle explícito ya soportado.
    const porDetalle = filtrarVariantesPorDetalle(mensaje, vehiculos);
    if (porDetalle.length === 1) return porDetalle[0];

    const texto = normalizar(mensaje);
    const plan = texto.match(/\b(\d{1,3}\s*\/\s*\d{1,3})\b/);
    if (plan) {
        const opciones = vehiculos.filter(v => String(v.plan || '').replace(/\s/g, '') === plan[1].replace(/\s/g, ''));
        if (opciones.length === 1) return opciones[0];
    }

    // 2) Referencias naturales por posición respecto de las opciones que
    // Martín acaba de presentar. No hay nombres ni modelos hardcodeados.
    const posiciones = [
        { indice: 0, frases: ['la primera', 'el primero', 'primera opcion', 'primera opción'] },
        { indice: 1, frases: ['la segunda', 'el segundo', 'segunda opcion', 'segunda opción'] },
        { indice: 2, frases: ['la tercera', 'el tercero', 'tercera opcion', 'tercera opción'] }
    ];

    // Respetamos el orden REAL en que Martín presentó las opciones en su
    // respuesta anterior. Así "la primera" no depende del orden interno de Sheets.
    const respuestaAnterior = normalizar(ultimaRespuestaMartin || '');
    const vehiculosEnOrdenPresentado = [...vehiculos].sort((a, b) => {
        const ia = respuestaAnterior.indexOf(normalizar(nombreVehiculo(a)));
        const ib = respuestaAnterior.indexOf(normalizar(nombreVehiculo(b)));
        const pa = ia >= 0 ? ia : Number.MAX_SAFE_INTEGER;
        const pb = ib >= 0 ? ib : Number.MAX_SAFE_INTEGER;
        return pa - pb;
    });

    for (const posicion of posiciones) {
        if (
            posicion.indice < vehiculosEnOrdenPresentado.length &&
            posicion.frases.some(frase => texto.includes(normalizar(frase)))
        ) {
            return vehiculosEnOrdenPresentado[posicion.indice];
        }
    }

    // 3) "La más barata / la cuota más baja": comparamos únicamente cuotas
    // reales de las opciones activas obtenidas de VEHICULOS.
    if (contieneAlguna(mensaje, [
        'la mas barata', 'la más barata', 'el mas barato', 'el más barato',
        'la mas economica', 'la más económica', 'la cuota mas baja',
        'la cuota más baja', 'la mas accesible', 'la más accesible'
    ])) {
        const conCuota = vehiculos
            .map(v => ({ vehiculo: v, cuota: cuotaIngresoVehiculo(v) }))
            .filter(x => x.cuota !== null)
            .sort((a, b) => a.cuota - b.cuota);

        if (conCuota.length > 0) {
            const minimo = conCuota[0].cuota;
            const empatadas = conCuota.filter(x => x.cuota === minimo);
            if (empatadas.length === 1) return empatadas[0].vehiculo;
        }
    }

    // Presupuesto mensual: reutiliza el selector y los importes reales.
    if (/cuota mensual.*(?:adapta|presupuesto)|cuota.*(?:queda bien|destinar mensualmente)|presupuesto.*mensual/.test(respuestaAnterior) && /^\s*(?:la de\s+|hasta\s+|unos\s+)?\$?\s*\d[\d.,]*\s*(?:mil|lucas?|gambas?|k)?\s*(?:mas o menos|aproximadamente|aprox\.?)?\s*$/i.test(normalizar(mensaje))) {
        const monto = extraerReferenciasDeMonto(mensaje)[0];
        const opciones = vehiculos.filter(v => cuotaIngresoVehiculo(v) > 0 && cuotaIngresoVehiculo(v) <= monto).sort((a,b) => cuotaIngresoVehiculo(b)-cuotaIngresoVehiculo(a));
        if (opciones.length && (opciones.length === 1 || cuotaIngresoVehiculo(opciones[0]) !== cuotaIngresoVehiculo(opciones[1]))) return opciones[0];
    }

    // 4) Referencia por monto: "$135.300", "135 mil", "135 lucas", etc.
    // Se acepta solo cuando el monto identifica UNA opción de manera segura.
    const referencias = extraerReferenciasDeMonto(mensaje);
    for (const referencia of referencias) {
        const candidatas = vehiculos.filter(v => {
            const cuota = cuotaIngresoVehiculo(v);
            if (cuota === null) return false;
            return Math.abs(cuota - referencia) <= 1000;
        });

        if (candidatas.length === 1) return candidatas[0];
    }

    return null;
}


function pideListadoVehiculosDisponibles(mensaje) {
    const t = normalizar(mensaje);

    const preguntaDisponibilidad = contieneAlguna(t, [
        'que vehiculo tenes', 'que vehiculos tenes',
        'de que vehiculo tenes info', 'de que vehiculos tenes info',
        'que modelos tenes', 'que modelos hay',
        'que autos tenes', 'que autos hay',
        'que tenes disponible', 'que tienen disponible'
    ]);

    return preguntaDisponibilidad;
}


async function responderListadoVehiculosDisponibles() {
    const vehiculos = await listarModelosDisponibles();
    const nombres = [...new Set(
        vehiculos
            .map(v => String(v?.modelo || '').trim())
            .filter(Boolean)
    )];

    if (nombres.length === 0) {
        return 'En este momento no tengo modelos disponibles para informarte.';
    }

    const texto = nombres.length === 1
        ? nombres[0]
        : nombres.length === 2
            ? `${nombres[0]} y ${nombres[1]}`
            : `${nombres.slice(0, -1).join(', ')} y ${nombres[nombres.length - 1]}`;

    return `Sí. En este momento tengo información de ${texto}. ¿Cuál querés que veamos?`;
}


function pideRequisitosParaEmpezar(mensaje) {
    return contieneAlguna(mensaje, [
        'requisito', 'requisitos', 'dni', 'documentacion', 'documentos',
        'que necesito', 'qué necesito', 'que hace falta', 'qué hace falta',
        'para empezar', 'para arrancar', 'para ingresar'
    ]);
}


// Detecta una preferencia expresada en lenguaje natural por una cuota de entrada
// baja/accesible. No conoce modelos ni montos: solo interpreta el criterio del
// cliente; los valores concretos siguen viniendo exclusivamente de VEHICULOS.
function buscaCuotaDeIngresoAccesible(mensaje) {
    const t = normalizar(mensaje);

    if (contieneAlguna(t, [
        'cuota accesible', 'cuota economica', 'cuota baja',
        'cuota inicial accesible', 'cuota inicial economica', 'cuota inicial baja',
        'cuota de ingreso accesible', 'cuota de ingreso economica', 'cuota de ingreso baja',
        'no quiero pagar mucho', 'no quisiera pagar mucho',
        'no quiero arrancar pagando mucho', 'no quisiera arrancar pagando mucho',
        'no quiero gastar mucho en cuotas', 'lo mas barato', 'mas barato',
        'lo mas economico', 'mas economico'
    ])) {
        return true;
    }

    // Admite modificadores naturales entre "cuota" y la idea de precio:
    // "cuota más bien baja", "cuota lo más baja posible", etc.
    const mencionaCuota = /\b(cuota|cuotas)\b/.test(t);
    const expresaBaja = /\b(baja|bajas|barata|baratas|economica|economicas|accesible|accesibles)\b/.test(t);
    const rechazaAlta = /\b(no quiero|no quisiera|no busco|sin)\b[^.!?]{0,55}\b(alta|altas|cara|caras)\b/.test(t);

    return mencionaCuota && (expresaBaja || rechazaAlta);
}


function respuestaVariantesConCuotasNatural(vehiculos = [], mensaje = '') {
    const conCuota = vehiculos
        .map(v => ({ vehiculo: v, cuota: cuotaIngresoVehiculo(v) }))
        .filter(x => x.cuota !== null)
        .sort((a, b) => a.cuota - b.cuota);

    if (conCuota.length === 0) {
        return respuestaElegirVersion(vehiculos);
    }

    const familia = nombreFamiliaVehiculos(vehiculos);
    const referencias = conCuota.map(x =>
        `${nombreVehiculo(x.vehiculo)} con una cuota inicial de ${formatearPesos(x.cuota)}`
    );
    const textoReferencias = referencias.length === 1
        ? referencias[0]
        : referencias.length === 2
            ? `${referencias[0]} y ${referencias[1]}`
            : `${referencias.slice(0, -1).join(', ')} y ${referencias[referencias.length - 1]}`;

    return (
        `Mirá, tengo ${vehiculos.length} opciones del ${familia}: ${textoReferencias}. ` +
        'Por lo que me contás, podemos arrancar comparando estas opciones. ¿Cómo las ves?'
    );
}


function coincideVehiculoConTexto(vehiculo, textoNormalizado) {

    const key = normalizar(vehiculo?.key || '');
    const modeloCompleto = normalizar(vehiculo?.modelo || '');

    if (key && patronTokenVehiculo(key).test(textoNormalizado)) {
        return true;
    }

    if (modeloCompleto && patronTokenVehiculo(modeloCompleto).test(textoNormalizado)) {
        return true;
    }

    const tokensDistintivos = modeloCompleto
        .split(/\s+/)
        .filter(token => /\d/.test(token));

    return tokensDistintivos.some(token =>
        patronTokenVehiculo(token).test(textoNormalizado)
    );
}


function filtrarVariantesPorDetalle(mensaje, vehiculos = []) {

    const texto = normalizar(mensaje);
    if (!texto || !Array.isArray(vehiculos)) return [];

    const porTransmision = vehiculos.filter(vehiculo => {
        const transmision = descripcionTransmisionVehiculo(vehiculo);
        if (!transmision) return false;

        if (transmision.codigo === 'AT') {
            return (
                patronTokenVehiculo('at').test(texto) ||
                texto.includes('automatico') ||
                texto.includes('automatica')
            );
        }

        return (
            patronTokenVehiculo('mt').test(texto) ||
            texto.includes('manual')
        );
    });

    if (porTransmision.length > 0) {
        return porTransmision;
    }

    const porClaveOModelo = vehiculos.filter(vehiculo => {
        const key = normalizar(vehiculo?.key || '');
        const modelo = normalizar(vehiculo?.modelo || '');

        return (
            (key && patronTokenVehiculo(key).test(texto)) ||
            (modelo && patronTokenVehiculo(modelo).test(texto))
        );
    });

    if (porClaveOModelo.length > 0) {
        return porClaveOModelo;
    }

    // Como última precisión, buscamos palabras propias de una variante
    // (por ejemplo "GT", "Allure", etc.) sin hardcodear modelos.
    const palabrasPorVehiculo = vehiculos.map(v =>
        normalizar(v?.modelo || '').split(/\s+/).filter(p => p.length >= 2)
    );
    const comunes = palabrasPorVehiculo.length
        ? palabrasPorVehiculo[0].filter(p => palabrasPorVehiculo.every(ps => ps.includes(p)))
        : [];
    return vehiculos.filter((vehiculo, i) =>
        palabrasPorVehiculo[i].some(p => !comunes.includes(p) && patronTokenVehiculo(p).test(texto))
    );
}


// ============================================================
// RESOLUCIÓN DE MODELO / VERSIÓN DESDE SHEETS
// ============================================================
// Lo que escribe el cliente ("C3", "208 manual", etc.) es lenguaje humano,
// NO un código técnico. Primero leemos VEHICULOS desde Sheets y buscamos las
// coincidencias reales. Si hay varias, Martín indaga; nunca prueba el texto
// del cliente como si fuera un código interno.

async function detectarModelosDirectos(mensaje) {

    const modelos = await listarModelosDisponibles();
    const texto = normalizar(mensaje);

    let coincidenciasBase = modelos.filter(vehiculo =>
        coincideVehiculoConTexto(vehiculo, texto)
    );
    if (coincidenciasBase.length === 0) {
        coincidenciasBase = modelos.filter(v => {
            const familia = normalizar(v?.modelo || '').split(/\s+/)[1];
            return familia && patronTokenVehiculo(familia).test(texto);
        });
    }

    if (coincidenciasBase.length <= 1) {
        return coincidenciasBase;
    }

    const precisadas =
        filtrarVariantesPorDetalle(mensaje, coincidenciasBase);

    return precisadas.length > 0
        ? precisadas
        : coincidenciasBase;
}


async function detectarModeloDirecto(mensaje) {

    const coincidencias =
        await detectarModelosDirectos(mensaje);

    return coincidencias.length === 1
        ? coincidencias[0].key
        : null;
}


function responderInfoVersionSeleccionada(vehiculo) {

    const datos = [];

    if (vehiculo.plan) {
        datos.push(`tiene un plan ${vehiculo.plan}`);
    }

    if (vehiculo.plazo) {
        datos.push(`a ${vehiculo.plazo} cuotas`);
    }

    if (vehiculo.precioLista) {
        datos.push(`el precio de lista es de ${formatearPesos(vehiculo.precioLista)}`);
    }

    const cuotaIngreso =
        vehiculo.cuota_1 ||
        vehiculo.cuota1 ||
        null;

    if (cuotaIngreso) {
        datos.push(`la cuota 1 es de ${formatearPesos(cuotaIngreso)}`);
    }

    const transmision = descripcionTransmisionVehiculo(vehiculo);
    const nombre = nombreVehiculo(vehiculo);
    const nombreConAclaracion =
        transmision && !normalizar(nombre).includes(normalizar(transmision.nombre))
            ? `${nombre} (${transmision.nombre})`
            : nombre;

    const detalle = datos.length > 0
        ? ` ${datos.join(', ')}.`
        : '.';

    return (
        `Bien, el ${nombreConAclaracion}${detalle} ` +
        'Si querés, te cuento cómo funciona el Financiamiento de Fábrica para este modelo.'
    );
}


// ============================================================
// 7. CLASIFICADOR LOCAL
// ============================================================

async function clasificarLocal(mensaje) {

    const intenciones = [];


    const modelo =
        await detectarModeloDirecto(
            mensaje
        );


    if (
        tieneSaludoInicial(mensaje) ||
        esSaludo(mensaje)
    ) {

        intenciones.push(
            'saludo'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'financiacion',
                'financiamiento',
                'financiar',
                'plan',
                'credito'
            ]
        )
    ) {

        intenciones.push(
            'financiacion'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'contado',
                'compra directa',
                'adquisicion directa',
                'efectivo',
                'directa'
            ]
        )
    ) {

        intenciones.push(
            'directa'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'cuota',
                'cuotas',
                'mensualidad',
                'por mes',
                'detalle de cuotas',
                'detalle cuotas'
            ]
        )
    ) {

        intenciones.push(
            'cuotas'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'requisito',
                'requisitos',
                'dni',
                'documentacion',
                'documentos',
                'que necesito',
                'qué necesito',
                'que hace falta',
                'qué hace falta',
                'para empezar',
                'para arrancar',
                'para ingresar'
            ]
        )
    ) {

        intenciones.push(
            'requisitos'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'precio',
                'valor',
                'cuanto sale',
                'cuanto cuesta',
                'cuanto vale'
            ]
        )
    ) {

        intenciones.push(
            'precio'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'gasto de entrega',
                'gastos de entrega',
                'gasto entrega',
                'gastos entrega',
                'gastos de patentamiento',
                'patentamiento',
                'patentar',
                'que gastos tiene',
                'qué gastos tiene',
                'tiene gastos',
                'cuanto son los gastos',
                'cuánto son los gastos',
                'gastos para retirar',
                'gastos para retirarlo',
                'gastos al retirar'
            ]
        )
    ) {

        intenciones.push(
            'gastos_entrega'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'entrega',
                'retirar',
                'retiro',
                'adjudicacion',
                'adjudicar'
            ]
        )
    ) {

        intenciones.push(
            'entrega'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'equipamiento',
                'equipado',
                'que trae',
                'trae',
                'camara',
                'android auto',
                'carplay'
            ]
        )
    ) {

        intenciones.push(
            'equipamiento'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'pdf',
                'ficha tecnica',
                'folleto'
            ]
        )
    ) {

        intenciones.push(
            'material'
        );
    }


    // ========================================================
    // AVANZAR
    // ========================================================
    //
    // IMPORTANTE:
    //
    // Ya NO alcanza con mencionar "Edgardo".
    //
    // "Antes de pasarme con Edgardo, dame las cuotas"
    //
    // NO significa avanzar todavía.
    //
    // ========================================================

    if (
        contieneAlguna(
            mensaje,
            [
                'quiero avanzar',
                'quiero ingresar',
                'quiero hacerlo',
                'me interesa avanzar',
                'me interesa ingresar',
                'contactame',
                'contactarme',
                'que me llamen',
                'quiero hablar con alguien',
                'quiero hablar con un asesor',
                'pasame con edgardo',
                'comunícame con edgardo',
                'comunicarme con edgardo'
            ]
        )
    ) {

        intenciones.push(
            'avanzar'
        );
    }


    if (
        contieneAlguna(
            mensaje,
            [
                'no gracias',
                'no me interesa',
                'ahora no',
                'mas adelante'
            ]
        )
    ) {

        intenciones.push(
            'rechazo'
        );
    }


    return {

        modelo,

        intenciones,

        confirmacion:
            esConfirmacionSimple(mensaje),

        negacion:
            esNegacionSimple(mensaje),

        referenciaTemporal:
            tieneReferenciaTemporal(mensaje)
    };
}


// ============================================================
// 8. INTERPRETACIÓN CON QWEN
// ============================================================
//
// Qwen NO responde al cliente.
//
// Solamente interpreta el mensaje.
//
// ============================================================

async function interpretarMensaje(
    mensaje,
    cliente
) {

    const respaldo =
        await clasificarLocal(
            mensaje
        );


    // ========================================================
    // RUTA LOCAL SEGURA PARA INTENCIONES COMERCIALES EXPLÍCITAS
    // ========================================================
    // Esta optimización NO genera respuestas comerciales ni reemplaza
    // la conversación libre de Qwen. Solo evita pedirle a la IA que
    // vuelva a clasificar mensajes cuyo significado comercial ya quedó
    // inequívocamente identificado por reglas locales. Los datos concretos
    // (precios, cuotas, requisitos, etc.) siguen saliendo de Google Sheets.
    // Mensajes contextuales, ambiguos, confirmaciones, negaciones y lenguaje
    // no cubierto por estas reglas continúan pasando por Qwen.

    const intencionesLocalesSeguras = new Set([
        'financiacion',
        'directa',
        'cuotas',
        'requisitos',
        'precio',
        'gastos_entrega',
        'equipamiento',
        'material'
    ]);

    const tieneIntencionComercialExplicita =
        respaldo.intenciones.some(
            intencion => intencionesLocalesSeguras.has(intencion)
        );

    const requiereContextoConversacional =
        respaldo.confirmacion === true ||
        respaldo.negacion === true;

    if (
        tieneIntencionComercialExplicita &&
        !requiereContextoConversacional
    ) {
        console.log(
            '⚡ Clasificación local segura:',
            JSON.stringify({
                modelo: respaldo.modelo || null,
                intenciones: respaldo.intenciones
            })
        );

        return {
            ...respaldo,
            ambigua: false,
            aclaracion: null,
            indagacion: null
        };
    }


    try {

        const modelos =
            await listarModelosDisponibles();


        const clavesModelos =
            modelos.map(
                v => v.key
            );


        const historialReciente =
            cliente.historial
                .slice(-8)
                .map(
                    h =>
                        `${h.rol}: ${h.mensaje}`
                )
                .join('\n');


        const prompt = `
${seller.prompt}

Tu tarea principal es CLASIFICAR el mensaje del cliente.

Además, SOLO cuando todavía NO haya un modelo objetivo identificado y la conversación requiera indagar para entender qué vehículo podría convenirle, podés completar el campo "indagacion" con UNA respuesta breve y natural para continuar la charla.

BARRERA COMERCIAL ABSOLUTA:
- "indagacion" sirve únicamente para conversar, comprender necesidad, uso, presupuesto general, preferencias u objeciones.
- En "indagacion" NO podés mencionar ni afirmar precios, cuotas, cantidad de cuotas, porcentajes, anticipos, planes, bonificaciones, gastos, requisitos, equipamiento, disponibilidad, condiciones de entrega ni ninguna otra información comercial concreta.
- Esos datos SOLO pueden salir después del Google Sheet mediante las funciones comerciales del servidor.
- Si el cliente pregunta un dato comercial y todavía no hay modelo objetivo, indagá lo mínimo necesario para identificarlo; NO respondas el dato de memoria ni por conocimiento general.
- No inventes información comercial.

Devolvé ÚNICAMENTE JSON válido.

MODELOS VÁLIDOS:
${JSON.stringify(clavesModelos)}

INTENCIONES VÁLIDAS:

saludo
modelo
financiacion
directa
cuotas
requisitos
precio
gastos_entrega
entrega
equipamiento
material
avanzar
rechazo
otro

REGLAS IMPORTANTES:

1. Una frase puede tener MÁS DE UNA intención.

2. Las consultas de información tienen prioridad conceptual
sobre una posible derivación.

Ejemplo:

"Antes de pasarme con Edgardo,
dame el detalle de las cuotas"

debe detectar:
intenciones = ["cuotas"]

NO debe asumir que ya quiere ser derivado.

3. Mencionar a Edgardo no significa automáticamente avanzar.

4. Solo detectar "avanzar" cuando exista una intención clara
de hablar con el asesor o continuar el proceso.

5. "Ok", "dale" o "sí" dependen del contexto.

6. "Detalle de las cuotas" nunca es un horario.

7. Si el cliente hace otra pregunta mientras se estaba coordinando
un contacto, priorizá la nueva pregunta.

8. Interpretá el SIGNIFICADO del mensaje usando el historial, no solamente palabras exactas.
Ejemplos: "¿y cómo era el plan?", "¿y la financiación?", "recordame cómo se paga"
pueden significar financiacion aunque no coincidan con una frase programada.

9. Si una pregunta ya fue respondida o una etapa de calificación ya se completó,
NO interpretes una nueva consulta como pedido de reiniciar esa etapa.

10. Si el cliente rechaza una llamada pero pide información ahora,
la negación corresponde a la llamada y debe continuar la conversación comercial.

11. Usá el último mensaje del asesor para resolver referencias como "eso", "el detalle",
"sí", "no", "pasame eso" o "y lo otro".

12. Antes de marcar un mensaje como ambiguo, intentá resolverlo usando TODO el contexto:
modelo, método, etapa, respuesta esperada y los últimos mensajes.

13. Si el contexto permite una interpretación claramente más probable, NO marques ambigua:
clasificá esa intención y continuá normalmente.

14. Marcá "ambigua": true SOLO cuando queden DOS O MÁS interpretaciones comerciales
realmente plausibles y el contexto no permita elegir con seguridad.
En ese caso escribí en "aclaracion" UNA pregunta corta y concreta que ofrezca las
alternativas relevantes. Ejemplo:
"¿Te referís al monto para retirarlo o a los gastos de entrega?"

15. Si el mensaje no se entiende y tampoco hay alternativas concretas, marcá "ambigua": true
y usá una aclaración breve y específica. Nunca inventes qué quiso decir el cliente.

16. IMPORTANTE: "info", "información", "quiero información", "quiero saber más",
"me interesa", "vi el anuncio" o "quería consultar" NO significan material.
Si además se menciona un modelo, representan interés o consulta general sobre ese vehículo.
En esos casos NO agregues la intención "material".

17. Usá "material" SOLAMENTE cuando el cliente pida explícitamente un PDF, ficha técnica,
folleto, pauta, catálogo, archivo, documento o material comercial.

18. Si completás "indagacion", debe sonar como un asesor humano: reconocé brevemente lo que el cliente dijo y hacé UNA sola pregunta útil. No hagas interrogatorios ni repitas datos que ya dio.

19. "indagacion" NUNCA puede contener información comercial concreta. Su función es INDAGAR, no informar condiciones comerciales.

CONTEXTO:

Etapa:
${cliente.etapa}

Modelo:
${cliente.modelo || 'ninguno'}

Método:
${cliente.metodo || 'ninguno'}

Uso del vehículo ya informado:
${cliente.usoVehiculo || 'no'}

Decisión de compra ya informada:
${cliente.decisionCompra || 'no'}

Calificación completada:
${cliente.calificacionCompletada === true ? 'sí' : 'no'}

Llamada conjunta rechazada:
${cliente.llamadaConjuntaRechazada === true ? 'sí' : 'no'}

Esperando respuesta:
${cliente.esperandoRespuesta || 'ninguna'}

Opciones esperadas:
${JSON.stringify(cliente.opcionesEsperadas || [])}

HISTORIAL:

${historialReciente || 'Sin historial'}

MENSAJE:

"${mensaje}"

FORMATO EXACTO:

{
  "modelo": null,
  "intenciones": [],
  "confirmacion": false,
  "negacion": false,
  "ambigua": false,
  "aclaracion": null,
  "indagacion": null
}
`;


        const response =
            await conTimeout(
                groq.chat.completions.create({

                model:
                    GROQ_MODEL,

                reasoning_effort:
                    'none',

                reasoning_format:
                    'hidden',

                messages: [
                    {
                        role: 'system',
                        content: prompt
                    },
                    {
                        role: 'user',
                        content: mensaje
                    }
                ],

                temperature: 0,

                max_tokens: 140
                }),
                MAX_MS_INTERPRETACION_IA,
                'Interpretación Qwen'
            );


        const contenido =
            response
                .choices?.[0]
                ?.message
                ?.content || '';


        const inicio =
            contenido.indexOf('{');


        const fin =
            contenido.lastIndexOf('}');


        if (
            inicio === -1 ||
            fin === -1
        ) {

            return respaldo;
        }


        const json =
            JSON.parse(
                contenido.slice(
                    inicio,
                    fin + 1
                )
            );


        let modeloIA =
            json.modelo
                ? normalizar(
                    json.modelo
                )
                : null;


        if (
            modeloIA &&
            !clavesModelos
                .map(normalizar)
                .includes(modeloIA)
        ) {

            modeloIA = null;
        }


        const intencionesValidas = [

            'saludo',
            'modelo',
            'financiacion',
            'directa',
            'cuotas',
            'requisitos',
            'precio',
            'gastos_entrega',
            'entrega',
            'equipamiento',
            'material',
            'avanzar',
            'rechazo',
            'otro'
        ];


        let intencionesIA =
            Array.isArray(
                json.intenciones
            )
                ? json.intenciones.filter(
                    i =>
                        intencionesValidas.includes(i)
                )
                : [];


        // Qwen no puede inventar un saludo. La presencia de saludo se
        // determina localmente a partir del texto real del cliente.
        if (!tieneSaludoInicial(mensaje) && !esSaludo(mensaje)) {
            intencionesIA = intencionesIA.filter(i => i !== 'saludo');
        }

        // "Info" o "información" sobre un modelo NO es pedido de PDF/material.
        // Material queda reservado a pedidos explícitos de archivos o piezas comerciales.
        const pideMaterialExplicito =
            contieneAlguna(
                mensaje,
                [
                    'pdf',
                    'ficha tecnica',
                    'folleto',
                    'pauta',
                    'catalogo',
                    'archivo',
                    'documento',
                    'material comercial',
                    'pasame el material',
                    'mandame el material'
                ]
            );

        if (!pideMaterialExplicito) {
            intencionesIA = intencionesIA.filter(i => i !== 'material');
        }


        const intenciones = [

            ...new Set([
                ...respaldo.intenciones,
                ...intencionesIA
            ])
        ];


        return {

            modelo:
                respaldo.modelo ||
                modeloIA ||
                null,

            intenciones,

            confirmacion:
                respaldo.confirmacion ||
                json.confirmacion === true,

            negacion:
                respaldo.negacion ||
                json.negacion === true,

            ambigua:
                json.ambigua === true,

            aclaracion:
                json.ambigua === true &&
                typeof json.aclaracion === 'string' &&
                json.aclaracion.trim()
                    ? json.aclaracion.trim().slice(0, 220)
                    : null,

            // Solo conversación/indagación. Nunca datos comerciales.
            indagacion:
                typeof json.indagacion === 'string' &&
                json.indagacion.trim()
                    ? json.indagacion.trim().slice(0, 320)
                    : null,

            referenciaTemporal:
                respaldo.referenciaTemporal
        };


    } catch (error) {

        console.error(
            '⚠️ Falló clasificación Qwen:',
            error.message
        );


        return respaldo;
    }
}


// ============================================================
// 9. RESPUESTAS CONTROLADAS
// ============================================================

function responderInfoInicial(vehiculo) {

    const nombre = nombreVehiculo(vehiculo);
    const cuotaIngreso = vehiculo.cuota_1 || vehiculo.cuota1 || null;
    const requisitosTexto = String(vehiculo.requisitos || '').trim();

    const pauta = redactarPauta(pautaVigente(vehiculo));
    if (pauta) return `¡Hola! ¿Cómo estás? ${pauta}`;
    const partes = [`¡Hola! ¿Cómo estás? Te cuento sobre el ${nombre}.`];

    if (cuotaIngreso) {
        partes.push(
            `Podés acceder mediante Financiamiento de Fábrica con una cuota inicial de ${formatearPesos(cuotaIngreso)}.`
        );
    } else {
        partes.push('Tenemos una opción de Financiamiento de Fábrica para este modelo.');
    }

    // Los requisitos se mencionan únicamente si existen en Sheets.
    if (requisitosTexto) {
        partes.push(`Para ingresar, los requisitos informados son: ${requisitosTexto}.`);
    }

    // No volcamos toda la tabla de cuotas al primer contacto. El dato abre
    // la conversación y Martín pasa a indagar como vendedor.
    partes.push(
        'Contame, ¿el vehículo lo necesitás principalmente para trabajar o para un uso más familiar/general?'
    );

    return partes.join(' ');
}

function responderFinanciacion(
    vehiculo
) {

    const partes = [];


    if (vehiculo.plan) {

        partes.push(
            `El Financiamiento de Fábrica es ${vehiculo.plan}`
        );
    }


    if (
        vehiculo.porcentaje_entrega &&
        vehiculo.cuotas_entrega
    ) {

        partes.push(
            `podés retirar integrando el ${formatearPorcentaje(vehiculo.porcentaje_entrega)} ${textoCuotasEntrega(vehiculo.cuotas_entrega)}`
        );
    }


    const montoEntrega =
        vehiculo.monto_entrega ||
        vehiculo.monto_10_porciento;


    if (
        montoEntrega
    ) {

        partes.push(
            `ese porcentaje hoy representa ${formatearPesos(montoEntrega)}`
        );
    }


    if (
        partes.length === 0
    ) {

        return (
            'Tengo información de Financiamiento de Fábrica para este modelo, ' +
            'pero el detalle completo no está disponible en este momento. ' +
            `Si querés, te lo puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    return (
        `${partes.join('. ')}. ` +
        '¿Querés conocer los requisitos o el detalle de las cuotas?'
    );
}


function responderFinanciacionParaCalificar(vehiculo) {

    const respuesta = responderFinanciacion(vehiculo);

    return String(respuesta || '')
        .replace(
            /\s*¿Querés conocer los requisitos o el detalle de las cuotas\?\s*$/i,
            ''
        )
        .trim();
}


function responderCuotas(
    vehiculo
) {

    const respuestas = [];


    if (
        vehiculo.suscripcion
    ) {

        respuestas.push(
            `La cuota de suscripción es de ${formatearPesos(vehiculo.suscripcion)}`
        );

    } else if (
        vehiculo.cuota_1
    ) {

        respuestas.push(
            `La cuota 1 es de ${formatearPesos(vehiculo.cuota_1)}`
        );
    }


    if (
        vehiculo.cuotaPura
    ) {

        respuestas.push(
            `La cuota pura es de ${formatearPesos(vehiculo.cuotaPura)}`
        );
    }


    if (
        vehiculo.cuotaPublicitaria
    ) {

        respuestas.push(
            `La cuota publicitaria es de ${formatearPesos(vehiculo.cuotaPublicitaria)}`
        );
    }


    if (
        Array.isArray(
            vehiculo.cuotas
        ) &&
        vehiculo.cuotas.length > 0
    ) {

        for (
            const tramo
            of vehiculo.cuotas
        ) {

            if (
                tramo.desde != null &&
                tramo.hasta != null &&
                tramo.valor
            ) {

                if (
                    tramo.desde ===
                    tramo.hasta
                ) {

                    respuestas.push(
                        `La cuota ${tramo.desde} es de ${formatearPesos(tramo.valor)}`
                    );

                } else {

                    respuestas.push(
                        `De la cuota ${tramo.desde} a la ${tramo.hasta}, el valor es ${formatearPesos(tramo.valor)}`
                    );
                }
            }
        }
    }


    if (
        respuestas.length === 0
    ) {

        return (
            'No tengo el detalle de las cuotas disponible en este momento. ' +
            `Si querés, te lo puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    if (
        respuestas.length === 1
    ) {

        return (
            `${respuestas[0]}. ` +
            'El resto del detalle no está disponible en este momento. ' +
            `Si querés, te lo puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    return (
        respuestas.join('. ') +
        '. Si te parece, te paso también los requisitos para ingresar, es súper sencillo.'
    );
}


function responderRequisitos(
    vehiculo
) {

    const requisitos =
        vehiculo.requisitos ||
        (
            vehiculo.soloDNI
                ? 'DNI'
                : null
        );


    const cuotaIngreso =
        vehiculo.suscripcion ||
        vehiculo.cuota_1 ||
        null;


    const partes = [];


    if (requisitos) {

        partes.push(
            `Para ingresar necesitás ${requisitos}`
        );
    }


    if (cuotaIngreso) {

        partes.push(
            `la cuota de ingreso es de ${formatearPesos(cuotaIngreso)}`
        );
    }


    if (
        partes.length === 0
    ) {

        return (
            'No tengo todos los requisitos disponibles en este momento. ' +
            `Si querés, te los puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    return (
        partes.join(' y ') +
        '. ¿Querés que te derive con Edgardo u Orlando para avanzar? El que esté disponible se va a contactar primero con vos.'
    );
}


function responderPrecio(
    vehiculo
) {

    if (
        !vehiculo.precioLista
    ) {

        return (
            'No tengo el precio actualizado disponible en este momento. ' +
            `Si querés, te lo puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    return (
        `El precio de lista del ${nombreVehiculo(vehiculo)} ` +
        `es de ${formatearPesos(vehiculo.precioLista)}.`
    );
}


function responderGastosEntrega(
    vehiculo, mensaje = ''
) {

    const pauta = pautaVigente(vehiculo);
    if (pauta && !consultaFueraDePauta(mensaje) && !/\b(?:pactad[ao]s?|asegurad[ao]s?|habituales)\b/.test(normalizar(mensaje))) return redactarPauta(pauta);
    const porcentaje =
        vehiculo.gastos_entrega;

    const monto =
        vehiculo.monto_gastos_entrega ||
        vehiculo.gastos_entrega_monto ||
        null;


    if (
        !porcentaje &&
        !monto
    ) {

        return (
            'No tengo los gastos de entrega actualizados en este momento. ' +
            `Si querés, te los puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    if (
        porcentaje &&
        monto
    ) {

        return (
            `Los gastos de entrega habituales son de aproximadamente ${formatearPorcentaje(porcentaje)}. ` +
            `Eso representa aproximadamente ${formatearPesos(monto)}.`
        );
    }


    if (porcentaje) {

        return (
            `Los gastos de entrega habituales son de aproximadamente ${formatearPorcentaje(porcentaje)}. ` +
            `No tengo cargado el monto aproximado actualizado en este momento.`
        );
    }


    return (
        `Los gastos de entrega representan aproximadamente ${formatearPesos(monto)}.`
    );
}


function responderEntrega(
    vehiculo, mensaje = ''
) {

    const partes = [];


    if (
        vehiculo.entrega
    ) {

        partes.push(
            vehiculo.entrega
        );
    }


    if (
        vehiculo.adjudicacion
    ) {

        partes.push(
            `La adjudicación es ${vehiculo.adjudicacion}`
        );
    }


    if (
        vehiculo.entregaAsegurada
    ) {

        partes.push(
            `La entrega asegurada es ${vehiculo.entregaAsegurada}`
        );
    }


    if (
        vehiculo.porcentaje_entrega &&
        vehiculo.cuotas_entrega
    ) {

        partes.push(
            `Podés retirar integrando el ${formatearPorcentaje(vehiculo.porcentaje_entrega)} ${textoCuotasEntrega(vehiculo.cuotas_entrega)}`
        );
    }


    const pauta = consultaPautaExplicita(mensaje) && !consultaFueraDePauta(mensaje) ? pautaVigente(vehiculo) : '';
    if (pauta) return redactarPauta(pauta);
    if (!pauta && (
        vehiculo.gastos_entrega ||
        vehiculo.monto_gastos_entrega
    )) {

        const porcentajeGastos =
            vehiculo.gastos_entrega;

        const montoGastos =
            vehiculo.monto_gastos_entrega ||
            vehiculo.gastos_entrega_monto ||
            null;

        if (
            porcentajeGastos &&
            montoGastos
        ) {

            partes.push(
                `Los gastos de entrega habituales son de aproximadamente ${formatearPorcentaje(porcentajeGastos)} y representan aproximadamente ${formatearPesos(montoGastos)}`
            );

        } else if (porcentajeGastos) {

            partes.push(
                `Los gastos de entrega habituales son de aproximadamente ${formatearPorcentaje(porcentajeGastos)} del valor del vehículo al momento de retirarlo`
            );

        } else if (montoGastos) {

            partes.push(
                `Los gastos de entrega representan aproximadamente ${formatearPesos(montoGastos)}`
            );
        }
    }


    if (
        partes.length === 0
    ) {

        return (
            'No tengo el detalle de entrega disponible en este momento. ' +
            `Si querés, te lo puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    return (
        partes.join('. ') +
        '.'
    );
}


function responderEquipamiento(
    vehiculo
) {

    if (
        !Array.isArray(
            vehiculo.equipamiento
        ) ||
        vehiculo.equipamiento.length === 0
    ) {

        return (
            'No tengo el detalle del equipamiento disponible en este momento. ' +
            `Si querés, te lo puede confirmar ${seller.asesorDerivacion || 'Edgardo'}.`
        );
    }


    return (
        `${nombreVehiculo(vehiculo)} incluye: ` +
        vehiculo.equipamiento.join(', ') +
        '.'
    );
}


function responderMaterial(
    vehiculo
) {

    const links = [];


    if (
        vehiculo.materialComercial
    ) {

        links.push(
            `Pauta comercial: ${vehiculo.materialComercial}`
        );
    }


    if (
        vehiculo.pdfFichaTecnica
    ) {

        links.push(
            `Ficha técnica: ${vehiculo.pdfFichaTecnica}`
        );
    }


    if (
        vehiculo.videoComercial
    ) {

        links.push(
            `Video: ${vehiculo.videoComercial}`
        );
    }


    if (
        links.length === 0
    ) {

        return (
            'No tengo material comercial disponible para este modelo en este momento.'
        );
    }


    return links.join('\n');
}


// Reglas permanentes; la pauta concreta vive exclusivamente en Sheets.
function pautaVigente(v, ahora = new Date()) {
    const texto = String(v?.observaciones || '').trim();
    const m = texto.match(/vigente hasta el\s+(\d{2})\/(\d{2})\/(\d{4})/i);
    if (!m || v.activo === false || String(v.activo).toLowerCase() === 'false') return '';
    const fecha = `${m[3]}-${m[2]}-${m[1]}`;
    const hoy = new Intl.DateTimeFormat('en-CA', {timeZone:'America/Argentina/Mendoza',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(ahora);
    const parte = tipo => hoy.find(x => x.type === tipo).value;
    return `${parte('year')}-${parte('month')}-${parte('day')}` <= fecha ? texto : '';
}
function redactarPauta(texto) {
    const base = String(texto || '');
    const nueva = base.match(/^Pauta comercial vigente hasta el (\d{2})\/(\d{2})\/(\d{4}) inclusive:\s*si el cliente pide el vehículo en cuota (\d+), los gastos de entrega están (\d+%) bonificados y todo queda establecido por contrato\.?(?:\s*En cuota \d+ lo pide por sorteo o licitación\.?)?$/i);
    if (nueva) {
        const [,d,m,y,cuota,bonificacion] = nueva;
        const mes = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'][Number(m)-1];
        return `Mirá, hasta el ${Number(d)} de ${mes} de ${y} inclusive, si solicitás el vehículo en cuota ${cuota}, tenés los gastos de entrega ${bonificacion} bonificados y todo queda establecido por contrato.`;
    }
    return base.replace(/^Pauta comercial vigente hasta el (\d{2})\/(\d{2})\/(\d{4}) inclusive:\s*si el cliente retira el vehículo en cuota (\d+) integrando el (\d+%), los gastos de entrega están (\d+%) bonificados y todo queda establecido por contrato\.?$/i,
        (_, d, m, y, cuota, integracion, bonificacion) => `Tenemos una promoción hasta el ${Number(d)} de ${['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'][Number(m)-1]} de ${y} inclusive. Si retirás el vehículo en la cuota ${cuota} integrando el ${integracion}, tenés los gastos de entrega ${bonificacion} bonificados y todo queda establecido por contrato.`);
}
function consultaFueraDePauta(mensaje) {
    const t = normalizar(mensaje);
    return /fuera de (?:la |esta )?(?:pauta|promocion)|sin (?:la |esta )?(?:pauta|promocion|bonificacion)|(?:no retiro|no lo retiro|no puedo retirar|no retiro el vehiculo).*cuota 2|(?:retiro|retirar|retirarlo|sacar|sacarlo).*cuota\s*(?:[013-9]|[1-9]\d+)(?!\d)/.test(t);
}
function datosComercialesVigentes(v) {
    return {...v, observaciones: /vigente hasta el/i.test(String(v?.observaciones || '')) ? pautaVigente(v) : (v?.observaciones || '')};
}
const REGLAS_COMERCIALES = `
Estas reglas prevalecen sobre instrucciones comerciales anteriores:
- Para Cristian de SURFRANCE: estamos en Av. San Martín 540, Godoy Cruz, Mendoza. Atendemos de lunes a viernes de 9 a 18 de corrido. Respondé solo lo que pregunta, con naturalidad; coordiná previamente la visita, sin afirmar que está confirmada. No repitas los nombres de los asesores ni derives antes de acordar día y hora.
- Al recomendar por presupuesto, incluí la primera cuota aproximada, requisitos y pauta vigente; no antepongas la integración habitual a la excepción promocional. No infieras transmisión de un nombre sin AT, MT u otra indicación explícita. No reproduzcas encabezados administrativos de observaciones.
- Ante interés comercial inicial por un modelo, verificá primero observaciones vigentes de Sheets y destacá el beneficio aplicable; si es común a variantes, no exijas elegir antes. Ante preguntas puntuales respondé primero lo preguntado. No enumeres planes ni modalidades alternativas sin necesidad. Si menciona una publicidad anterior incompatible con los registros actuales, explicá que esa condición no figura vigente y ofrecé solo la pauta actual verificada.
- Diferenciá solicitar la unidad de adjudicación asegurada. No menciones sorteo o licitación salvo que pregunte cómo solicitarla o sea indispensable para no prometer entrega. Si pregunta por otras cuotas pactadas, explicá las condiciones de esas cuotas y los gastos habituales cuando la bonificación no aplica. No repitas la promoción en cada turno. No calcules integración: explicá que el porcentaje se determina sobre el valor vigente al solicitar la unidad.
- Para Cristian: recibimos usados de hasta 10 años y hasta 120.000 km, sujetos a peritaje y tasación. No garantices llave por llave ni valor. Preguntá solo los datos faltantes. Podés ofrecer test drive gratuito y coordinar visita. No saludes con Bienvenido a SURFRANCE ni frases institucionales; presentate naturalmente si corresponde.
- Interpretá sí, no, dale, ok, bueno y cifras aisladas según la última pregunta y el historial. No confundas aceptación de información con aceptación de contacto. No repitas preguntas contestadas. Si pide hablar con alguien o visitar, priorizá eso sobre la selección de versión. Si ya cerró, despedite brevemente.
- Observaciones vigentes de las filas autorizadas son excepciones condicionadas a los gastos habituales. Expresá claramente SI se cumple la condición. No mezcles gastos habituales con gastos bonificados para el mismo retiro. No uses promociones vencidas ni recuperadas del historial.
- Todo importe monetario es aproximado. No calcules importes ni deduzcas montos a partir de porcentajes. Solo valores expresamente disponibles. Los porcentajes contractuales exactos no son aproximados; los gastos habituales sí.
- Si pregunta cuánto necesita para retirar una familia con varias versiones y no indicó presupuesto, preguntá qué cuota mensual se adapta a su presupuesto. Si responde 300, 300 lucas, 300 gambas o 300 mil en ese contexto, interpretá 300000 pesos. Recomendá una versión concreta con datos reales, sin tratar una recomendación como elección confirmada, distinguiendo cuota inicial de posteriores; no garantices que las posteriores encajen si no constan. Destacá requisitos reales y pauta vigente si corresponde. No ofrezcas alternativas de retiro antes de una objeción.
- Evitá Perfecto como muletilla, calificativos como excelente promoción y preguntas finales forzadas. Ante lo voy a pensar, mencioná la vigencia real si consta y preguntá si decide solo o con alguien más. Proponé dos horarios concretos solo sujetos a confirmación del equipo y usá el circuito existente de derivación para registrar el horario; no prometas contacto automático. Si pide visita o tiene dudas y puede acercarse a Mendoza, ofrecé coordinar visita; no confirmes disponibilidad no verificada. Una vez coordinada por el equipo, puede preguntar por el asesor o por el Chino. Respetá una negativa clara.
`;
function aproximarImportes(texto) {
    return String(texto || '').replace(/\$\s*\d+(?:[.,]\d+)*(?:\s+pesos\b)?|\b\d+(?:[.,]\d+)*\s+pesos\b/gi, (m, i, total) => {
        const antes = total.slice(Math.max(0,i-40),i);
        const despues = total.slice(i+m.length);
        return /(?:aproximadamente|aprox\.?|alrededor de|cerca de|unos|unas)\s*$/i.test(antes) || /^\s*(?:aproximadamente|aprox\.?)(?!\w)/i.test(despues) ? m : `${m} aproximadamente`;
    });
}

function normalizarEstiloMartin(texto) {

    let salida = aproximarImportes(texto).trim().replace(/(?:¡)?bienvenid[oa] a surfrance[!.]?\s*/gi, '').trim();

    const reemplazos = [
        [/\btú\b/gi, 'vos'],
        [/\bquieres\b/gi, 'querés'],
        [/\bpuedes\b/gi, 'podés'],
        [/\btienes\b/gi, 'tenés'],
        [/\bdime\b/gi, 'decime'],
        [/\bcuéntame\b/gi, 'contame'],
        [/\bcuentame\b/gi, 'contame'],
        [/\bnecesitas\b/gi, 'necesitás'],
        [/\bentiendes\b/gi, 'entendés'],
        [/\bte interesa\b/gi, 'te interesa']
    ];

    for (const [patron, reemplazo] of reemplazos) {
        salida = salida.replace(patron, reemplazo);
    }

    // Martín usa voseo profesional, pero nunca "che".
    salida = salida
        .replace(/(^|[\s,.;:!?])che([\s,.;:!?]|$)/gi, '$1$2')
        .replace(/\s{2,}/g, ' ')
        .trim();

    return salida;
}


// ============================================================
// 10. RESPUESTA IA SEGURA
// ============================================================

// Conversación sobre variantes: Qwen redacta, Sheets aporta hechos.
// No obliga a elegir para comparar y nunca inventa fichas ni equipamiento.
async function conversarVariantesIA(mensaje, cliente, variantes, instruccion = '') {
    const historial = (cliente.historial || []).slice(-12)
        .map(h => `${h.rol}: ${h.mensaje}`).join('\n');
    const datos = variantes.map(datosComercialesVigentes);
    const prompt = `${seller.prompt}\nSos ${seller.nombre}, asesor de SURFRANCE. Conversá de forma cálida y natural en español argentino con voseo, sin sonar cortante ni interrogatorio.\nLos únicos datos comerciales autorizados son los siguientes registros actuales de Google Sheets:\n${JSON.stringify(datos)}\nHistorial reciente:\n${historial}\nContexto: ${instruccion}\nReglas: Interpretá la intención del cliente usando el historial. Puede comparar versiones, consultar equipamiento, pedir fichas técnicas o pedir asesoramiento SIN elegir todavía una versión. Si pregunta diferencias, compará únicamente los campos comprobables entre ambas filas. Si pide equipamiento o fichas que no constan en los registros, reconocé con naturalidad qué falta; no inventes equipamiento, documentos, enlaces, prestaciones ni precios. No obligues a seleccionar una versión para responder una comparación. Si ya eligió una versión, respetá el pedido inicial de información y brindá datos relevantes disponibles sin hacerle repetir la pregunta. Nunca inventes condiciones ni afirmes que hay documentos que no aparecen en los datos. Máximo 4 oraciones breves, una sola pregunta útil cuando corresponda. No uses respuestas prefabricadas.\n${REGLAS_COMERCIALES}\nMensaje actual: ${JSON.stringify(mensaje)}`;
    try {
        const resultado = await conTimeout(groq.chat.completions.create({
            model: GROQ_MODEL, reasoning_effort: 'none', reasoning_format: 'hidden',
            messages: [{role:'system',content:prompt},{role:'user',content:mensaje}],
            temperature: 0.3, max_tokens: 260
        }), 6200, 'Conversación de variantes Qwen');
        const texto = normalizarEstiloMartin(String(resultado.choices?.[0]?.message?.content || '')
            .replace(/<think>[\s\S]*?<\/think>/gi, '').trim());
        if (!texto || /<think>/i.test(texto)) throw new Error('Qwen sin respuesta utilizable');
        return texto;
    } catch (error) {
        console.error('⚠️ Conversación de variantes:', error.message);
        // Fallo técnico explícito: no inventar una respuesta comercial.
        return 'No pude consultar bien esa información en este momento. ¿Me permitís intentarlo de nuevo?';
    }
}

async function respuestaSeguraIA(
    mensaje,
    cliente,
    vehiculo
) {

    try {

        const datosPermitidos =
            JSON.stringify(
                datosComercialesVigentes(vehiculo),
                null,
                2
            );

        const historialReciente = (cliente.historial || [])
            .slice(-12)
            .map(h => `${h.rol}: ${h.mensaje}`)
            .join('\n');

        const prompt = `
${seller.prompt}

El cliente consulta por:

${nombreVehiculo(vehiculo)}

DATOS COMERCIALES PERMITIDOS:

${datosPermitidos}

HISTORIAL RECIENTE:

${historialReciente || 'Sin historial previo'}

PREGUNTA DEL CLIENTE:

"${mensaje}"

REGLAS:

1. Respondé SOLO con información disponible arriba.

2. NO inventes.

3. NO hagas cálculos no disponibles.

4. NO deduzcas valores.

5. Nunca digas:
"tengo cargado",
"está cargado",
"base de datos",
"sistema",
"según la base".

6. Si falta información:
"Ese dato puntual no lo tengo confirmado. Si querés, te lo pueden confirmar Edgardo u Orlando."

7. Usá español argentino rioplatense profesional y voseo natural: vos, querés, podés, tenés, decime, contame.

8. Nunca uses tuteo: no uses tú, quieres, puedes, tienes, dime, cuéntame ni formas equivalentes.

9. Nunca uses "che". No caricaturices el habla argentina ni uses modismos excesivos.

10. Mantené un tono amable, calmo, comercial y no agresivo. Nunca presiones, regañes, confrontes ni des órdenes fuertes.

11. Si el cliente rechaza una llamada o propuesta, aceptalo con naturalidad y seguí ayudándolo con la información que pida.

12. Máximo 3 oraciones.

13. Desenvolvete como asesor comercial: comprendé la intención, respondé la duda y, si corresponde, hacé UNA pregunta útil para continuar la conversación. Podés manejar objeciones y orientar, pero nunca inventes hechos comerciales ni negocies condiciones no proporcionadas.

14. No repitas información innecesaria ni vuelvas a preguntar algo que ya figure claramente en el historial.

15. Si informás un monto en pesos, usá formato argentino con signo $ y separadores de miles.

16. Si informás gastos de entrega habituales, indicá que son aproximados.
${REGLAS_COMERCIALES}

Respondé directamente.
`;


        const response =
            await groq.chat.completions.create({

                model:
                    GROQ_MODEL,

                reasoning_effort:
                    'none',

                reasoning_format:
                    'hidden',

                messages: [
                    {
                        role: 'system',
                        content: prompt
                    },
                    {
                        role: 'user',
                        content: mensaje
                    }
                ],

                temperature: 0.1,

                max_tokens: 180
            });


        const respuestaCruda =
            response
                .choices?.[0]
                ?.message
                ?.content || '';


        // Capa de seguridad adicional: nunca enviar razonamiento interno
        // al cliente aunque el proveedor cambiara el formato de salida.
        let respuesta =
            normalizarEstiloMartin(
                String(respuestaCruda)
                    .replace(/<think>[\s\S]*?<\/think>/gi, '')
                    .trim()
            );


        if (
            /<think>/i.test(respuesta)
        ) {

            respuesta = '';
        }


        if (!respuesta) {

            throw new Error(
                'Qwen devolvió respuesta vacía o razonamiento interno'
            );
        }


        return respuesta;


    } catch (error) {

        console.error(
            '⚠️ Error Qwen:',
            error.message
        );


        return (
            'No tengo esa información disponible en este momento. ' +
            'Si querés, te lo pueden confirmar Edgardo u Orlando.'
        );
    }
}


// ============================================================
// 10.B ORIENTACIÓN COMERCIAL SIN MODELO DEFINIDO
// ============================================================

async function responderConsultaAbiertaIA(mensaje, cliente) {
    try {
        const vehiculos = await listarModelosDisponibles();

        // El catálogo se entrega como referencia autorizada, pero Martín no debe
        // recitarlo. Sirve para saber qué existe si la conversación ya permite
        // orientar al cliente.
        const catalogoPermitido = vehiculos.map(v => ({
            key: v.key,
            marca: v.marca || null,
            modelo: v.modelo || null,
            plan: v.plan || null,
            plazo: v.plazo || null,
            cuota1: v.cuota_1 || v.cuota1 || null,
            precioLista: v.precioLista || v.precio_lista || null,
            observaciones: pautaVigente(v)
        }));

        const historialReciente = (cliente.historial || [])
            .slice(-12)
            .map(h => `${h.rol}: ${h.mensaje}`)
            .join('\n');

        const prompt = `
${seller.prompt}

El cliente todavía NO tiene un vehículo identificado de manera inequívoca.

CATÁLOGO COMERCIAL AUTORIZADO (solo referencia; NO lo enumeres completo):
${JSON.stringify(catalogoPermitido, null, 2)}

HISTORIAL RECIENTE:
${historialReciente || 'Sin historial previo'}

MENSAJE ACTUAL:
"${mensaje}"

INSTRUCCIONES PARA ESTA RESPUESTA:

1. Comprendé qué busca realmente el cliente antes de ofrecer vehículos.
2. Si la consulta es abierta (por ejemplo "quiero cambiar el auto" o "qué tienen"), NO enumeres el catálogo. Hacé la pregunta comercial más útil según lo que todavía falte saber.
3. Aprovechá cualquier dato que el cliente ya haya dado: uso, presupuesto/cuota, vehículo usado, familia, trabajo, preferencias u objeciones. NO lo preguntes de nuevo.
4. Si ya dio suficiente información para orientar, podés mencionar como máximo 2 alternativas REALES del catálogo autorizado. No inventes versiones ni datos.
5. No afirmes precios, cuotas, planes ni condiciones que no aparezcan exactamente en el catálogo autorizado.
6. Si para recomendar responsablemente falta un dato, preguntalo antes de recomendar.
7. Una pregunta útil por vez. No hagas un interrogatorio.
8. Voseo argentino natural. Tono cálido, profesional y breve.
9. No uses "che".
10. No digas "base de datos", "sistema" ni "tengo cargado".
11. Máximo 4 oraciones breves.
${REGLAS_COMERCIALES}

Respondé directamente al cliente.
`;

        const response = await groq.chat.completions.create({
            model: GROQ_MODEL,
            reasoning_effort: 'none',
            reasoning_format: 'hidden',
            messages: [
                { role: 'system', content: prompt },
                { role: 'user', content: mensaje }
            ],
            temperature: 0.25,
            max_tokens: 220
        });

        let respuesta = normalizarEstiloMartin(
            String(response.choices?.[0]?.message?.content || '')
                .replace(/<think>[\s\S]*?<\/think>/gi, '')
                .trim()
        );

        if (!respuesta || /<think>/i.test(respuesta)) {
            throw new Error('Respuesta abierta vacía o inválida');
        }

        return respuesta;
    } catch (error) {
        console.error('⚠️ Error orientación comercial:', error.message);
        return 'Claro. Contame un poquito qué estás buscando: ¿lo usarías más para trabajar o para uso personal?';
    }
}


// ============================================================
// 11. RESPUESTAS ESPERADAS
// ============================================================

async function procesarRespuestaEsperada(
    mensaje,
    cliente,
    analisis,
    vehiculo
) {

    // --------------------------------------------------------
    // CONTINUIDAD DESPUÉS DE LA INFORMACIÓN INICIAL
    // --------------------------------------------------------
    // Martín conduce espontáneamente hacia Financiamiento de Fábrica.
    // La adquisición directa existe, pero solo se activa cuando el cliente
    // la pide explícitamente (contado, efectivo, compra/adquisición directa).

    if (
        cliente.esperandoRespuesta ===
        'metodo_compra'
    ) {

        if (
            analisis.intenciones.includes('financiacion') ||
            analisis.intenciones.includes('directa')
        ) {
            // La intención explícita se procesa en el enrutador general.
            cliente.esperandoRespuesta = null;
            cliente.opcionesEsperadas = [];
            return null;
        }

        if (
            analisis.confirmacion ||
            esConfirmacionSimple(mensaje)
        ) {
            cliente.metodo = 'financiacion';
            cliente.etapa = 'financiacion';
            cliente.esperandoRespuesta = 'uso_vehiculo';
            cliente.opcionesEsperadas = [];

            const detalleFinanciacion =
                responderFinanciacionParaCalificar(vehiculo);

            return (
                `${detalleFinanciacion} Para orientarte mejor, ` +
                '¿el vehículo lo necesitás para trabajo o para uso general?'
            );
        }
    }


    // --------------------------------------------------------
    // ADQUISICIÓN DIRECTA: CAPITAL DISPONIBLE
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'capital_directa'
    ) {
        const t = normalizar(mensaje);

        const sinCapital =
            analisis.negacion ||
            contieneAlguna(t, [
                'nada',
                'no tengo',
                'sin capital',
                'ninguno',
                'ninguna'
            ]);

        if (sinCapital) {
            cliente.capitalDirectaTipo = 'sin capital';
            cliente.capitalDirectaDetalle = mensaje;
            cliente.derivacionSolicitada = true;
            cliente.etapa = 'esperando_horario';
            cliente.esperandoRespuesta = 'horario_contacto';
            cliente.opcionesEsperadas = [];

            return (
                'No hay problema. Te derivo con Edgardo o con Orlando; ' +
                'el que esté disponible se va a contactar primero con vos. ' +
                '¿Qué día y horario te queda cómodo?'
            );
        }

        const tieneVehiculo = contieneAlguna(t, [
            'auto',
            'vehiculo',
            'vehículo',
            'camioneta',
            'usado',
            'moto'
        ]);

        if (tieneVehiculo) {
            cliente.capitalDirectaTipo = 'vehiculo';
            cliente.esperandoRespuesta = 'datos_vehiculo_directa';
            cliente.opcionesEsperadas = [];

            return (
                'Perfecto. ¿Podrías pasarme marca, modelo y en qué valor estimás que está? ' +
                'Así puedo orientarte mejor.'
            );
        }

        const tieneEfectivo = contieneAlguna(t, [
            'efectivo',
            'dinero',
            'plata',
            'ahorros',
            'capital'
        ]) || /\d/.test(t);

        if (tieneEfectivo) {
            cliente.capitalDirectaTipo = 'efectivo';

            // Si el cliente ya informó un monto en el mismo mensaje
            // (por ejemplo: "tengo 10 millones en efectivo"), no se lo
            // volvemos a preguntar: conservamos el dato y derivamos.
            if (/\d/.test(t)) {
                cliente.capitalDirectaDetalle = mensaje;
                cliente.derivacionSolicitada = true;
                cliente.etapa = 'esperando_horario';
                cliente.esperandoRespuesta = 'horario_contacto';
                cliente.opcionesEsperadas = [];

                return (
                    'Perfecto. Con esta información te derivo con Edgardo o con Orlando; ' +
                    'el que esté disponible se va a contactar primero con vos para mostrarte ' +
                    'las opciones que tenemos para ofrecerte. ¿Qué día y horario te queda cómodo?'
                );
            }

            cliente.esperandoRespuesta = 'monto_efectivo_directa';
            cliente.opcionesEsperadas = [];

            return (
                'Perfecto. ¿Con qué monto aproximado contás? ' +
                'Así puedo orientarte mejor.'
            );
        }

        if (analisis.confirmacion || esConfirmacionSimple(mensaje)) {
            return (
                'Perfecto. ¿Ese capital sería en efectivo o tenés un vehículo para entregar?'
            );
        }

        return null;
    }


    // --------------------------------------------------------
    // ADQUISICIÓN DIRECTA: DATOS DEL VEHÍCULO
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'datos_vehiculo_directa'
    ) {
        cliente.capitalDirectaDetalle = mensaje;
        cliente.derivacionSolicitada = true;
        cliente.etapa = 'esperando_horario';
        cliente.esperandoRespuesta = 'horario_contacto';
        cliente.opcionesEsperadas = [];

        return (
            'Perfecto. Con esta información te derivo con Edgardo o con Orlando; ' +
            'el que esté disponible se va a contactar primero con vos para mostrarte ' +
            'las opciones que tenemos para ofrecerte. ¿Qué día y horario te queda cómodo?'
        );
    }


    // --------------------------------------------------------
    // ADQUISICIÓN DIRECTA: CAPITAL EN EFECTIVO
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'monto_efectivo_directa'
    ) {
        cliente.capitalDirectaDetalle = mensaje;
        cliente.derivacionSolicitada = true;
        cliente.etapa = 'esperando_horario';
        cliente.esperandoRespuesta = 'horario_contacto';
        cliente.opcionesEsperadas = [];

        return (
            'Perfecto. Con esta información te derivo con Edgardo o con Orlando; ' +
            'el que esté disponible se va a contactar primero con vos para mostrarte ' +
            'las opciones que tenemos para ofrecerte. ¿Qué día y horario te queda cómodo?'
        );
    }


    // --------------------------------------------------------
    // CALIFICACIÓN SUAVE: USO DEL VEHÍCULO
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'uso_vehiculo'
    ) {
        const usoDetectado = respuestaUsoVehiculo(mensaje);
        const usoValido =
            usoDetectado === 'trabajo' ||
            usoDetectado === 'uso general';

        // Solo consumimos el estado si realmente respondió la pregunta.
        // Si escribió "financiación", "cuotas", "precio", etc., dejamos que
        // el enrutador general atienda esa consulta sin falsear la calificación.
        if (!usoValido) {
            return null;
        }

        cliente.usoVehiculo = usoDetectado;
        cliente.esperandoRespuesta = 'decision_compra';

        return (
            'Perfecto. Y te consulto una cosa más: ' +
            '¿la decisión la tomás vos solo o con alguien más?'
        );
    }


    // --------------------------------------------------------
    // CALIFICACIÓN SUAVE: QUIÉN TOMA LA DECISIÓN
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'decision_compra'
    ) {
        const esCompartida = decisionEsCompartida(mensaje);
        const esIndividual = decisionEsIndividual(mensaje);

        // Igual que con el uso: no avanzamos de etapa si el cliente hizo otra
        // consulta en vez de responder quién toma la decisión.
        if (!esCompartida && !esIndividual) {
            return null;
        }

        cliente.decisionCompra =
            esCompartida ? 'compartida' : 'individual';

        cliente.calificacionCompletada =
            true;

        if (
            esCompartida
        ) {

            cliente.llamadaConjuntaOfrecida =
                true;

            cliente.esperandoRespuesta =
                'aceptar_llamada_conjunta';

            return (
                'Perfecto. Te pregunto porque, si te parece, podemos organizar una llamada ' +
                'en un horario en el que estén los dos y así les pasan toda la información juntos. ' +
                '¿Querés que la coordinemos?'
            );
        }

        cliente.esperandoRespuesta =
            'elegir_info_financiacion';

        cliente.opcionesEsperadas = [
            'requisitos',
            'cuotas'
        ];

        return (
            'Perfecto, gracias. ' +
            responderFinanciacion(vehiculo)
        );
    }


    // --------------------------------------------------------
    // PROPUESTA DE LLAMADA CONJUNTA
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'aceptar_llamada_conjunta'
    ) {

        if (
            analisis.confirmacion ||
            analisis.intenciones.includes('avanzar')
        ) {

            cliente.esperandoRespuesta =
                'horario_contacto';

            cliente.derivacionSolicitada =
                true;

            cliente.opcionesEsperadas = [];

            return (
                'Perfecto. ¿Qué día y horario les queda cómodo? Edgardo u Orlando, el que esté disponible, se va a contactar primero con ustedes.'
            );
        }

        if (
            analisis.negacion
        ) {

            cliente.llamadaConjuntaRechazada =
                true;

            cliente.esperandoRespuesta =
                'elegir_info_financiacion';

            cliente.opcionesEsperadas = [
                'requisitos',
                'cuotas'
            ];

            return (
                'No hay problema. ' +
                responderFinanciacion(vehiculo)
            );
        }

        return (
            'Si te parece, la podemos coordinar para cuando estén los dos. ' +
            '¿Querés que te pida un día y horario?'
        );
    }

    // --------------------------------------------------------
    // REQUISITOS O CUOTAS
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'elegir_info_financiacion'
    ) {

        // Si Martín acaba de ofrecer "requisitos o detalle de cuotas",
        // expresiones naturales como "pasame el detalle" deben
        // interpretarse como detalle de CUOTAS sin depender de Qwen.
        if (
            contieneAlguna(
                mensaje,
                [
                    'pasame el detalle',
                    'pásame el detalle',
                    'dame el detalle',
                    'el detalle',
                    'detalle'
                ]
            )
        ) {

            cliente.etapa =
                'consultando_cuotas';

            cliente.esperandoRespuesta =
                'ofrecer_requisitos';

            cliente.opcionesEsperadas = [];

            return responderCuotas(
                vehiculo
            );
        }

        if (
            analisis.confirmacion
        ) {

            return (
                'Dale. ¿Querés que te pase primero los requisitos o el detalle de las cuotas?'
            );
        }
    }


    // --------------------------------------------------------
    // OFRECER REQUISITOS DESPUÉS DEL DETALLE DE CUOTAS
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'ofrecer_requisitos'
    ) {

        if (
            analisis.confirmacion ||
            analisis.intenciones.includes('requisitos')
        ) {

            cliente.etapa =
                'consultando_requisitos';

            cliente.esperandoRespuesta =
                'aceptar_derivacion';

            cliente.opcionesEsperadas = [];

            return responderRequisitos(
                vehiculo
            );
        }

        if (
            analisis.negacion
        ) {

            cliente.esperandoRespuesta =
                null;

            cliente.opcionesEsperadas = [];

            return (
                'Perfecto, no hay problema. ' +
                'Si querés consultar otra cosa del vehículo, decime.'
            );
        }

        // Si el cliente pregunta otra cosa concreta, dejamos que el
        // enrutador general procese esa intención en lugar de forzarlo
        // a responder sí/no sobre los requisitos.
        if (
            analisis.intenciones.length > 0
        ) {

            cliente.esperandoRespuesta =
                null;

            cliente.opcionesEsperadas = [];

            return null;
        }

        return (
            'Si te parece, te paso también los requisitos para ingresar. ' +
            '¿Querés que te los pase?'
        );
    }


    // --------------------------------------------------------
    // ACEPTAR DERIVACIÓN
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'aceptar_derivacion'
    ) {

        if (
            analisis.intenciones.includes(
                'avanzar'
            ) ||
            analisis.confirmacion
        ) {

            cliente.esperandoRespuesta =
                'horario_contacto';


            cliente.derivacionSolicitada =
                true;


            cliente.opcionesEsperadas = [];


            return (
                'Perfecto. ¿Qué día y horario te queda cómodo? Edgardo u Orlando, el que esté disponible, se va a contactar primero con vos.'
            );
        }


        if (
            analisis.negacion
        ) {

            cliente.esperandoRespuesta =
                null;


            cliente.opcionesEsperadas = [];


            return (
                'Dale, no hay problema. Si necesitás otra información, decime.'
            );
        }
    }


    // --------------------------------------------------------
    // ESPERANDO HORARIO
    // --------------------------------------------------------

    if (
        cliente.esperandoRespuesta ===
        'horario_contacto'
    ) {

        if (
            analisis.referenciaTemporal
        ) {

            cliente.esperandoRespuesta =
                null;


            cliente.etapa =
                'derivado';


            cliente.horarioContacto =
                mensaje;


            return (
                'Perfecto. Queda registrado. Edgardo u Orlando, el que esté disponible, se va a contactar primero con vos. Muchas gracias.'
            );
        }


        return (
            'Dale. Para coordinar con Edgardo u Orlando, decime qué día o en qué horario te queda cómodo.'
        );
    }


    return null;
}


// ============================================================
// 12. PROCESAR MENSAJE
// ============================================================

// Ruta local para intenciones inequívocas; no consume catálogo ni Qwen.
function gestionarVisitaCristian(mensaje, cliente) {
    const t = normalizar(mensaje).replace(/[.!?,]+/g, ' ').replace(/\s+/g,' ').trim();
    if (/^(?:no(?: no)? )?(?:espero (?:el contacto|que me contacten) )?(?:muchas )?gracias(?: por (?:todo|la informacion))?$/.test(t)) {
        return '¡De nada! Que estés muy bien.';
    }
    if (ASESOR_ID !== 'cristian') return null;
    if (/^(?:bien |me gusta |bien me gusta )?(?:de donde son|donde (?:estan|queda(?:n)?|se encuentran)|cual es la direccion|es en mendoza capital|estan en mendoza capital)$/.test(t)) return 'Estamos en Av. San Martín 540, Godoy Cruz, Mendoza.';
    if (/^(?:y )?(?:que horarios? (?:tienen|manejan)|en que horario atienden|cuando atienden|a que hora (?:abren|cierran))$/.test(t)) return 'Estamos de corrido, de lunes a viernes de 9 a 18. Si querés acercarte, coordinamos así te esperamos.';
    if (/^(?:y )?(?:se puede ir a verlo|puedo ir a verlo|puedo ir a ver(?: el auto|lo)?|quiero ir a verlo|puedo visitar(?:los| la concesionaria))$/.test(t)) {
        cliente.visitaPendiente = true;
        cliente.visitaDia = null; cliente.visitaHora = null;
        cliente.esperandoRespuesta = 'visita_cristian';
        return 'Sí, claro. ¿Qué día y horario te queda cómodo para acercarte?';
    }
    if (!cliente.visitaPendiente) return null;
    if (/^(?:no|no gracias|ahora no|mas adelante|dejalo)$/.test(t)) { cliente.visitaPendiente=false; cliente.esperandoRespuesta=null; return 'Dale, no hay problema. Cuando quieras, coordinamos.'; }
    if (esConfirmacionSimple(t)) return '¿Qué día y horario te queda cómodo?';
    if (/\b(?:no puedo|no me queda|no me sirve|cuota|precio|entrega|retirar)\b/.test(t)) return null;
    if (/\b(?:no puedo|no me queda|no me sirve|cuota|precio|entrega|retirar)\b/.test(t)) return null;
    const dia = t.match(/\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/)?.[1] || (/\bmanana\b/.test(t) && !/de la manana|en la manana|por la manana/.test(t) ? 'mañana' : /\bhoy\b/.test(t) ? 'hoy' : null);
    const hora = t.match(/\b(?:a las?\s+|tipo\s+)(\d{1,2})(?::(\d{2}))?\b|\b(\d{1,2})(?::(\d{2}))?\s*(?:del mediodia|de la manana|de la tarde|hs)\b/);
    let h = hora ? Number(hora[1] || hora[3]) : /\bmediodia\b/.test(t) ? 12 : null;
    const min = hora ? Number(hora[2] || hora[4] || 0) : 0;
    if (h !== null && /de la tarde/.test(t) && h < 12) h += 12;
    if (dia && /sabado|domingo/.test(dia)) return 'Atendemos de lunes a viernes. ¿Qué día de semana te queda bien?';
    if (h !== null && (h < 9 || h > 18 || min > 59 || (h === 18 && min > 0))) return 'Estamos de 9 a 18. ¿Qué horario dentro de esa franja te queda mejor?';
    if (dia) cliente.visitaDia = dia;
    if (h !== null) cliente.visitaHora = `${h}:${String(min).padStart(2,'0')}`;
    if (cliente.visitaDia && cliente.visitaHora && (dia || h !== null)) {
        cliente.horarioContacto = `Visita solicitada: ${cliente.visitaDia} a las ${cliente.visitaHora}`;
        cliente.derivacionSolicitada = true; cliente.etapa='derivado'; cliente.esperandoRespuesta=null; cliente.visitaPendiente=false;
        return `Dale, anoto ${cliente.visitaDia} a las ${cliente.visitaHora}. Queda pendiente la confirmación del equipo.`;
    }
    if (h !== null) return `A las ${cliente.visitaHora}, bien. ¿Qué día de lunes a viernes te queda cómodo?`;
    if (dia) return `¿A qué hora te queda bien el ${dia}? Estamos de 9 a 18.`;
    if (/\b(?:manana|tarde)\b/.test(t) && !/cuota|precio|entrega|retirar/.test(t)) return /tarde/.test(t) ? '¿Te sirve a las 15 o a las 17? ¿Qué día?' : '¿Te sirve a las 10 o a las 12? ¿Qué día?';
    return null;
}

function gestionarConsultaComercialCristian(mensaje, cliente) {
    if (ASESOR_ID !== 'cristian') return null;
    const t = normalizar(mensaje);
    const anterior = normalizar(cliente.ultimoMensajeMartin || '');
    if (/\b(?:cuanto|monto|importe|equivale)\b/.test(t) && /(?:\d+\s*%|\b(?:porcentaje|anticipo|integracion)\b)/.test(t) && !/gastos/.test(t)) {
        return 'Ese porcentaje se calcula sobre el valor vigente del vehículo al momento de solicitar la unidad.';
    }
    if (/\b(?:reciben|recibis|toman|tomas|aceptan|aceptas)\b.*\b(?:usados?|auto|vehiculo|coche)\b|\bllave por llave\b/.test(t)) {
        return 'Sí, tomamos vehículos de hasta 10 años de antigüedad y hasta 120.000 km, sujetos a peritaje y tasación. Contame, ¿qué vehículo tenés y de qué año es?';
    }
    if (/\b(?:quiero|quisiera|puedo|necesito|me gustaria)\s+(?:hablar|comunicarme)\s+con\b|\bhablar con (?:edgardo|orlando|un asesor|alguien)\b/.test(t)) {
        cliente.esperandoRespuesta = 'horario_contacto'; cliente.derivacionSolicitada = true;
        return 'Dale, ¿qué día y horario te queda cómodo para que te contacten?';
    }
    if (cliente.esperandoRespuesta === 'horario_contacto' && /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|manana|hoy|mediodia|tarde|a las|tipo)\b|^\d{1,2}:\d{2}$/.test(t) && !/cuota|precio|anticipo|entrega/.test(t)) {
        cliente.horarioContacto = mensaje; cliente.derivacionSolicitada = true; cliente.etapa = 'derivado'; cliente.esperandoRespuesta = null;
        return 'Dale, anoto ese horario para que el equipo coordine el contacto.';
    }
    if (/^(?:dale|ok|bueno|si|gracias|muchas gracias)[.! ]*$/.test(t) && /queda pendiente la confirmacion|anoto ese horario|nos vemos|que estes bien/.test(anterior)) return '¡Gracias! Que estés muy bien.';
    return null;
}

async function procesarMensaje(
    userMessage,
    userId
) {

    const mensaje =
        String(
            userMessage || ''
        ).trim();


    if (!mensaje) {

        return (
            'Escribime qué necesitás saber y te ayudo.'
        );
    }


    const cliente =
        getCliente(userId);


    guardarHistorial(
        cliente,
        'cliente',
        mensaje
    );


    cliente.seguimiento20mEnviado =
        false;

    cliente.seguimiento24hEnviado =
        false;


    // Un signo aislado no constituye una nueva intención comercial.
    if (/^[¿?¡!.…\s]+$/.test(mensaje)) {
        const previa = cliente.historial.slice(0, -1).reverse().find(h => h.rol === 'cliente' && !/^[¿?¡!.…\s]+$/.test(h.mensaje));
        const contextual = previa && gestionarConsultaComercialCristian(previa.mensaje, cliente);
        const respuesta = contextual || '¿Qué parte querés que te aclare?';
        guardarHistorial(cliente, 'martin', respuesta);
        return respuesta;
    }
    const respuestaPrioritaria = gestionarConsultaComercialCristian(mensaje, cliente);
    if (respuestaPrioritaria) { guardarHistorial(cliente, 'martin', respuestaPrioritaria); return respuestaPrioritaria; }
    const respuestaCoordinacion = gestionarVisitaCristian(mensaje, cliente);
    if (respuestaCoordinacion) {
        guardarHistorial(cliente, 'martin', respuestaCoordinacion);
        return respuestaCoordinacion;
    }

    // ========================================================
    // CONSULTA ABIERTA POR VEHÍCULOS DISPONIBLES
    // ========================================================
    // Si el cliente pregunta qué vehículos/modelos tienen información,
    // consultamos VEHICULOS completo. No limitamos la respuesta al modelo
    // que venía conversando anteriormente.
    if (pideListadoVehiculosDisponibles(mensaje)) {
        const respuesta = await responderListadoVehiculosDisponibles();

        cliente.esperandoRespuesta = null;
        cliente.opcionesEsperadas = [];

        guardarHistorial(cliente, 'martin', respuesta);
        return respuesta;
    }


    // ========================================================
    // ELECCIÓN DE VARIANTE PENDIENTE
    // ========================================================
    // Si una consulta anterior coincidió con varias versiones, filtramos
    // únicamente esas opciones hasta identificar una sola. Nunca elegimos
    // arbitrariamente la primera fila de VEHICULOS.

    if (
        cliente.esperandoRespuesta === 'version_vehiculo' &&
        Array.isArray(cliente.variantesPendientes) &&
        cliente.variantesPendientes.length > 0
    ) {
        const modelosDisponibles =
            await listarModelosDisponibles();

        const pendientes = modelosDisponibles.filter(v =>
            cliente.variantesPendientes.includes(v.key)
        );

        // El cliente puede cambiar de vehículo mientras elige una versión.
        // En ese caso continuamos con la detección general de abajo.
        const nuevosModelos = await detectarModelosDirectos(mensaje);
        const refiereOtroVehiculo = nuevosModelos.length > 0 &&
            nuevosModelos.every(v => !pendientes.some(p => p.key === v.key));
        if (refiereOtroVehiculo) {
            cliente.variantesPendientes = [];
            cliente.esperandoRespuesta = null;
            cliente.opcionesEsperadas = [];
            cliente.modelo = null;
        } else {

        const pautaComun = respuestaPautaComun(pendientes, mensaje);
        if (pautaComun) { guardarHistorial(cliente, 'martin', pautaComun); return pautaComun; }
        if (consultaPresupuestoRetiro(mensaje)) {
            const respuesta = preguntaPresupuestoRetiro();
            guardarHistorial(cliente, 'martin', respuesta); return respuesta;
        }
        if (/cuanto.*cuotas?|cuotas?.*cuanto/.test(normalizar(mensaje)) && !/detalle|restantes|posteriores/.test(normalizar(mensaje))) {
            const respuesta = respuestaVariantesConCuotasNatural(pendientes, mensaje);
            guardarHistorial(cliente, 'martin', respuesta); return respuesta;
        }

        // Antes de pedir que repita el nombre de la versión, intentamos
        // entender cómo una persona se referiría naturalmente a las opciones
        // que Martín acaba de mostrar: por cuota, posición, versión o "la más barata".
        // La selección se hace SIEMPRE contra las variantes activas de Sheets.
        const elegidaPorContexto =
            seleccionarVariantePorContexto(mensaje, pendientes, cliente.ultimoMensajeMartin);

        if (elegidaPorContexto) {
            const elegida = elegidaPorContexto;

            cliente.modelo = elegida.key;
            cliente.variantesPendientes = [];
            cliente.etapa = 'vehiculo_identificado';
            cliente.esperandoRespuesta = null;
            cliente.opcionesEsperadas = [];

            const respuesta = /^(?:si\s+)?(?:el\s+|la\s+)?(?:plan\s+)?\d{1,3}\s*\/\s*\d{1,3}[.!]?$/.test(normalizar(mensaje)) ? [textoIngresoComercial(elegida), redactarPauta(pautaVigente(elegida)) && !normalizar(cliente.ultimoMensajeMartin || '').includes(normalizar(redactarPauta(pautaVigente(elegida)))) ? redactarPauta(pautaVigente(elegida)) : ''].filter(Boolean).join(' ') : /cuota|presupuesto/.test(normalizar(cliente.ultimoMensajeMartin || '')) && extraerReferenciasDeMonto(mensaje).length ? respuestaVersionComercial(elegida, cliente.ultimoMensajeMartin) : await conversarVariantesIA(mensaje, cliente, [elegida],
                'El cliente acaba de seleccionar esta versión. Conservá su solicitud previa de información, aunque haya sido anterior a la selección.');

            guardarHistorial(cliente, 'martin', respuesta);
            return respuesta;
        }

        const filtradas =
            filtrarVariantesPorDetalle(mensaje, pendientes);

        if (filtradas.length === 1) {
            const elegida = filtradas[0];

            cliente.modelo = elegida.key;
            cliente.variantesPendientes = [];
            cliente.etapa = 'vehiculo_identificado';
            cliente.esperandoRespuesta = null;
            cliente.opcionesEsperadas = [];

            const respuesta = await conversarVariantesIA(mensaje, cliente, [elegida],
                'El cliente acaba de identificar esta versión. Respondé a su interés previo con información real.');

            guardarHistorial(cliente, 'martin', respuesta);
            return respuesta;
        }

        // Sin selección inequívoca, se conserva el estado pendiente y Qwen
        // responde libremente comparaciones, dudas y solicitudes de fichas.
        const opcionesActuales = filtradas.length > 1 ? filtradas : pendientes;
        const respuesta = await conversarVariantesIA(mensaje, cliente, opcionesActuales,
            'Hay varias versiones posibles; el cliente NO está obligado a elegir antes de consultar.');
        guardarHistorial(cliente, 'martin', respuesta);
        return respuesta;
        } // Fin de resolución de variante pendiente
    }


    // ========================================================
    // NUEVA BÚSQUEDA / CAMBIO DE VEHÍCULO: NO ARRASTRAR MODELO VIEJO
    // ========================================================
    // La memoria puede conservar un modelo de una conversación anterior.
    // Si el cliente inicia una búsqueda genérica para cambiar su auto, ese
    // modelo viejo NO debe convertirse en el vehículo objetivo actual.
    // Conservamos el historial (incluido el usado que menciona), pero
    // reiniciamos solamente el objetivo comercial y la calificación.

    const iniciaCambioVehiculoGenerico =
        contieneAlguna(
            mensaje,
            [
                'quiero cambiar el auto', 'quiero cambiar mi auto',
                'quiero cambiar el coche', 'quiero cambiar mi coche',
                'quiero cambiar el vehiculo', 'quiero cambiar mi vehiculo',
                'quiero cambiarlo', 'quiero renovarlo', 'quiero renovar el auto',
                'quiero renovar mi auto', 'cambiarlo por algo',
                'cambiar el auto por', 'cambiar mi auto por'
            ]
        );

    if (iniciaCambioVehiculoGenerico) {
        if (cliente.modelo) {
            console.log(
                `🧹 Nueva búsqueda: se descarta modelo anterior ${cliente.modelo}`
            );
        }

        cliente.modelo = null;
        cliente.metodo = null;
        cliente.variantesPendientes = [];
        cliente.usoVehiculo = null;
        cliente.decisionCompra = null;
        cliente.calificacionCompletada = false;
        cliente.derivacionSolicitada = false;
        cliente.etapa = 'indagacion_comercial';
        cliente.esperandoRespuesta = null;
        cliente.opcionesEsperadas = [];
    }


    // ========================================================
    // OPTIMIZACIÓN 1: RUTA RÁPIDA PARA SALUDO PURO
    // ========================================================
    // Un saludo puro no necesita consultar modelos, Google Sheets ni Qwen.
    // Se ubica después de la resolución de una variante pendiente para no
    // alterar el comportamiento de una conversación que ya estaba esperando
    // que el cliente eligiera una versión concreta.

    if (
        esSaludo(mensaje)
    ) {
        cliente.etapa =
            'esperando_modelo';

        cliente.esperandoRespuesta =
            'modelo';

        const respuesta =
            'Hola, ¿en qué te puedo ayudar?';

        console.log(
            '⚡ Ruta rápida local: saludo puro'
        );

        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );

        return respuesta;
    }


    // ========================================================
    // RUTA RÁPIDA: ENTRADA DESDE PUBLICIDAD / CONSULTA GENERAL
    // ========================================================
    // Los mensajes típicos de anuncios no necesitan pasar primero
    // por Qwen. Esto evita que "quiero información" sea confundido
    // con financiación/material y, además, responde más rápido a ManyChat.
    // Ejemplos: "Hola, quiero información del C3", "info c3",
    // "me interesa el 2008", "vi el anuncio del C3".
    // ========================================================

    // El texto del cliente nunca se usa como código técnico.
    // Consultamos VEHICULOS en Sheets y resolvemos contra las filas reales.
    const modelosDirectosIniciales =
        await detectarModelosDirectos(mensaje);

    const modeloDirectoInicial =
        modelosDirectosIniciales.length === 1
            ? (modelosDirectosIniciales[0].key || modelosDirectosIniciales[0].codigo)
            : null;

    const textoInicialNormalizado =
        normalizar(mensaje);

    const pideDatoEspecificoInicial =
        contieneAlguna(
            mensaje,
            [
                'financiacion', 'financiamiento', 'financiar', 'plan', 'credito',
                'cuota', 'cuotas', 'precio', 'valor', 'contado', 'directa',
                'requisito', 'requisitos', 'gastos de entrega', 'gasto de entrega',
                'entrega', 'adjudicacion', 'equipamiento', 'pdf', 'ficha tecnica',
                'folleto', 'catalogo', 'material comercial'
            ]
        );

    const expresaInteresGeneralInicial =
        contieneAlguna(
            mensaje,
            [
                'info', 'informacion', 'detalles', 'quiero saber', 'quisiera saber',
                'saber mas', 'me interesa', 'interesado', 'interesada',
                'vi el anuncio', 'vi la publicidad', 'queria consultar',
                'quiero consultar', 'consulta'
            ]
        );

    if (
        modelosDirectosIniciales.length > 1
    ) {
        cliente.modelo = null;
        cliente.etapa = 'esperando_version';
        cliente.esperandoRespuesta = 'version_vehiculo';
        cliente.variantesPendientes =
            modelosDirectosIniciales.map(v => v.key);
        cliente.opcionesEsperadas =
            [...cliente.variantesPendientes];

        // Conservamos lo que el cliente ya contó en este mismo mensaje para no
        // volver a preguntarlo después. Esto es contexto conversacional, no dato
        // comercial: las condiciones concretas siguen saliendo únicamente de Sheets.
        const usoInformadoInicial = respuestaUsoVehiculo(mensaje);
        if (
            usoInformadoInicial === 'trabajo' ||
            usoInformadoInicial === 'uso general'
        ) {
            cliente.usoVehiculo = usoInformadoInicial;
        }

        const buscaCuotaAccesible =
            buscaCuotaDeIngresoAccesible(mensaje);

        let respuesta = respuestaPautaComun(modelosDirectosIniciales, mensaje, expresaInteresGeneralInicial && !pideDatoEspecificoInicial) || (consultaPresupuestoRetiro(mensaje) ? preguntaPresupuestoRetiro() : '') || await conversarVariantesIA(mensaje, cliente, modelosDirectosIniciales,
            'Primera consulta por una familia con varias versiones. Si es interés general, verificá primero pauta vigente y destacá beneficio común sin enumerar planes innecesariamente. Si pregunta un dato puntual, respondelo con datos reales.');

        // Si el cliente abrió el mensaje saludando, Martín también saluda.
        // Se agrega sobre la respuesta ya resuelta sin tocar la detección de modelos.
        if (
            tieneSaludoInicial(mensaje) &&
            !normalizar(respuesta).startsWith('hola')
        ) {
            respuesta = `¡Hola! ${respuesta}`;
        }

        console.log(
            '🚗 Variantes detectadas:',
            cliente.variantesPendientes
        );

        guardarHistorial(cliente, 'martin', respuesta);
        return respuesta;
    }


    if (
        modeloDirectoInicial &&
        !pideDatoEspecificoInicial
    ) {
        cliente.modelo = modeloDirectoInicial;
        cliente.variantesPendientes = [];

        // Una nueva entrada explícita desde publicidad inicia un recorrido comercial
        // fresco para ese vehículo. Conservamos la memoria general, pero no arrastramos
        // preguntas de calificación pendientes de una conversación anterior.
        cliente.usoVehiculo = null;
        cliente.decisionCompra = null;
        cliente.calificacionCompletada = false;
        cliente.derivacionSolicitada = false;
        cliente.opcionesEsperadas = [];

        // La fila seleccionada ya proviene de VEHICULOS en Sheets. Para esta
        // presentación inicial no hacemos una segunda lectura innecesaria.
        const vehiculoInicial = modelosDirectosIniciales[0];

        if (vehiculoInicial) {
            cliente.etapa = 'esperando_metodo';
            cliente.esperandoRespuesta = 'metodo_compra';
            cliente.opcionesEsperadas = ['financiacion'];

            const respuestaInicial =
                responderInfoInicial(vehiculoInicial);

            console.log(
                '🚗 Ruta rápida de anuncio:',
                modeloDirectoInicial
            );

            console.log(
                '🚗 Respuesta inicial de anuncio:',
                respuestaInicial
            );

            guardarHistorial(
                cliente,
                'martin',
                respuestaInicial
            );

            return respuestaInicial;
        }
    }


    const analisis =
        await interpretarMensaje(
            mensaje,
            cliente
        );


    console.log(
        '🧠 Interpretación:',
        JSON.stringify({
            mensaje,
            modelo: analisis.modelo || null,
            intenciones: analisis.intenciones || [],
            ambigua: analisis.ambigua === true,
            aclaracion: analisis.aclaracion || null
        })
    );


    // ========================================================
    // ACTUALIZAR MODELO
    // ========================================================

    if (analisis.modelo) {
        const catalogo = await listarModelosDisponibles();
        const candidata = catalogo.find(v => v.key === analisis.modelo);
        const coincidenciasCliente = await detectarModelosDirectos(mensaje);
        // La IA no puede decidir por el cliente una versión que no expresó.
        if (candidata && coincidenciasCliente.length === 1 &&
            coincidenciasCliente[0].key === candidata.key) {
            cliente.modelo = candidata.key;
        } else if (coincidenciasCliente.length > 1) {
            cliente.modelo = null;
            cliente.etapa = 'esperando_version';
            cliente.esperandoRespuesta = 'version_vehiculo';
            cliente.variantesPendientes = coincidenciasCliente.map(v => v.key);
            cliente.opcionesEsperadas = [...cliente.variantesPendientes];
            const respuesta = respuestaElegirVersion(coincidenciasCliente);
            guardarHistorial(cliente, 'martin', respuesta);
            return respuesta;
        } else {
            // Se conserva el modelo previo para consultas contextuales,
            // pero nunca se acepta una nueva versión inferida por Qwen.
            analisis.modelo = null;
        }
    }


    // ========================================================
    // ACLARACIÓN DE MENSAJES REALMENTE AMBIGUOS
    // ========================================================
    //
    // Qwen primero usa el contexto reciente. Solo llega acá si
    // todavía quedan dos o más interpretaciones plausibles o si
    // el mensaje no puede entenderse con seguridad.
    // ========================================================

    if (
        analisis.ambigua === true &&
        analisis.aclaracion
    ) {

        const respuesta =
            analisis.aclaracion;


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // SALUDO
    // ========================================================

    // Un saludo solo debe interceptar la conversación cuando el mensaje
    // COMPLETO es realmente un saludo puro ("hola", "buenas", etc.).
    // Si el cliente dice "Hola, quiero cambiar el auto", el saludo es
    // accesorio y la consulta debe continuar hacia el cerebro comercial.
    if (
        esSaludo(mensaje) &&
        !analisis.modelo
    ) {

        cliente.etapa =
            'esperando_modelo';


        cliente.esperandoRespuesta =
            'modelo';


        const respuesta =
            'Hola, ¿en qué te puedo ayudar?';


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // SIN MODELO
    // ========================================================

    if (
        !cliente.modelo
    ) {

        // ====================================================
        // BARRERA COMERCIAL SIN MODELO + UNA SOLA LLAMADA IA
        // ====================================================
        // La interpretación de Qwen puede proponer una frase de INDAGACIÓN,
        // pero nunca datos comerciales. Evitamos una segunda llamada a Qwen
        // (antes responderConsultaAbiertaIA), que era el principal cuello de
        // botella y podía generalizar condiciones comerciales del catálogo.
        // Precios, cuotas, planes, porcentajes, requisitos, equipamiento y
        // demás condiciones SOLO se responden después de identificar un modelo
        // y leer su fila autorizada de Google Sheets.

        const intencionesQueExigenModelo = new Set([
            'financiacion',
            'directa',
            'cuotas',
            'requisitos',
            'precio',
            'gastos_entrega',
            'entrega',
            'equipamiento',
            'material'
        ]);

        const pideDatoComercialSinModelo =
            (analisis.intenciones || []).some(
                intencion => intencionesQueExigenModelo.has(intencion)
            );

        let respuesta =
            typeof analisis.indagacion === 'string'
                ? normalizarEstiloMartin(analisis.indagacion.trim())
                : '';

        if (pideDatoComercialSinModelo) {
            // No dejamos que una frase generada por IA responda condiciones
            // comerciales sin vehículo identificado, aunque viniera presente.
            respuesta = '';

            if (!cliente.usoVehiculo) {
                respuesta =
                    'Claro. Las condiciones dependen del vehículo que terminemos viendo. ' +
                    'Para orientarte bien sin pasarte datos que no correspondan, ¿lo usarías principalmente para trabajo, para la familia o para un poco de ambos?';
            } else {
                respuesta =
                    'Claro. Para pasarte la información exacta primero necesito identificar qué modelo puede encajarte mejor. ' +
                    '¿Hay algún tipo de auto o modelo que tengas en mente?';
            }
        }

        if (!respuesta) {
            respuesta =
                'Entiendo. Para orientarte bien, ¿qué es lo más importante para vos en el próximo auto: el uso que le vas a dar, el espacio o mantener una cuota cómoda?';
        }

        cliente.etapa =
            'indagacion_comercial';

        cliente.esperandoRespuesta =
            null;

        cliente.opcionesEsperadas =
            [];

        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );

        return respuesta;
    }


    // ========================================================
    // VEHÍCULO
    // ========================================================

    const vehiculo =
        await obtenerVehiculo(
            cliente.modelo
        );


    if (
        !vehiculo
    ) {

        const respuesta =
            'En este momento no tengo información disponible para ese modelo.';


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // ENTRADA INICIAL DESDE ANUNCIOS / CONSULTA GENERAL
    // ========================================================
    // Si el mensaje acaba de identificar un vehículo y no contiene
    // una consulta comercial específica, damos la información inicial
    // inmediatamente. El saludo nunca debe tapar el interés por el modelo.
    // Ejemplos: "Hola, quiero información del C3", "info 2008",
    // "vi el anuncio del C3", "me interesa el 2008".
    // ========================================================

    const intencionesComercialesEspecificas = [
        'financiacion',
        'directa',
        'cuotas',
        'requisitos',
        'precio',
        'gastos_entrega',
        'entrega',
        'equipamiento',
        'material',
        'avanzar'
    ];

    const tieneConsultaComercialEspecifica =
        analisis.intenciones.some(
            i => intencionesComercialesEspecificas.includes(i)
        );

    if (
        analisis.modelo &&
        !tieneConsultaComercialEspecifica
    ) {
        cliente.etapa = 'vehiculo_identificado';
        cliente.esperandoRespuesta = null;
        cliente.opcionesEsperadas = [];

        const respuesta = responderInfoInicial(vehiculo);

        console.log(
            '🚗 Respuesta inicial de anuncio:',
            respuesta
        );

        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );

        return respuesta;
    }


    const pautaSolicitada = respuestaPautaComun([vehiculo], mensaje);
    if (pautaSolicitada) {
        cliente.esperandoRespuesta = null;
        cliente.opcionesEsperadas = [];
        guardarHistorial(cliente, 'martin', pautaSolicitada);
        return pautaSolicitada;
    }
    if (/^(dale|si|ok|bueno|claro|por favor)[.! ]*$/.test(normalizar(mensaje)) && /(?:explique|explico|pase|cuento).*?(?:requisitos|ingreso|dni)/.test(normalizar(cliente.ultimoMensajeMartin || ''))) {
        cliente.esperandoRespuesta = null;
        cliente.opcionesEsperadas = [];
        const respuesta = textoIngresoComercial(vehiculo) || responderRequisitos(vehiculo);
        guardarHistorial(cliente, 'martin', respuesta);
        return respuesta;
    }

    // ========================================================
    // PRIORIDAD DE ESTADO: ADQUISICIÓN DIRECTA
    // ========================================================
    // Las respuestas sobre capital pertenecen a la rama DIRECTA y se
    // resuelven antes del enrutador general. Así "efectivo" o un valor
    // estimado no reinician la rama ni se confunden con otra consulta.

    if (
        cliente.esperandoRespuesta === 'capital_directa' ||
        cliente.esperandoRespuesta === 'datos_vehiculo_directa' ||
        cliente.esperandoRespuesta === 'monto_efectivo_directa'
    ) {
        const respuestaDirecta =
            await procesarRespuestaEsperada(
                mensaje,
                cliente,
                analisis,
                vehiculo
            );

        if (respuestaDirecta) {
            guardarHistorial(cliente, 'martin', respuestaDirecta);
            return respuestaDirecta;
        }
    }


    // ========================================================
    // PRIORIDAD ABSOLUTA:
    // PREGUNTAS COMERCIALES EXPLÍCITAS
    // ========================================================
    //
    // Esto ocurre ANTES de procesar una derivación pendiente.
    //
    // "Antes de pasarme con Edgardo,
    // dame las cuotas"
    //
    // → responde cuotas.
    //
    // ========================================================


    if (
        analisis.intenciones.includes(
            'cuotas'
        )
    ) {

        cliente.etapa =
            'consultando_cuotas';


        cliente.esperandoRespuesta =
            'ofrecer_requisitos';


        const respuesta =
            responderCuotas(
                vehiculo
            );


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    if (
        analisis.intenciones.includes(
            'precio'
        )
    ) {

        cliente.esperandoRespuesta =
            null;


        const respuesta =
            responderPrecio(
                vehiculo
            );


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    if (
        analisis.intenciones.includes(
            'requisitos'
        )
    ) {

        cliente.etapa =
            'consultando_requisitos';


        cliente.esperandoRespuesta =
            'aceptar_derivacion';


        const respuesta =
            responderRequisitos(
                vehiculo
            );


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    if (
        analisis.intenciones.includes(
            'gastos_entrega'
        )
    ) {

        cliente.esperandoRespuesta =
            null;


        const respuesta =
            responderGastosEntrega(
                vehiculo, mensaje
            );


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    if (
        analisis.intenciones.includes(
            'entrega'
        )
    ) {

        cliente.esperandoRespuesta =
            null;


        const respuesta =
            responderEntrega(
                vehiculo, mensaje
            );


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    if (
        analisis.intenciones.includes(
            'equipamiento'
        )
    ) {

        cliente.esperandoRespuesta =
            null;


        const respuesta =
            responderEquipamiento(
                vehiculo
            );


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    if (
        analisis.intenciones.includes(
            'material'
        )
    ) {

        cliente.esperandoRespuesta =
            null;


        const respuesta =
            responderMaterial(
                vehiculo
            );


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // PRIORIDAD AL ESTADO CONVERSACIONAL
    // ========================================================
    // Si Martín acaba de hacer una pregunta de calificación, la respuesta
    // del cliente se procesa como respuesta a ESA pregunta antes de mirar
    // las intenciones de Qwen. Así "trabajo", "uso general", "solo",
    // etc. no reinician el flujo de financiación.

    if (
        cliente.esperandoRespuesta === 'uso_vehiculo' ||
        cliente.esperandoRespuesta === 'decision_compra'
    ) {

        const respuestaEstado =
            await procesarRespuestaEsperada(
                mensaje,
                cliente,
                analisis,
                vehiculo
            );

        if (respuestaEstado) {
            guardarHistorial(cliente, 'martin', respuestaEstado);
            return respuestaEstado;
        }
    }


    // ========================================================
    // FINANCIACIÓN
    // ========================================================

    if (
        analisis.intenciones.includes(
            'financiacion'
        )
    ) {

        cliente.metodo =
            'financiacion';


        cliente.etapa =
            'financiacion';


        // La calificación comercial se hace una sola vez por conversación.
        // Si el cliente vuelve a preguntar por financiación, Martín responde
        // la información y no reinicia las preguntas de uso/decisión.
        if (
            cliente.calificacionCompletada ||
            (cliente.usoVehiculo && cliente.decisionCompra)
        ) {

            cliente.calificacionCompletada =
                true;

            cliente.esperandoRespuesta =
                'elegir_info_financiacion';

            cliente.opcionesEsperadas = [
                'requisitos',
                'cuotas'
            ];

            const respuesta =
                responderFinanciacion(vehiculo);

            guardarHistorial(
                cliente,
                'martin',
                respuesta
            );

            return respuesta;
        }


        // Si ya respondió para qué necesita el vehículo pero faltó la segunda
        // pregunta, retomamos exactamente donde quedó en vez de volver al inicio.
        if (
            cliente.usoVehiculo &&
            !cliente.decisionCompra
        ) {

            cliente.esperandoRespuesta =
                'decision_compra';

            cliente.opcionesEsperadas = [];

            const respuesta =
                'Perfecto. Y te consulto una cosa más: ¿la decisión la tomás vos solo o con alguien más?';

            guardarHistorial(
                cliente,
                'martin',
                respuesta
            );

            return respuesta;
        }


        cliente.esperandoRespuesta =
            'uso_vehiculo';


        cliente.opcionesEsperadas = [];


        const detalleFinanciacion =
            responderFinanciacionParaCalificar(vehiculo);

        const respuesta =
            `${detalleFinanciacion} Para orientarte mejor, ` +
            '¿el vehículo lo necesitás para trabajo o para uso general?';


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // DIRECTA
    // ========================================================

    if (
        analisis.intenciones.includes(
            'directa'
        )
    ) {

        cliente.metodo =
            'directa';


        cliente.etapa =
            'directa';


        cliente.capitalDirectaTipo = null;
        cliente.capitalDirectaDetalle = null;

        cliente.esperandoRespuesta =
            'capital_directa';


        let respuesta =
            `Perfecto. Para adquisición directa del ${nombreVehiculo(vehiculo)}`;


        if (
            vehiculo.precioLista
        ) {

            respuesta +=
                ` el precio de lista es de ${formatearPesos(vehiculo.precioLista)}.`;

        } else {

            respuesta += '.';
        }


        respuesta +=
            ' Para orientarte mejor, ¿contás con algún capital para la operación, ya sea efectivo o un vehículo?';


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // RESPUESTAS ESPERADAS
    // ========================================================

    const respuestaEsperada =
        await procesarRespuestaEsperada(
            mensaje,
            cliente,
            analisis,
            vehiculo
        );


    if (
        respuestaEsperada
    ) {

        guardarHistorial(
            cliente,
            'martin',
            respuestaEsperada
        );


        return respuestaEsperada;
    }


    // ========================================================
    // AVANZAR EXPLÍCITAMENTE
    // ========================================================

    if (
        analisis.intenciones.includes(
            'avanzar'
        )
    ) {

        cliente.etapa =
            'esperando_horario';


        cliente.esperandoRespuesta =
            'horario_contacto';


        cliente.derivacionSolicitada =
            true;


        const respuesta =
            'Perfecto. ¿Qué día y horario te queda cómodo? Edgardo u Orlando, el que esté disponible, se va a contactar primero con vos.';


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // RECHAZO
    // ========================================================

    if (
        analisis.intenciones.includes(
            'rechazo'
        )
    ) {

        cliente.esperandoRespuesta =
            null;


        cliente.opcionesEsperadas =
            [];


        const respuesta =
            'Dale, no hay problema. Quedo a disposición para lo que necesites.';


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // CONFIRMACIÓN SIN CONTEXTO
    // ========================================================

    if (
        analisis.confirmacion
    ) {

        const respuesta =
            'Dale. ¿Qué otra información querés saber?';


        guardarHistorial(
            cliente,
            'martin',
            respuesta
        );


        return respuesta;
    }


    // ========================================================
    // PREGUNTA NO PREVISTA
    // ========================================================

    const respuesta =
        await respuestaSeguraIA(
            mensaje,
            cliente,
            vehiculo
        );


    guardarHistorial(
        cliente,
        'martin',
        respuesta
    );


    return respuesta;
}


// ============================================================
// WHATSAPP CLOUD API - ENVIAR MENSAJE
// ============================================================

async function enviarMensajeWhatsApp(
    numeroDestino,
    mensaje
) {

    if (
        !WHATSAPP_TOKEN ||
        !WHATSAPP_PHONE_NUMBER_ID
    ) {

        throw new Error(
            'Faltan WHATSAPP_TOKEN o WHATSAPP_PHONE_NUMBER_ID en Render'
        );
    }


    const url =
        `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`;


    const response =
        await fetch(
            url,
            {
                method: 'POST',

                headers: {
                    'Authorization':
                        `Bearer ${WHATSAPP_TOKEN}`,

                    'Content-Type':
                        'application/json'
                },

                body:
                    JSON.stringify({
                        messaging_product:
                            'whatsapp',

                        recipient_type:
                            'individual',

                        to:
                            numeroDestino,

                        type:
                            'text',

                        text: {
                            preview_url:
                                false,

                            body:
                                mensaje
                        }
                    })
            }
        );


    if (!response.ok) {

        const errorBody =
            await response.text();


        throw new Error(
            `WhatsApp API ${response.status}: ${errorBody}`
        );
    }


    return response.json();
}


// ============================================================
// WHATSAPP CLOUD API - VERIFICACIÓN DEL WEBHOOK
// ============================================================

app.get(
    '/webhook',
    (req, res) => {

        const mode =
            req.query['hub.mode'];

        const token =
            req.query['hub.verify_token'];

        const challenge =
            req.query['hub.challenge'];


        if (
            mode === 'subscribe' &&
            Boolean(WHATSAPP_VERIFY_TOKEN) &&
            token === WHATSAPP_VERIFY_TOKEN
        ) {

            console.log(
                '✅ Webhook de WhatsApp verificado por Meta'
            );


            return res
                .status(200)
                .send(challenge);
        }


        console.warn(
            '⚠️ Intento de verificación de webhook rechazado'
        );


        return res.sendStatus(403);
    }
);


// ============================================================
// WHATSAPP CLOUD API - WEBHOOK META
// ============================================================
//
// Arquitectura actual:
// - Los mensajes del CLIENTE entran por ManyChat -> /manychat.
// - Este webhook de Meta se usa para detectar mensajes enviados
//   manualmente desde WhatsApp Business App mediante
//   smb_message_echoes.
//
// IMPORTANTE:
// No responder directamente a value.messages desde este webhook,
// porque ManyChat ya procesa esos mensajes. Hacerlo duplicaría la
// conversación y además usaría la antigua ruta directa de Cloud API.
// ============================================================

// La identidad del webhook es independiente de las credenciales de envío antiguas.
const META_APP_SECRET = process.env.META_APP_SECRET;
const META_WEBHOOK_WABA_ID = process.env.META_WEBHOOK_WABA_ID;
const META_WEBHOOK_PHONE_NUMBER_ID = process.env.META_WEBHOOK_PHONE_NUMBER_ID;
const echoesProcesados = new Map();

function firmaMetaValida(req) {
    const firma = req.get('X-Hub-Signature-256') || '';
    if (!META_APP_SECRET || !Buffer.isBuffer(req.rawMetaBody) ||
        !/^sha256=[a-fA-F0-9]{64}$/.test(firma)) return false;
    const esperada = createHmac('sha256', META_APP_SECRET)
        .update(req.rawMetaBody).digest();
    return timingSafeEqual(esperada, Buffer.from(firma.slice(7), 'hex'));
}

app.post('/webhook', async (req, res) => {
    if (!firmaMetaValida(req)) return res.sendStatus(403);
    if (!META_WEBHOOK_WABA_ID || !META_WEBHOOK_PHONE_NUMBER_ID) {
        console.warn('⚠️ Webhook Meta: falta configurar identidad de WhatsApp');
        return res.sendStatus(503);
    }
    if (req.body?.object !== 'whatsapp_business_account') return res.sendStatus(400);
    try {
        for (const entry of Array.isArray(req.body.entry) ? req.body.entry : []) {
            if (String(entry?.id) !== META_WEBHOOK_WABA_ID) continue;
            for (const change of Array.isArray(entry.changes) ? entry.changes : []) {
                const value = change?.value;
                if (String(value?.metadata?.phone_number_id) !== META_WEBHOOK_PHONE_NUMBER_ID) continue;
                console.log('📡 WEBHOOK META RECIBIDO:', change.field);
                if (change.field !== 'smb_message_echoes' || !Array.isArray(value.message_echoes)) continue;
                for (const echo of value.message_echoes) {
                    const telefono = normalizarTelefono(echo?.to);
                    const id = typeof echo?.id === 'string' ? echo.id : '';
                    const fecha = Number(echo?.timestamp) * 1000;
                    const ahora = Date.now();
                    if (!telefono || !id || !Number.isFinite(fecha) || fecha > ahora + 60000 ||
                        fecha + MINUTOS_REACTIVACION * 60000 <= ahora) continue;
                    for (const [k, vencimiento] of echoesProcesados) {
                        if (vencimiento <= ahora) echoesProcesados.delete(k);
                    }
                    if (echoesProcesados.has(id)) continue;
                    echoesProcesados.set(id, fecha + MINUTOS_REACTIVACION * 60000);
                    const texto = echo?.text?.body || '';
                    const estado = getEstadoAtencion(telefono);
                    const vencimiento = Math.max(estado.reactivarDespuesDe || 0,
                        fecha + MINUTOS_REACTIVACION * 60000);
                    const modo = esFraseCierreHumano(texto) ? 'ESPERA' : 'HUMANO';
                    // Suspender inmediatamente, incluso si ManyChat está preparando una respuesta.
                    setModoAtencion(telefono, modo, { reactivarDespuesDe: vencimiento });
                    try {
                        const cliente = getCliente(telefono);
                        await cargarMemoriaPersistente(telefono, cliente);
                        // La recuperación de memoria puede restaurar un modo anterior.
                        setModoAtencion(telefono, modo, { reactivarDespuesDe: Math.max(vencimiento,
                            getEstadoAtencion(telefono).reactivarDespuesDe || 0) });
                        registrarHistorialHumano(telefono, 'humano', texto);
                        console.log(`👤 Toma humana detectada desde WhatsApp Business para ${telefono}`);
                        if (!await guardarMemoriaPersistente(telefono, cliente)) {
                            echoesProcesados.delete(id);
                            return res.sendStatus(503);
                        }
                    } catch (error) {
                        echoesProcesados.delete(id);
                        throw error;
                    }
                }
            }
        }
        return res.sendStatus(200);
    } catch (error) {
        console.error('⚠️ Error procesando webhook Meta:', error.message);
        return res.sendStatus(503);
    }
});


// ============================================================
// MANYCHAT - SOLICITUD EXTERNA
// ============================================================
//
// ManyChat envía:
// {
//   "mensaje": "<Last Text Input>",
//   "userId": "<ManyChat Contact ID>",
//   "telefono": "<WhatsApp ID / wa_id>"
// }
//
// El teléfono real es la clave canónica para poder relacionar
// ManyChat con smb_message_echoes de Meta.
//
// Si el contacto está en modo HUMANO:
// {
//   "ok": true,
//   "modo": "HUMANO",
//   "responder": false,
//   "reply": "",
//   "respuesta": ""
// }
// ============================================================

// ============================================================
// LENGUAJE COMERCIAL DE SALIDA
// ============================================================
// Regla de marca: Martín nunca dice "Plan de Ahorro" al cliente.
// Puede comprender esa expresión si la usa el cliente, pero al responder
// siempre la reemplaza por "Financiamiento de Fábrica".
function aplicarLenguajeComercialMartin(texto) {
    return String(texto || '')
        .replace(/planes?\s+de\s+ahorro/gi, coincidencia =>
            /^planes/i.test(coincidencia)
                ? 'Financiamientos de Fábrica'
                : 'Financiamiento de Fábrica'
        );
}


// ============================================================
// MANYCHAT V5 - MOTOR ÚNICO + RESPUESTA DIRECTA
// ============================================================
//
// /manychat se conserva para rollback y diagnóstico.
// /manychat-dynamic es la ruta recomendada: ManyChat recibe el mensaje
// dinámico directamente del servidor y NO depende de martin_respuesta.
// Así eliminamos el punto de carrera del Custom User Field.
// ============================================================

async function procesarEntradaManyChat(body = {}) {
    const message =
        body.message ??
        body.mensaje ??
        body.text ??
        body.lastTextInput ??
        body.last_input_text ??
        '';

    const userId =
        body.userId ??
        body.user_id ??
        body.contactId ??
        body.contact_id ??
        '';

    const telefonoRecibido =
        body.telefono ??
        body.phone ??
        body.wa_id ??
        body.whatsappId ??
        body.whatsapp_id ??
        '';

    const name =
        body.name ??
        body.nombre ??
        body.firstName ??
        body.first_name ??
        '';

    const mensaje = String(message || '').trim();
    const telefono = normalizarTelefono(telefonoRecibido);
    const identificadorManyChat = String(userId || '').trim();
    const identificador = telefono || identificadorManyChat;

    if (!mensaje) {
        const error = new Error('Falta el mensaje del cliente');
        error.statusCode = 400;
        throw error;
    }

    if (!identificador) {
        const error = new Error('Falta un identificador estable del contacto');
        error.statusCode = 400;
        throw error;
    }

    const requestId = `${Date.now().toString(36)}-${(++secuenciaSolicitudes).toString(36)}`;

    const inicioRecepcion = Date.now();
    return ejecutarEnColaContacto(
        identificador,
        async () => {
            const esperaCola = Date.now() - inicioRecepcion;
            console.log(`⏱️ [${requestId}] espera cola: ${esperaCola} ms`);
            const inicioSolicitud = Date.now();
            const marcarTiempo = (etapa) => {
                console.log(`⏱️ [${requestId}] ${etapa}: ${Date.now() - inicioSolicitud} ms`);
            };

            console.log(
                `📥 [${requestId}] ManyChat entrante de ${identificador} (MC ${identificadorManyChat || 'sin ID'}): ${mensaje}`
            );

            // No esperamos artificialmente antes de responder. El webhook de Meta
            // actualiza IA/HUMANO/ESPERA de forma independiente cuando llega un echo.
            // ManyChat tiene un presupuesto corto para la Solicitud externa, por eso
            // cada milisegundo del camino crítico debe corresponder a trabajo necesario.
            const clienteManyChat = getCliente(identificador);

            if (telefono) {
                const inicioMemoria = Date.now();
                await cargarMemoriaPersistente(telefono, clienteManyChat);
                console.log(`⏱️ [${requestId}] memoria: ${Date.now() - inicioMemoria} ms`);
            }

            marcarTiempo('estado listo');

            const modoActual =
                telefono
                    ? getModoAtencion(telefono)
                    : 'IA';

            if (
                telefono &&
                (modoActual === 'HUMANO' || modoActual === 'ESPERA')
            ) {
                registrarHistorialHumano(telefono, 'cliente', mensaje);

                // IMPORTANTE: un mensaje del cliente NO reinicia el reloj.
                // Martín seguirá callado hasta que se cumplan 30 minutos
                // desde el último mensaje enviado por el asesor.

                // No bloqueamos la respuesta al cliente por una escritura de Sheets.
                Promise.resolve()
                    .then(() => guardarMemoriaPersistente(
                        telefono,
                        clienteManyChat,
                        { resumenIntervencionHumana: resumenHumanoPersistente(telefono) }
                    ))
                    .catch(error => {
                        console.error(`⚠️ [${requestId}] Error guardando memoria humana:`, error.message);
                    });

                console.log(`🛑 [${requestId}] Respuesta suprimida: modo ${modoActual}`);

                return {
                    ok: true,
                    requestId,
                    modo: modoActual,
                    responder: false,
                    reply: ''
                };
            }

            if (telefono) {
                volcarHistorialHumanoEnCliente(telefono, clienteManyChat);
            }

            if (name) {
                clienteManyChat.nombre = String(name).trim();
            }

            const inicioProcesamiento = Date.now();
            const contexto = { requestId, catalogo: null, reutilizaciones: 0 };
            const replyCrudo = await contextoCatalogo.run(
                contexto,
                () => procesarMensaje(mensaje, identificador)
            );
            console.log(`♻️ [${requestId}] consultas de catálogo evitadas: ${contexto.reutilizaciones}`);
            const reply = aproximarImportes(aplicarLenguajeComercialMartin(replyCrudo));
            console.log(`⏱️ [${requestId}] procesamiento: ${Date.now() - inicioProcesamiento} ms`);

            // Protección de carrera: un asesor puede tomar la conversación
            // mientras Qwen/Sheets preparan la respuesta. No enviar una
            // respuesta IA si el modo cambió durante ese procesamiento.
            const modoAntesDeEntregar = telefono
                ? getModoAtencion(telefono)
                : 'IA';

            if (modoAntesDeEntregar === 'HUMANO' || modoAntesDeEntregar === 'ESPERA') {
                console.log(`🛑 [${requestId}] Respuesta IA suprimida: modo cambió a ${modoAntesDeEntregar} durante el procesamiento`);
                marcarTiempo('respuesta suprimida');
                return {
                    ok: true,
                    requestId,
                    modo: modoAntesDeEntregar,
                    responder: false,
                    reply: ''
                };
            }

            console.log(`📤 [${requestId}] Respuesta Martin: ${reply}`);
            marcarTiempo('respuesta lista');
            console.log(`⏱️ [${requestId}] total desde recepción: ${Date.now() - inicioRecepcion} ms`);

            // Persistencia asíncrona: nunca retrasa la respuesta de ManyChat.
            Promise.resolve()
                .then(async () => {
                    await sincronizarLeadWhatsApp(
                        telefono || identificador,
                        name,
                        getCliente(identificador)
                    );

                    if (telefono) {
                        await guardarMemoriaPersistente(
                            telefono,
                            getCliente(identificador),
                            { nombre: name, ultimaIntencion: mensaje }
                        );
                    }
                })
                .catch(error => {
                    console.error(`⚠️ [${requestId}] Error de persistencia:`, error.message);
                });

            return {
                ok: true,
                requestId,
                modo: 'IA',
                responder: true,
                reply
            };
        }
    );
}


// Ruta anterior: queda disponible como rollback/diagnóstico.
app.post(
    '/manychat',
    async (req, res) => {
        try {
            const resultado = await procesarEntradaManyChat(req.body || {});

            res.set({
                'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
                'Pragma': 'no-cache',
                'Expires': '0'
            });

            console.log(`📦 [${resultado.requestId}] JSON preparado para responder a ManyChat`);

            return res.json({
                ok: resultado.ok,
                requestId: resultado.requestId,
                modo: resultado.modo,
                responder: resultado.responder,
                reply: resultado.reply,
                respuesta: resultado.reply,

                // Compatibilidad con los JSON Path configurados actualmente
                // en ManyChat: $.RESPUESTA -> MARTIN_RESPUESTA
                // y $.MODO -> MARTIN_MODO. JSON Path distingue mayúsculas.
                RESPUESTA: resultado.reply,
                MODO: resultado.modo
            });
        } catch (error) {
            console.error('❌ Error procesando /manychat:', error);
            return res
                .status(error.statusCode || 500)
                .json({ ok: false, error: error.message || 'Error procesando mensaje' });
        }
    }
);


// Ruta recomendada V5: Dynamic Block de ManyChat.
// La respuesta se convierte directamente en el mensaje de WhatsApp.
// No usa martin_respuesta ni martin_modo para transportar el texto.
app.post(
    '/manychat-dynamic',
    async (req, res) => {
        try {
            const resultado = await procesarEntradaManyChat(req.body || {});

            res.set({
                'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
                'Pragma': 'no-cache',
                'Expires': '0',
                'X-Martin-Request-Id': resultado.requestId
            });

            if (!resultado.responder) {
                // Dynamic Block sin mensajes: no se envía nada al cliente mientras
                // el chat está en HUMANO/ESPERA.
                return res.json({
                    version: 'v2',
                    content: {
                        type: 'whatsapp',
                        messages: [],
                        actions: []
                    }
                });
            }

            return res.json({
                version: 'v2',
                content: {
                    type: 'whatsapp',
                    messages: [
                        {
                            type: 'text',
                            text: resultado.reply
                        }
                    ],
                    actions: []
                }
            });
        } catch (error) {
            console.error('❌ Error procesando /manychat-dynamic:', error);
            return res
                .status(error.statusCode || 500)
                .json({ ok: false, error: error.message || 'Error procesando mensaje' });
        }
    }
);


// ============================================================
// CONTROL INTERNO IA / HUMANO
// ============================================================
//
// Endpoint preparado para una futura acción interna de ManyChat
// o panel de control. No se usa desde el chat del cliente.
//
// Requiere MARTIN_CONTROL_TOKEN en Render.
// POST /control/modo
// Header: x-martin-control-token
// Body: { "telefono": "549...", "modo": "IA" | "HUMANO" }
// ============================================================

app.post(
    '/control/modo',
    (req, res) => {

        const tokenEsperado =
            process.env.MARTIN_CONTROL_TOKEN;

        const tokenRecibido =
            req.headers[
                'x-martin-control-token'
            ];

        if (
            !tokenEsperado ||
            tokenRecibido !== tokenEsperado
        ) {

            return res
                .status(403)
                .json({
                    ok: false,
                    error: 'No autorizado'
                });
        }

        const telefono =
            normalizarTelefono(
                req.body?.telefono
            );

        const modo =
            String(
                req.body?.modo || ''
            ).toUpperCase();

        if (
            !telefono ||
            !['IA', 'HUMANO', 'ESPERA'].includes(modo)
        ) {

            return res
                .status(400)
                .json({
                    ok: false,
                    error: 'telefono y modo (IA/HUMANO/ESPERA) son obligatorios'
                });
        }

        setModoAtencion(
            telefono,
            modo
        );

        return res.json({
            ok: true,
            telefono,
            modo
        });
    }
);


// ============================================================
// 13. ENDPOINT CHAT
// ============================================================

app.post(
    '/chat',
    async (req, res) => {

        const {
            message,
            userId
        } = req.body;


        try {

            const reply =
                await procesarMensaje(
                    message,
                    userId || 'web_user'
                );


            res.json({
                reply
            });


        } catch (error) {

            console.error(
                '❌ Error procesando mensaje:',
                error
            );


            res.status(500).json({
                error:
                    'Error procesando mensaje'
            });
        }
    }
);


// ============================================================
// 14. HEALTH
// ============================================================

app.get(
    '/health',
    (req, res) => {

        res.json({

            ok: true,

            seller:
                seller.nombre,

            empresa:
                seller.empresa,

            sheets:
                process.env.USE_GOOGLE_SHEETS === 'true'
                    ? 'habilitado'
                    : 'pendiente',

            timestamp:
                new Date().toISOString()
        });
    }
);


// ============================================================
// 15. START
// ============================================================

const PORT =
    process.env.PORT || 3000;


app.listen(
    PORT,
    () => {

        console.log(
            '🚀 MARTIN IA SELLER - V4.4 AJUSTES FINALES + MEMORIA'
        );

        console.log(
            `👤 Seller: ${seller.nombre}`
        );

        console.log(
            `🏢 Empresa: ${seller.empresa}`
        );

        console.log(
            `📂 Puerto: ${PORT}`
        );

        console.log(
            `🧠 IA: Groq / ${GROQ_MODEL}`
        );

        console.log(
            `📊 Google Sheets: ${
                process.env.USE_GOOGLE_SHEETS === 'true'
                    ? 'HABILITADO'
                    : 'PENDIENTE - usando campaigns.json'
            }`
        );
    }
);