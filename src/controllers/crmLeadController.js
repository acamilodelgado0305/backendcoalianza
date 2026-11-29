import crypto from 'crypto';
import prisma from '../prisma.js';
import { sendLeadEvent, estadoToEventName, getClientMeta, normalizarServicio } from '../services/metaConversions.js';
import { procesarRecordatoriosPago } from '../services/recordatorioPago.js';
import { buildFiltroFechas } from '../utils/dateRange.js';

// Estados y orígenes válidos (mismos valores que usa el frontend)
const ESTADOS_VALIDOS = ['NUEVO', 'CONTACTADO', 'CALIFICADO', 'PROPUESTA', 'GANADO', 'PERDIDO'];
const ORIGENES_VALIDOS = ['WHATSAPP', 'FACEBOOK', 'INSTAGRAM', 'REFERIDO', 'WEB', 'LLAMADA', 'OTRO'];

// ==========================================
// 1. CREAR LEAD (CREATE)
// ==========================================
export const createLead = async (req, res) => {
    try {
        const {
            nombre, empresa, tipo_documento, numero_documento, email, telefono,
            origen, estado, valor_estimado, notas, persona_id, servicio,
            fbc, fbp, event_id, lead_id,
        } = req.body;

        const usuarioId  = req.user?.id;
        const businessId = req.user?.bid;

        if (!usuarioId)  return res.status(401).json({ message: "Usuario no autenticado" });
        if (!businessId) return res.status(401).json({ message: "No se pudo determinar el negocio activo" });
        if (!nombre)     return res.status(400).json({ message: "El nombre es obligatorio" });

        const estadoFinal = ESTADOS_VALIDOS.includes(estado) ? estado : 'NUEVO';
        // Slug del curso por el que entró (marca los eventos de Meta). Si no se
        // reconoce se guarda null antes que un valor que ninguna campaña captura.
        const servicioFinal = normalizarServicio(servicio);

        const lead = await prisma.crm_leads.create({
            data: {
                nombre,
                empresa:          empresa  || null,
                tipo_documento:   tipo_documento   || null,
                numero_documento: numero_documento || null,
                email:            email    || null,
                telefono:         telefono || null,
                origen:           ORIGENES_VALIDOS.includes(origen) ? origen : 'OTRO',
                estado:           estadoFinal,
                valor_estimado:   valor_estimado != null ? Number(valor_estimado) : 0,
                notas:            notas || null,
                persona_id:       persona_id ? Number(persona_id) : null,
                servicio:         servicioFinal,
                fbc:              fbc || null,
                fbp:              fbp || null,
                usuario:          usuarioId,
                business_id:      businessId,
            },
        });

        // Meta Conversions API: solo se reportan NUEVO (Lead) y GANADO (Purchase).
        // Las etapas intermedias devuelven null en estadoToEventName y no se envían.
        await sendLeadEvent({
            lead,
            eventName: estadoToEventName(estadoFinal),
            servicio:  servicioFinal,
            eventId:   event_id,
            leadId:    lead_id,
            ...getClientMeta(req),
        });

        return res.status(201).json({ success: true, message: "Lead creado exitosamente", data: lead });
    } catch (error) {
        console.error("Error creando lead:", error);
        return res.status(500).json({ message: "Error interno", error: error.message });
    }
};

