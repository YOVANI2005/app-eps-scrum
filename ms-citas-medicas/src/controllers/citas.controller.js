const db = require('../config/db');
const { estaDisponible } = require('../utils/busquedaBinaria');
const { generarHorariosBase, minutosAHora, horaAMinutos } = require('../utils/horarios');
const { publicarEvento } = require('../utils/busEventos');
const { generarXlsx } = require('../utils/exportarExcel');

const ZONA_HORARIA = 'America/Bogota';

function fechaLocalColombia() {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const p = Object.fromEntries(partes.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function minutosLocalesColombia() {
  const partes = new Intl.DateTimeFormat('en-GB', {
    timeZone: ZONA_HORARIA, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const p = Object.fromEntries(partes.map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}

function fechaEsValida(fecha) {
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const d = new Date(`${fecha}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === fecha;
}

function esHorarioPasado(fecha, minutos) {
  const hoy = fechaLocalColombia();
  return fecha < hoy || (fecha === hoy && minutos <= minutosLocalesColombia());
}


// Valida la hora (HH:MM, dentro del horario de atención y no pasada) para una fecha ya validada.
// Devuelve { horaMinutos } si todo está bien, o { status, error } si algo falla.
function validarHora(fecha, hora, accion = 'agendar') {
  const horaMinutos = typeof hora === 'string' ? horaAMinutos(hora) : null;
  if (horaMinutos === null || horaMinutos < 0 || horaMinutos >= 24 * 60 || minutosAHora(horaMinutos) !== hora) {
    return { status: 400, error: 'La hora debe tener formato HH:MM, por ejemplo 08:30.' };
  }
  if (!generarHorariosBase().includes(horaMinutos)) {
    return { status: 400, error: 'La hora seleccionada está fuera del horario de atención.' };
  }
  if (esHorarioPasado(fecha, horaMinutos)) {
    return { status: 400, error: `No puedes ${accion} una cita en una fecha u hora que ya pasó.` };
  }
  return { horaMinutos };
}

function horariosOcupados(medicoId, fecha, excluirCitaId = null) {
  return db.prepare(
    `SELECT hora_minutos FROM citas
     WHERE medico_id = ? AND fecha = ? AND estado = 'confirmada' AND id != ?
     ORDER BY hora_minutos ASC`
  ).all(medicoId, fecha, excluirCitaId ?? -1).map(fila => fila.hora_minutos);
}

function listarMedicos(req, res) {
  const medicos = db.prepare('SELECT id, nombre, especialidad FROM medicos ORDER BY nombre').all();
  return res.json({ medicos });
}

function consultarDisponibilidad(req, res) {
  const { medicoId, fecha } = req.query;
  if (!medicoId || !fecha) return res.status(400).json({ error: 'Debes indicar médico y fecha.' });
  if (!fechaEsValida(fecha)) return res.status(400).json({ error: 'La fecha debe ser válida y tener formato YYYY-MM-DD.' });
  if (fecha < fechaLocalColombia()) {
    return res.json({ medico: null, fecha, horariosDisponibles: [], mensaje: 'No se pueden consultar horarios de fechas pasadas.' });
  }

  const medico = db.prepare('SELECT id, nombre, especialidad FROM medicos WHERE id = ?').get(medicoId);
  if (!medico) return res.status(404).json({ error: 'Médico no encontrado.' });

  const ocupados = db.prepare(
    `SELECT hora_minutos FROM citas
     WHERE medico_id = ? AND fecha = ? AND estado = 'confirmada'
     ORDER BY hora_minutos ASC`
  ).all(medicoId, fecha).map(fila => fila.hora_minutos);

  const horariosDisponibles = generarHorariosBase()
    .filter(minutos => estaDisponible(ocupados, minutos))
    .filter(minutos => !esHorarioPasado(fecha, minutos))
    .map(minutosAHora);

  return res.json({ medico, fecha, horariosDisponibles });
}

function agendarCita(req, res) {
  const pacienteEmail = req.headers['x-usuario-email'];
  const { medicoId, fecha, hora } = req.body || {};
  if (!pacienteEmail) return res.status(401).json({ error: 'No se pudo identificar al usuario autenticado.' });
  if (!medicoId || !fecha || !hora) {
    return res.status(400).json({ error: 'Debes indicar médico, fecha y hora.' });
  }
  if (!fechaEsValida(fecha)) return res.status(400).json({ error: 'La fecha debe ser válida y tener formato YYYY-MM-DD.' });

  const medico = db.prepare('SELECT * FROM medicos WHERE id = ?').get(medicoId);
  if (!medico) return res.status(404).json({ error: 'Médico no encontrado.' });

  const validacion = validarHora(fecha, hora);
  if (validacion.error) return res.status(validacion.status).json({ error: validacion.error });
  const { horaMinutos } = validacion;

  const ocupados = db.prepare(
    `SELECT hora_minutos FROM citas
     WHERE medico_id = ? AND fecha = ? AND estado = 'confirmada'
     ORDER BY hora_minutos ASC`
  ).all(medicoId, fecha).map(fila => fila.hora_minutos);
  if (!estaDisponible(ocupados, horaMinutos)) {
    return res.status(409).json({ error: 'Ese horario acaba de ocuparse. Actualiza la disponibilidad y elige otro.' });
  }

  let resultado;
  try {
    resultado = db.prepare(
      `INSERT INTO citas (paciente_email, medico_id, fecha, hora_minutos, estado)
       VALUES (?, ?, ?, ?, 'confirmada')`
    ).run(pacienteEmail, medicoId, fecha, horaMinutos);
  } catch (error) {
    return res.status(500).json({ error: 'No fue posible guardar la cita. Inténtalo nuevamente.' });
  }

  const cita = {
    id: resultado.lastInsertRowid, pacienteEmail, medico: medico.nombre,
    especialidad: medico.especialidad, fecha, hora, estado: 'confirmada'
  };
  try { publicarEvento('CITA_CONFIRMADA', cita); } catch (error) {
    console.error('No se pudo publicar el evento de cita confirmada:', error.message);
  }
  return res.status(201).json({ mensaje: 'Cita agendada exitosamente.', cita });
}

function listarMisCitas(req, res) {
  const email = req.headers['x-usuario-email'];
  if (!email) return res.status(401).json({ error: 'No se pudo identificar al usuario autenticado.' });
  const filas = db.prepare(
    `SELECT c.id, c.medico_id, c.fecha, c.hora_minutos, c.estado, m.nombre AS medico, m.especialidad
     FROM citas c JOIN medicos m ON m.id = c.medico_id
     WHERE c.paciente_email = ?
     ORDER BY c.fecha ASC, c.hora_minutos ASC`
  ).all(email);
  const citas = filas.map(c => ({
    id: c.id, medicoId: c.medico_id, fecha: c.fecha, hora: minutosAHora(c.hora_minutos),
    estado: c.estado, medico: c.medico, especialidad: c.especialidad
  }));
  return res.json({ citas });
}


// ---------------------------------------------------------------
// SCRUM-15: "Como paciente, quiero cancelar o reprogramar una cita
// ya agendada". Solo el dueño de la cita puede modificarla.
// ---------------------------------------------------------------
function buscarCitaDelUsuario(idTexto, email) {
  const id = Number(idTexto);
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.prepare(
    `SELECT c.id, c.medico_id, c.fecha, c.hora_minutos, c.estado, m.nombre AS medico, m.especialidad
     FROM citas c JOIN medicos m ON m.id = c.medico_id
     WHERE c.id = ? AND c.paciente_email = ?`
  ).get(id, email);
}

function cancelarCita(req, res) {
  const email = req.headers['x-usuario-email'];
  if (!email) return res.status(401).json({ error: 'No se pudo identificar al usuario autenticado.' });

  const cita = buscarCitaDelUsuario(req.params.id, email);
  if (!cita) return res.status(404).json({ error: 'No encontramos esa cita en tu cuenta.' });
  if (cita.estado !== 'confirmada') {
    return res.status(409).json({ error: 'Esa cita ya estaba cancelada.' });
  }
  if (esHorarioPasado(cita.fecha, cita.hora_minutos)) {
    return res.status(400).json({ error: 'No puedes cancelar una cita que ya pasó.' });
  }

  db.prepare(`UPDATE citas SET estado = 'cancelada' WHERE id = ?`).run(cita.id);

  try {
    publicarEvento('CITA_CANCELADA', {
      id: cita.id, pacienteEmail: email, medico: cita.medico, fecha: cita.fecha, hora: minutosAHora(cita.hora_minutos),
    });
  } catch (error) {
    console.error('No se pudo publicar el evento de cita cancelada:', error.message);
  }
  return res.json({ mensaje: 'Tu cita fue cancelada. El horario quedó libre para otros pacientes.' });
}

function reprogramarCita(req, res) {
  const email = req.headers['x-usuario-email'];
  if (!email) return res.status(401).json({ error: 'No se pudo identificar al usuario autenticado.' });

  const { fecha, hora } = req.body || {};
  if (!fecha || !hora) return res.status(400).json({ error: 'Debes indicar la nueva fecha y la nueva hora.' });
  if (!fechaEsValida(fecha)) return res.status(400).json({ error: 'La fecha debe ser válida y tener formato YYYY-MM-DD.' });

  const cita = buscarCitaDelUsuario(req.params.id, email);
  if (!cita) return res.status(404).json({ error: 'No encontramos esa cita en tu cuenta.' });
  if (cita.estado !== 'confirmada') {
    return res.status(409).json({ error: 'Solo se pueden reprogramar citas confirmadas.' });
  }
  if (esHorarioPasado(cita.fecha, cita.hora_minutos)) {
    return res.status(400).json({ error: 'No puedes reprogramar una cita que ya pasó.' });
  }

  const validacion = validarHora(fecha, hora, 'reprogramar');
  if (validacion.error) return res.status(validacion.status).json({ error: validacion.error });
  const { horaMinutos } = validacion;

  if (fecha === cita.fecha && horaMinutos === cita.hora_minutos) {
    return res.status(400).json({ error: 'Elige un horario distinto al que ya tienes.' });
  }

  // El horario actual de esta misma cita no cuenta como ocupado
  const ocupados = horariosOcupados(cita.medico_id, fecha, cita.id);
  if (!estaDisponible(ocupados, horaMinutos)) {
    return res.status(409).json({ error: 'Ese horario acaba de ocuparse. Actualiza la disponibilidad y elige otro.' });
  }

  db.prepare('UPDATE citas SET fecha = ?, hora_minutos = ? WHERE id = ?').run(fecha, horaMinutos, cita.id);

  const citaNueva = {
    id: cita.id, pacienteEmail: email, medico: cita.medico, especialidad: cita.especialidad,
    fecha, hora, estado: 'confirmada',
  };
  try { publicarEvento('CITA_REPROGRAMADA', citaNueva); } catch (error) {
    console.error('No se pudo publicar el evento de cita reprogramada:', error.message);
  }
  return res.json({ mensaje: 'Cita reprogramada exitosamente.', cita: citaNueva });
}

// ---------------------------------------------------------------
// Exportar a Excel las citas del paciente autenticado.
// ---------------------------------------------------------------
function exportarMisCitas(req, res) {
  const email = req.headers['x-usuario-email'];
  if (!email) return res.status(401).json({ error: 'No se pudo identificar al usuario autenticado.' });

  const filas = db.prepare(
    `SELECT c.fecha, c.hora_minutos, c.estado, m.nombre AS medico, m.especialidad
     FROM citas c JOIN medicos m ON m.id = c.medico_id
     WHERE c.paciente_email = ?
     ORDER BY c.fecha ASC, c.hora_minutos ASC`
  ).all(email);

  const libro = generarXlsx({
    nombreHoja: 'Mis citas',
    titulo: 'VidaEPS · Mis citas médicas',
    subtitulo: `Paciente: ${email} · Generado el ${fechaLocalColombia()} · Total de citas: ${filas.length}`,
    columnas: [
      { titulo: 'N°', ancho: 6, centrado: true },
      { titulo: 'Fecha', ancho: 14, centrado: true },
      { titulo: 'Hora', ancho: 10, centrado: true },
      { titulo: 'Médico', ancho: 26 },
      { titulo: 'Especialidad', ancho: 22 },
      { titulo: 'Estado', ancho: 14, centrado: true },
    ],
    filas: filas.map((f, i) => [i + 1, f.fecha, minutosAHora(f.hora_minutos), f.medico, f.especialidad, f.estado]),
  });

  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="mis-citas-${fechaLocalColombia()}.xlsx"`,
    'Content-Length': libro.length,
  });
  return res.send(libro);
}

module.exports = {
  listarMedicos, consultarDisponibilidad, agendarCita, listarMisCitas,
  cancelarCita, reprogramarCita, exportarMisCitas,
};
