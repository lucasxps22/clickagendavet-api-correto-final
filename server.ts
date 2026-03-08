// ============================================================
// ClickAgendaVet — API Completa (arquivo único)
// ============================================================
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import cors from '@fastify/cors'
import jwt from '@fastify/jwt'
import { createClient } from '@supabase/supabase-js'
import { Resend } from 'resend'
import { addMinutes, eachMinuteOfInterval, format, parseISO, startOfDay, endOfDay } from 'date-fns'

// ── Clientes Supabase ─────────────────────────────────────────
const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_ANON_KEY!
)
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// ── Resend (email) ────────────────────────────────────────────
const resend = new Resend(process.env.RESEND_API_KEY!)

// ── Servidor Fastify ──────────────────────────────────────────
const server = Fastify({ logger: true })

await server.register(cors, {
  origin: process.env.FRONTEND_URL || '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
})

await server.register(jwt, {
  secret: process.env.SUPABASE_JWT_SECRET!,
})

// ── Auth Hook ─────────────────────────────────────────────────
async function requireVetAuth(req: FastifyRequest, reply: FastifyReply) {
  try {
    await req.jwtVerify()
  } catch {
    reply.code(401).send({ error: 'Token inválido ou expirado' })
  }
}

// ── HEALTH CHECK ──────────────────────────────────────────────
server.get('/health', async () => ({ status: 'ok', ts: new Date().toISOString() }))

// ============================================================
// ROTAS PÚBLICAS (sem autenticação)
// ============================================================

// GET /vets/:slug — Perfil público do veterinário
server.get<{ Params: { slug: string } }>('/vets/:slug', async (req, reply) => {
  const { slug } = req.params

  const { data: vet, error } = await supabase
    .from('vets')
    .select('name, crmv, specialty, bio, avatar_url, slug, accepts_home_visits, slot_duration')
    .eq('slug', slug)
    .eq('is_active', true)
    .single()

  if (error || !vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })
  return vet
})

// GET /vets/:slug/slots?date=YYYY-MM-DD — Horários disponíveis
server.get<{
  Params: { slug: string }
  Querystring: { date: string }
}>('/vets/:slug/slots', async (req, reply) => {
  const { slug } = req.params
  const { date } = req.query

  if (!date) return reply.code(400).send({ error: 'Parâmetro date é obrigatório' })

  const { data: vet } = await supabase
    .from('vets')
    .select('id, slot_duration, buffer_minutes')
    .eq('slug', slug)
    .single()

  if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })

  const dayDate = parseISO(date)
  const dayOfWeek = dayDate.getDay()
  const slotDuration = parseInt(vet.slot_duration) || 45
  const bufferMinutes = vet.buffer_minutes || 0
  const totalSlotMinutes = slotDuration + bufferMinutes

  const { data: avail } = await supabase
    .from('vet_availability')
    .select('start_time, end_time')
    .eq('vet_id', vet.id)
    .eq('day_of_week', dayOfWeek)
    .eq('is_active', true)
    .single()

  if (!avail) return { slots: [] }

  const [startH, startM] = avail.start_time.split(':').map(Number)
  const [endH, endM] = avail.end_time.split(':').map(Number)
  const dayStart = new Date(dayDate); dayStart.setHours(startH, startM, 0, 0)
  const dayEnd = new Date(dayDate); dayEnd.setHours(endH, endM, 0, 0)

  const allSlots: Date[] = eachMinuteOfInterval(
    { start: dayStart, end: new Date(dayEnd.getTime() - totalSlotMinutes * 60000) },
    { step: totalSlotMinutes }
  )

  const { data: booked } = await supabase
    .from('appointments')
    .select('scheduled_at, ends_at')
    .eq('vet_id', vet.id)
    .gte('scheduled_at', startOfDay(dayDate).toISOString())
    .lte('scheduled_at', endOfDay(dayDate).toISOString())
    .in('status', ['pendente', 'confirmado'])

  const { data: blocks } = await supabase
    .from('vet_blocks')
    .select('start_at, end_at')
    .eq('vet_id', vet.id)
    .lte('start_at', endOfDay(dayDate).toISOString())
    .gte('end_at', startOfDay(dayDate).toISOString())

  const freeSlots = allSlots.filter(slot => {
    const slotEnd = new Date(slot.getTime() + slotDuration * 60000)
    const isBooked = (booked || []).some(b =>
      new Date(b.scheduled_at) < slotEnd && new Date(b.ends_at) > slot
    )
    const isBlocked = (blocks || []).some(b =>
      new Date(b.start_at) < slotEnd && new Date(b.end_at) > slot
    )
    const isPast = slot < new Date()
    return !isBooked && !isBlocked && !isPast
  })

  return {
    slots: freeSlots.map(s => ({
      time: format(s, 'HH:mm'),
      datetime: s.toISOString(),
    }))
  }
})

