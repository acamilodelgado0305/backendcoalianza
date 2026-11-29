// src/services/recordatorioPago.js
//
// Correo de recuperación del pago (CertiTec). En la landing, quien aprueba el
// examen y registra sus datos queda como lead NUEVO y ya está viendo la pantalla
// de pago; al tocar "Ir a pagar" (o pagar por WhatsApp) pasa a PROPUESTA, y cuando
// llega el pago, a GANADO. A los que siguen en NUEVO o PROPUESTA después de
// RECORDATORIO_PAGO_MINUTOS (30 por defecto) les llega UN correo con el link de
// pago de Wompi de su curso, para retomar sin repetir el examen ni los datos.
//
// Lo dispara Cloud Scheduler cada 5 min (POST /api/crm/leads/recordatorio-pago/procesar,
// header x-cron-secret). Con ?dry=1 solo dice a quiénes les escribiría.
// El correo lo arma y lo manda andesback (/api/enviar-recordatorio-pago), que es
// el servicio que tiene el SMTP; los dos comparten RECORDATORIOS_API_KEY.
//
// Idempotente: la fila se marca (recordatorio_pago_at) en el mismo UPDATE que la
// elige, así que dos crons a la vez nunca mandan el mismo correo dos veces. Si el
// envío falla no se reintenta (el motivo queda en recordatorio_pago_error): mejor
// un correo de menos que uno repetido.
import prisma from '../prisma.js';
import { Prisma } from '@prisma/client';

const BUSINESS_ID = 3; // CertiTec
const DOCS_API_URL = (process.env.DOCS_API_URL || 'https://clasit-backend-api-570877385695.us-central1.run.app').replace(/\/+$/, '');
const LOTE = 20;       // correos por corrida (el cron corre cada 5 min)

// El link, el valor y lo que se entrega deben coincidir con `nequiUrl`, `precio` y
// `entrega` de cada landing (servicios/*.html del repo de las landings). Un curso
// que no esté aquí no recibe recordatorio.
export const CURSOS = {
    'manipulacion-alimentos': {
        curso: 'Manipulación de Alimentos',
        entrega: 'tu certificado y tu carné',
        valor: 25000,
        link: 'https://checkout.nequi.wompi.co/l/8c4kg6',
    },
    'auxiliar-bodega': {
        curso: 'Auxiliar de Bodega y Logística',
        entrega: 'tu diploma y tu certificado',
        valor: 49900,
        link: 'https://checkout.wompi.co/l/Nsf0zx',
    },
    'atencion-cliente': {
        curso: 'Atención al Cliente',
        entrega: 'tu diploma y tu certificado',
        valor: 44900,
        link: 'https://checkout.wompi.co/l/i4NyQU',
    },
};
const SERVICIOS = Object.keys(CURSOS);

const minutosDeEspera = () => {
    const n = Number(process.env.RECORDATORIO_PAGO_MINUTOS);
    return Number.isInteger(n) && n >= 5 && n <= 720 ? n : 30;
};

// Documento sin puntos, espacios ni guiones (igual que normalizarDocumento en nequiController)
const doc = (col) => Prisma.sql`UPPER(regexp_replace(COALESCE(${Prisma.raw(col)}, ''), '[^0-9A-Za-z]', '', 'g'))`;

// Leads a los que les toca el correo. Además de la espera:
//  · solo las últimas 24 h (al encender el cron no se le escribe a todo el histórico)
//  · nadie que ya haya pagado ese curso con otro lead suyo (mismo documento o correo)
//  · nadie con un pago Nequi/Wompi registrado desde que se inscribió (aunque esté
//    en revisión: MONTO_DISTINTO, SIN_LEAD…)
//  · un solo correo por persona por semana, aunque tenga varios leads
export const condiciones = (minutos) => Prisma.sql`
        c.business_id = ${BUSINESS_ID}
    AND c.origen = 'WEB'
    AND c.estado IN ('NUEVO', 'PROPUESTA')
    AND c.recordatorio_pago_at IS NULL
    AND c.servicio = ANY(${SERVICIOS})
    AND c.email ~* '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$'
    AND c.created_at <= LOCALTIMESTAMP - make_interval(mins => ${minutos}::int)
    AND c.created_at >  LOCALTIMESTAMP - interval '24 hours'
    AND NOT EXISTS (
        SELECT 1 FROM crm_leads g
         WHERE g.business_id = c.business_id
           AND g.estado = 'GANADO'
           AND g.servicio = c.servicio
           AND g.created_at > LOCALTIMESTAMP - interval '30 days'
           AND (${doc('g.numero_documento')} = ${doc('c.numero_documento')}
                OR LOWER(TRIM(g.email)) = LOWER(TRIM(c.email))))
    AND NOT EXISTS (
        SELECT 1 FROM nequi_pagos p
         WHERE p.documento = ${doc('c.numero_documento')}
           AND p.created_at > c.created_at - interval '1 hour')
    AND NOT EXISTS (
        SELECT 1 FROM crm_leads r
         WHERE r.business_id = c.business_id
           AND r.recordatorio_pago_at > now() - interval '7 days'
           AND LOWER(TRIM(r.email)) = LOWER(TRIM(c.email)))`;