// ==========================================
// 1.b CREAR LEAD DESDE FORMULARIO PÚBLICO (SIN TOKEN)
// ==========================================
// El negocio se identifica con business_id enviado en el payload.
export const createLeadPublico = async (req, res) => {
    try {
        const {
            business_id, nombre, empresa, tipo_documento, numero_documento,
            email, telefono, origen, valor_estimado, notas, servicio,
            fbc, fbp, event_id, lead_id,
        } = req.body;

        const businessId = Number(business_id);
        if (!businessId) return res.status(400).json({ message: "Falta business_id" });
        if (!nombre)     return res.status(400).json({ message: "El nombre es obligatorio" });

        // Cada landing manda su propio slug ('manipulacion-alimentos', 'auxiliar-bodega').
        // Es lo que después separa las conversiones personalizadas en Ads Manager.
        const servicioFinal = normalizarServicio(servicio);

        const lead = await prisma.crm_leads.create({
            data: {
                nombre,
                empresa:          empresa  || null,
                tipo_documento:   tipo_documento   || null,
                numero_documento: numero_documento || null,
                email:            email    || null,
                telefono:         telefono || null,
                origen:           ORIGENES_VALIDOS.includes(origen) ? origen : 'WEB',
                estado:           'NUEVO', // todo lead público entra como nuevo
                valor_estimado:   valor_estimado != null ? Number(valor_estimado) : 0,
                notas:            notas || null,
                servicio:         servicioFinal,
                fbc:              fbc || null,
                fbp:              fbp || null,
                usuario:          null,    // no hay usuario autenticado
                business_id:      businessId,
            },
        });

        // Meta Conversions API: evento 'Lead' server-side (la entrada al embudo).
        // event_id se comparte con el Pixel del navegador para deduplicar.
        await sendLeadEvent({
            lead,
            eventName: estadoToEventName('NUEVO'), // 'Lead'
            servicio:  servicioFinal,
            eventId:   event_id,
            leadId:    lead_id,
            fbc,
            fbp,
            ...getClientMeta(req),
        });

        return res.status(201).json({ success: true, message: "¡Gracias! Tus datos fueron registrados.", data: { id: lead.id } });
    } catch (error) {
        console.error("Error creando lead público:", error);
        return res.status(500).json({ message: "Error interno", error: error.message });
    }
};

// ==========================================
// 1.c ACTUALIZAR LEAD DESDE ZONA PÚBLICA (SIN TOKEN)
// ==========================================
// El negocio se identifica con business_id en el body (igual que createLeadPublico).
// Caso típico: avanzar el lead en el embudo (p. ej. estado -> 'PROPUESTA') sin sesión.
export const updateLeadPublico = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            business_id, nombre, empresa, tipo_documento, numero_documento,
            email, telefono, origen, estado, valor_estimado, notas, servicio,
        } = req.body;

        const businessId = Number(business_id);
        if (!businessId) return res.status(400).json({ message: "Falta business_id" });

        // El lead debe existir Y pertenecer a ese negocio (evita editar leads de otro business)
        const existe = await prisma.crm_leads.findFirst({
            where: { id: Number(id), business_id: businessId },
            select: { id: true, estado: true },
        });
        if (!existe) return res.status(404).json({ message: "Lead no encontrado" });

        if (estado !== undefined && !ESTADOS_VALIDOS.includes(estado)) {
            return res.status(400).json({ message: "Estado inválido" });
        }
        if (origen !== undefined && !ORIGENES_VALIDOS.includes(origen)) {
            return res.status(400).json({ message: "Origen inválido" });
        }

        const lead = await prisma.crm_leads.update({
            where: { id: Number(id) },
            data: {
                ...(nombre           !== undefined && { nombre }),
                ...(empresa          !== undefined && { empresa: empresa || null }),
                ...(tipo_documento   !== undefined && { tipo_documento: tipo_documento || null }),
                ...(numero_documento !== undefined && { numero_documento: numero_documento || null }),
                ...(email            !== undefined && { email: email || null }),
                ...(telefono         !== undefined && { telefono: telefono || null }),
                ...(origen           !== undefined && { origen }),
                ...(estado           !== undefined && { estado }),
                ...(valor_estimado   !== undefined && { valor_estimado: Number(valor_estimado) || 0 }),
                ...(notas            !== undefined && { notas: notas || null }),
                ...(servicio         !== undefined && { servicio: normalizarServicio(servicio) }),
                updated_at: new Date(),
            },
        });

        // Meta Conversions API: solo cuando el estado cambia, y de esos solo NUEVO
        // y GANADO llegan a mandarse (los demás devuelven null y se descartan).
        if (estado !== undefined && estado !== existe.estado) {
            await sendLeadEvent({
                lead, // trae fbc/fbp guardados en la creación
                eventName: estadoToEventName(estado),
                eventId:   req.body.event_id,
                ...getClientMeta(req),
            });
        }

        return res.status(200).json({ success: true, message: "Lead actualizado", data: lead });
    } catch (error) {
        console.error("Error actualizando lead público:", error);
        return res.status(500).json({ message: "Error al actualizar" });
    }
};