// POST /appointments — Tutor cria agendamento
interface BookingBody {
  vet_slug: string
  type: 'consultorio' | 'domicilio'
  scheduled_at: string
  tutor_name: string
  tutor_email: string
  tutor_phone?: string
  tutor_address?: string
  pet_name: string
  pet_species: string
  pet_breed?: string
  reason?: string
}

server.post<{ Body: BookingBody }>('/appointments', async (req, reply) => {
  const body = req.body

  // 1. Busca o vet
  const { data: vet } = await supabaseAdmin
    .from('vets')
    .select('id, name, slot_duration')
    .eq('slug', body.vet_slug)
    .single()

  if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })

  // 2. Upsert tutor
  const { data: tutor } = await supabaseAdmin
    .from('tutors')
    .upsert({ name: body.tutor_name, email: body.tutor_email, phone: body.tutor_phone, address: body.tutor_address }, { onConflict: 'email' })
    .select()
    .single()

  if (!tutor) return reply.code(500).send({ error: 'Erro ao salvar dados do tutor' })

  // 3. Cria pet
  const { data: pet } = await supabaseAdmin
    .from('pets')
    .insert({ tutor_id: tutor.id, name: body.pet_name, species: body.pet_species, breed: body.pet_breed })
    .select()
    .single()

  if (!pet) return reply.code(500).send({ error: 'Erro ao salvar dados do pet' })

  // 4. Cria agendamento
  const scheduledAt = parseISO(body.scheduled_at)
  const endsAt = addMinutes(scheduledAt, parseInt(vet.slot_duration) || 45)

  const { data: appt, error } = await supabaseAdmin
    .from('appointments')
    .insert({
      vet_id: vet.id,
      tutor_id: tutor.id,
      pet_id: pet.id,
      type: body.type,
      scheduled_at: scheduledAt.toISOString(),
      ends_at: endsAt.toISOString(),
      reason: body.reason,
      visit_address: body.tutor_address,
    })
    .select()
    .single()

  if (error) return reply.code(500).send({ error: 'Erro ao criar agendamento' })

  // 5. Email de confirmação em background
  sendConfirmationEmail({
    tutorEmail: body.tutor_email,
    tutorName: body.tutor_name,
    vetName: vet.name,
    petName: body.pet_name,
    scheduledAt,
    type: body.type,
    address: body.tutor_address,
  }).catch(console.error)

  return reply.code(201).send({
    id: appt!.id,
    scheduled_at: appt!.scheduled_at,
    message: 'Agendamento confirmado! Você receberá um email de confirmação.',
  })
})

// ============================================================
// ROTAS PROTEGIDAS (veterinário autenticado)
// ============================================================

// GET /vet/appointments/today
server.get('/vet/appointments/today', { preHandler: requireVetAuth }, async (req: any, reply) => {
  const { data: vet } = await supabase
    .from('vets')
    .select('id, name, slug, phone_whatsapp')
    .eq('auth_user_id', req.user.sub)
    .single()

  if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })

  const today = new Date()
  const { data: appointments } = await supabase
    .from('appointments')
    .select(`id, scheduled_at, ends_at, type, status, reason, visit_address,
      tutor:tutors ( name, phone, email, address ),
      pet:pets ( name, species, breed )`)
    .eq('vet_id', vet.id)
    .gte('scheduled_at', startOfDay(today).toISOString())
    .lte('scheduled_at', endOfDay(today).toISOString())
    .in('status', ['pendente', 'confirmado'])
    .order('scheduled_at', { ascending: true })

  return { vet, date: today.toISOString().split('T')[0], appointments: appointments || [] }
})

// GET /vet/availability
server.get('/vet/availability', { preHandler: requireVetAuth }, async (req: any, reply) => {
  const { data: vet } = await supabaseAdmin.from('vets').select('id').eq('auth_user_id', req.user.sub).single()
  if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })
  const { data } = await supabaseAdmin.from('vet_availability').select('*').eq('vet_id', vet.id).order('day_of_week')
  return data || []
})

// PUT /vet/availability
server.put<{ Body: { day_of_week: number; start_time: string; end_time: string; is_active: boolean } }>(
  '/vet/availability', { preHandler: requireVetAuth }, async (req: any, reply) => {
    const { data: vet } = await supabaseAdmin.from('vets').select('id').eq('auth_user_id', req.user.sub).single()
    if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })
    const { day_of_week, start_time, end_time, is_active } = req.body
    const { data, error } = await supabaseAdmin
      .from('vet_availability')
      .upsert({ vet_id: vet.id, day_of_week, start_time, end_time, is_active }, { onConflict: 'vet_id,day_of_week' })
      .select().single()
    if (error) return reply.code(500).send({ error: error.message })
    return data
  }
)