/** Solo consulta: a quiénes les escribiría ahora (sin datos personales). */
const candidatos = (minutos) => prisma.$queryRaw`
    SELECT c.id, c.estado, c.servicio,
           EXTRACT(EPOCH FROM (LOCALTIMESTAMP - c.created_at))::int / 60 AS minutos
      FROM crm_leads c
     WHERE ${condiciones(minutos)}
     ORDER BY c.created_at
     LIMIT ${LOTE}`;

/** Elige y marca en un solo paso los leads de esta corrida. */
const reclamar = (minutos) => prisma.$queryRaw`
    UPDATE crm_leads l
       SET recordatorio_pago_at = now()
     WHERE l.id IN (
           SELECT c.id
             FROM crm_leads c
            WHERE ${condiciones(minutos)}
            ORDER BY c.created_at
            LIMIT ${LOTE}
              FOR UPDATE OF c SKIP LOCKED)
 RETURNING l.id, l.nombre, l.tipo_documento, l.numero_documento, l.email, l.estado, l.servicio`;

const enviarCorreo = async (lead, apiKey) => {
    const curso = CURSOS[lead.servicio];
    const res = await fetch(`${DOCS_API_URL}/api/enviar-recordatorio-pago`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({
            email:           String(lead.email).trim(),
            nombre:          lead.nombre,
            tipoDocumento:   lead.tipo_documento,
            numeroDocumento: lead.numero_documento,
            estado:          lead.estado,
            ...curso,
        }),
        signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
        const detalle = (await res.text().catch(() => '')).slice(0, 200);
        throw new Error(`HTTP ${res.status}: ${detalle}`);
    }
};

const fechaCO = () => new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });

export const procesarRecordatoriosPago = async ({ dry = false } = {}) => {
    const minutos = minutosDeEspera();
    if (dry) {
        const filas = await candidatos(minutos);
        return { dry: true, minutos, candidatos: filas.length, leads: filas };
    }

    // Sin la clave andesback rechaza todo: no se marca ningún lead
    const apiKey = process.env.RECORDATORIOS_API_KEY || '';
    if (apiKey.length < 16) return { minutos, enviados: 0, omitido: 'Falta RECORDATORIOS_API_KEY' };

    const leads = await reclamar(minutos);
    const vistos = new Set();
    let enviados = 0;
    const fallidos = [];

    for (const lead of leads) {
        // Dos leads de la misma persona en la misma corrida: un solo correo
        const correo = String(lead.email).trim().toLowerCase();
        if (vistos.has(correo)) {
            await prisma.$executeRaw`UPDATE crm_leads SET recordatorio_pago_error = 'DUPLICADO: ya se le escribió por otro lead' WHERE id = ${lead.id}`;
            continue;
        }
        vistos.add(correo);

        try {
            await enviarCorreo(lead, apiKey);
            enviados++;
            // Queda a la vista en el CRM, en las notas del lead
            await prisma.$executeRaw`
                UPDATE crm_leads
                   SET notas = CONCAT_WS(' | ', NULLIF(notas, ''), ${`Correo de recuperación de pago enviado ${fechaCO()}`})
                 WHERE id = ${lead.id}`;
        } catch (error) {
            console.error(`[recordatorio-pago] lead ${lead.id}:`, error.message);
            fallidos.push(lead.id);
            await prisma.$executeRaw`UPDATE crm_leads SET recordatorio_pago_error = ${String(error.message).slice(0, 500)} WHERE id = ${lead.id}`;
        }
    }

    return { minutos, elegidos: leads.length, enviados, fallidos };
};