// ==========================================
// 2. LISTAR / BUSCAR LEADS (READ)
// ==========================================
export const getLeads = async (req, res) => {
    try {
        const businessId = req.user?.bid;
        if (!businessId) return res.status(401).json({ message: "No se pudo determinar el negocio activo" });

        const { q, estado, origen } = req.query;
        const rangoFechas = buildFiltroFechas(req.query);

        const where = {
            business_id: businessId,
            ...(estado && { estado }),
            ...(origen && { origen }),
            ...(rangoFechas && { created_at: rangoFechas }),
            ...(q && {
                OR: [
                    { nombre:   { contains: q, mode: 'insensitive' } },
                    { empresa:  { contains: q, mode: 'insensitive' } },
                    { email:    { contains: q, mode: 'insensitive' } },
                    { telefono: { contains: q, mode: 'insensitive' } },
                    { numero_documento: { contains: q, mode: 'insensitive' } },
                ],
            }),
        };

        const leads = await prisma.crm_leads.findMany({
            where,
            orderBy: { created_at: 'desc' },
        });

        return res.status(200).json(leads);
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ message: error.message });
        console.error("Error en getLeads:", error.message);
        return res.status(500).json({ message: "Error interno al obtener los leads" });
    }
};

// ==========================================
// 3. OBTENER UN LEAD POR ID
// ==========================================
export const getLeadById = async (req, res) => {
    try {
        const { id } = req.params;
        const businessId = req.user?.bid;

        const lead = await prisma.crm_leads.findFirst({
            where: { id: Number(id), business_id: businessId },
        });

        if (!lead) return res.status(404).json({ message: "Lead no encontrado" });
        return res.status(200).json(lead);
    } catch (error) {
        return res.status(500).json({ message: "Error obteniendo el lead" });
    }
};

// ==========================================
// 4. ESTADÍSTICAS DEL EMBUDO
// ==========================================
export const getLeadStats = async (req, res) => {
    try {
        const businessId = req.user?.bid;
        if (!businessId) return res.status(401).json({ message: "No se pudo determinar el negocio activo" });

        const rangoFechas = buildFiltroFechas(req.query);

        const where = {
            business_id: businessId,
            ...(rangoFechas && { created_at: rangoFechas }),
        };

        const grupos = await prisma.crm_leads.groupBy({
            by: ['estado'],
            where,
            _count: { _all: true },
            _sum: { valor_estimado: true },
        });

        // Normalizar a un objeto por estado
        const porEstado = ESTADOS_VALIDOS.reduce((acc, e) => {
            const g = grupos.find(x => x.estado === e);
            acc[e] = {
                total: g?._count?._all || 0,
                valor: Number(g?._sum?.valor_estimado || 0),
            };
            return acc;
        }, {});

        const total = grupos.reduce((s, g) => s + (g._count?._all || 0), 0);
        const valorPipeline = grupos
            .filter(g => g.estado !== 'PERDIDO')
            .reduce((s, g) => s + Number(g._sum?.valor_estimado || 0), 0);

        return res.status(200).json({ total, valorPipeline, porEstado });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ message: error.message });
        console.error("Error en getLeadStats:", error);
        return res.status(500).json({ message: "Error al obtener estadísticas" });
    }
};