// GET /vet/blocks
server.get('/vet/blocks', { preHandler: requireVetAuth }, async (req: any, reply) => {
  const { data: vet } = await supabaseAdmin.from('vets').select('id').eq('auth_user_id', req.user.sub).single()
  if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })
  const { data } = await supabaseAdmin.from('vet_blocks').select('*').eq('vet_id', vet.id).order('start_at')
  return data || []
})

// POST /vet/blocks
server.post<{ Body: { start_at: string; end_at: string; reason?: string } }>(
  '/vet/blocks', { preHandler: requireVetAuth }, async (req: any, reply) => {
    const { data: vet } = await supabaseAdmin.from('vets').select('id').eq('auth_user_id', req.user.sub).single()
    if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })
    const { start_at, end_at, reason } = req.body
    const { data, error } = await supabaseAdmin
      .from('vet_blocks')
      .insert({ vet_id: vet.id, start_at, end_at, reason })
      .select().single()
    if (error) return reply.code(500).send({ error: error.message })
    return reply.code(201).send(data)
  }
)

// DELETE /vet/blocks/:id
server.delete<{ Params: { id: string } }>(
  '/vet/blocks/:id', { preHandler: requireVetAuth }, async (req: any, reply) => {
    const { data: vet } = await supabaseAdmin.from('vets').select('id').eq('auth_user_id', req.user.sub).single()
    if (!vet) return reply.code(404).send({ error: 'Veterinário não encontrado' })
    await supabaseAdmin.from('vet_blocks').delete().eq('id', req.params.id).eq('vet_id', vet.id)
    return reply.code(204).send()
  }
)

// PATCH /appointments/:id/complete
server.patch<{ Params: { id: string } }>(
  '/appointments/:id/complete', { preHandler: requireVetAuth }, async (req: any, reply) => {
    const { error } = await supabaseAdmin
      .from('appointments')
      .update({ status: 'realizado' })
      .eq('id', req.params.id)
    if (error) return reply.code(500).send({ error: error.message })
    return { success: true }
  }
)

// PATCH /appointments/:id/cancel
server.patch<{ Params: { id: string }; Body: { reason?: string } }>(
  '/appointments/:id/cancel', { preHandler: requireVetAuth }, async (req: any, reply) => {
    const { error } = await supabaseAdmin
      .from('appointments')
      .update({ status: 'cancelado', cancelled_at: new Date().toISOString(), cancel_reason: req.body?.reason })
      .eq('id', req.params.id)
    if (error) return reply.code(500).send({ error: error.message })
    return { success: true }
  }
)

// ============================================================
// EMAIL DE CONFIRMAÇÃO
// ============================================================
interface ConfirmationData {
  tutorEmail: string
  tutorName: string
  vetName: string
  petName: string
  scheduledAt: Date
  type: 'consultorio' | 'domicilio'
  address?: string
}

async function sendConfirmationEmail(data: ConfirmationData) {
  const dateStr = data.scheduledAt.toLocaleString('pt-BR', {
    weekday: 'long', day: '2-digit', month: 'long', hour: '2-digit', minute: '2-digit'
  })
  const locationLine = data.type === 'domicilio'
    ? `📍 Em domicílio: ${data.address}`
    : `🏥 No consultório`

  const gcalStart = data.scheduledAt.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const gcalEnd = addMinutes(data.scheduledAt, 45).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const gcalUrl = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent('Consulta Vet — ' + data.petName)}&dates=${gcalStart}/${gcalEnd}&details=${encodeURIComponent('Consulta com ' + data.vetName)}`

  await resend.emails.send({
    from: 'ClickAgendaVet <onboarding@resend.dev>',
    to: data.tutorEmail,
    subject: `✅ Agendamento confirmado — ${data.petName} com ${data.vetName}`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto">
        <h2 style="color:#1a5c3a">Olá, ${data.tutorName}! 🐾</h2>
        <p>Seu agendamento foi confirmado com sucesso.</p>
        <hr>
        <p><strong>Pet:</strong> ${data.petName}</p>
        <p><strong>Veterinário:</strong> ${data.vetName}</p>
        <p><strong>Data e hora:</strong> ${dateStr}</p>
        <p>${locationLine}</p>
        <hr>
        <a href="${gcalUrl}" style="background:#1a5c3a;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block;margin-top:8px">
          📅 Adicionar ao Google Calendar
        </a>
        <p style="color:#888;font-size:12px;margin-top:24px">Precisa cancelar? Responda este email.</p>
      </div>
    `,
  })
}

// ============================================================
// INICIA SERVIDOR
// ============================================================
const port = Number(process.env.PORT) || 3001
await server.listen({ port, host: '0.0.0.0' })
console.log(`🐾 ClickAgendaVet API rodando na porta ${port}`)
