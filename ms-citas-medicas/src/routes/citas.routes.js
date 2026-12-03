const express = require('express');
const router = express.Router();
const {
  listarMedicos, consultarDisponibilidad, agendarCita, listarMisCitas,
  cancelarCita, reprogramarCita, exportarMisCitas,
} = require('../controllers/citas.controller');

router.get('/medicos', listarMedicos);
router.get('/disponibilidad', consultarDisponibilidad);
router.get('/mis-citas', listarMisCitas);
router.get('/exportar', exportarMisCitas);      // descarga Excel con las citas del usuario
router.post('/agendar', agendarCita);
router.put('/:id/cancelar', cancelarCita);       // SCRUM-15
router.put('/:id/reprogramar', reprogramarCita); // SCRUM-15

module.exports = router;