// ==========================================
// 5. ACTUALIZAR LEAD (UPDATE)
// ==========================================
export const updateLead = async (req, res) => {
    try {
        const { id } = req.params;
        const businessId = req.user?.bid;
        const {
            nombre, empresa, tipo_documento, numero_documento, email, telefono,
            origen, estado, valor_estimado, notas, persona_id, servicio,
        } = req.body;

        const existe = await prisma.crm_leads.findFirst({
            where: { id: Number(id), business_id: businessId },
            select: { id: true, estado: true },
        });
        if (!existe) return res.status(404).json({ message: "Lead no encontrado" });

        if (estado !== undefined && !ESTADOS_VALIDOS.includes(estado)) {
            return res.status(400).json({ message: "Estado inválido" });
        }
        if (origen !== undefined && !ORIGENES_VALIDOS.includes(origen)) {
            return res.status(400).json({ message: "Origen inválido" });
        }

        const lead = await prisma.crm_leads.update({
            where: { id: Number(id) },
            data: {
                ...(nombre           !== undefined && { nombre }),
                ...(empresa          !== undefined && { empresa: empresa || null }),
                ...(tipo_documento   !== undefined && { tipo_documento: tipo_documento || null }),
                ...(numero_documento !== undefined && { numero_documento: numero_documento || null }),
                ...(email            !== undefined && { email: email || null }),
                ...(telefono       !== undefined && { telefono: telefono || null }),
                ...(origen         !== undefined && { origen }),
                ...(estado         !== undefined && { estado }),
                ...(valor_estimado !== undefined && { valor_estimado: Number(valor_estimado) || 0 }),
                ...(notas          !== undefined && { notas: notas || null }),
                ...(persona_id     !== undefined && { persona_id: persona_id ? Number(persona_id) : null }),
                ...(servicio       !== undefined && { servicio: normalizarServicio(servicio) }),
                updated_at: new Date(),
            },
        });

        // Meta Conversions API: solo cuando el estado cambia, y de esos solo NUEVO
        // y GANADO llegan a mandarse (los demás devuelven null y se descartan).
        if (estado !== undefined && estado !== existe.estado) {
            await sendLeadEvent({
                lead, // trae fbc/fbp guardados en la creación
                eventName: estadoToEventName(estado),
                ...getClientMeta(req),
            });
        }

        return res.status(200).json({ success: true, message: "Lead actualizado", data: lead });
    } catch (error) {
        console.error("Error actualizando lead:", error);
        return res.status(500).json({ message: "Error al actualizar" });
    }
};

// ==========================================
// 6. ELIMINAR LEAD (DELETE)
// ==========================================
export const deleteLead = async (req, res) => {
    try {
        const { id } = req.params;
        const businessId = req.user?.bid;

        const existe = await prisma.crm_leads.findFirst({
            where: { id: Number(id), business_id: businessId },
            select: { id: true },
        });
        if (!existe) return res.status(404).json({ message: "Lead no encontrado" });

        await prisma.crm_leads.delete({ where: { id: Number(id) } });

        return res.status(200).json({ message: "Lead eliminado correctamente" });
    } catch (error) {
        console.error("Error eliminando lead:", error);
        return res.status(500).json({ message: "Error interno al eliminar" });
    }
};

// ==========================================
// 9. CORREO DE RECUPERACIÓN DEL PAGO (CRON)
// ==========================================
// POST /api/crm/leads/recordatorio-pago/procesar (Cloud Scheduler cada 5 min).
// Sin token de usuario: mismo secreto que el cron de Tareas (header x-cron-secret).
// ?dry=1 solo devuelve a quiénes les escribiría, sin marcar ni enviar nada.
export const procesarRecordatoriosPagoCron = async (req, res) => {
    const esperado = process.env.TAREAS_CRON_SECRET || '';
    const recibido = String(req.headers['x-cron-secret'] || '');
    const ok = esperado.length >= 16 && recibido.length === esperado.length
        && crypto.timingSafeEqual(Buffer.from(recibido), Buffer.from(esperado));
    if (!ok) return res.status(401).json({ message: 'No autorizado' });
    try {
        res.json(await procesarRecordatoriosPago({ dry: req.query.dry === '1' }));
    } catch (error) {
        console.error('[recordatorio-pago] procesar', error);
        res.status(500).json({ message: error.message });
    }
};
