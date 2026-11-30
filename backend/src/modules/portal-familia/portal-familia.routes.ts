import { Router } from "express";
import multer from "multer";
import streamifier from "streamifier";
import { applyInstitutionScope, requireAuth, requireRoles } from "../../middlewares/auth.middleware";
import { getPool, sql } from "../../config/database";
import { badRequest, ok } from "../../utils/http";
import { cloudinary, cloudinaryEnabled } from "../../config/cloudinary";
import { env } from "../../config/env";

const router = Router();
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      callback(new Error("Usá una imagen JPG, PNG o WEBP"));
      return;
    }
    callback(null, true);
  }
});
const ADMIN_ROLES = ["SUPER_ADMIN", "ADMIN_INSTITUCIONAL", "ADMINISTRATIVO"];

router.use(requireAuth);
router.use(applyInstitutionScope({ required: true }));

function getInstitutionId(req: any, res: any): number | null {
  const value = Number(req.auth?.institucionId || 0);
  if (!Number.isInteger(value) || value <= 0) {
    badRequest(res, "Seleccioná un centro educativo para continuar");
    return null;
  }
  return value;
}

function getUserId(req: any, res: any): number | null {
  const value = Number(req.auth?.userId || req.auth?.usuarioId || 0);
  if (!Number.isInteger(value) || value <= 0) {
    badRequest(res, "No se pudo identificar la cuenta activa");
    return null;
  }
  return value;
}

const DEFAULT_CONFIG = {
  accesoHabilitado: false,
  mostrarDatosEstudiante: true,
  mostrarHorario: true,
  mostrarCalificaciones: true,
  mostrarPeriodo1: true,
  mostrarPeriodo2: true,
  mostrarRubricaExamen: true,
  mostrarRubricaTareas: false,
  mostrarRubricaCotidiano: false,
  mostrarRubricaOtros: false,
  mostrarBoletas: true,
  mostrarAusencias: true,
  mostrarMensajes: true
};

async function readConfig(pool: any, institucionId: number) {
  const result = await pool.request()
    .input("institucionId", sql.Int, institucionId)
    .query(`
      SELECT
        AccesoHabilitado AS accesoHabilitado,
        MostrarDatosEstudiante AS mostrarDatosEstudiante,
        MostrarHorario AS mostrarHorario,
        MostrarCalificaciones AS mostrarCalificaciones,
        MostrarPeriodo1 AS mostrarPeriodo1,
        MostrarPeriodo2 AS mostrarPeriodo2,
        MostrarRubricaExamen AS mostrarRubricaExamen,
        MostrarRubricaTareas AS mostrarRubricaTareas,
        MostrarRubricaCotidiano AS mostrarRubricaCotidiano,
        MostrarRubricaOtros AS mostrarRubricaOtros,
        MostrarBoletas AS mostrarBoletas,
        MostrarAusencias AS mostrarAusencias,
        MostrarMensajes AS mostrarMensajes
      FROM dbo.ConfiguracionPortalFamilia
      WHERE InstitucionId = @institucionId
    `);
  const row = result.recordset[0];
  return row ? Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Boolean(value)])) : { ...DEFAULT_CONFIG };
}

router.get("/configuracion", requireRoles(...ADMIN_ROLES), async (req, res, next) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const pool = await getPool();
    const [configuracion, institucion] = await Promise.all([
      readConfig(pool, institucionId),
      pool.request().input("institucionId", sql.Int, institucionId).query(`
        SELECT Nombre, NombreComercial, TelefonoPrincipal, CorreoPrincipal, WhatsAppContacto
        FROM dbo.Institucion WHERE InstitucionId = @institucionId
      `)
    ]);
    return ok(res, { configuracion, institucion: institucion.recordset[0] || null });
  } catch (error) {
    return next(error);
  }
});

router.put("/configuracion", requireRoles(...ADMIN_ROLES), async (req, res, next) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const userId = getUserId(req, res);
    if (!userId) return;
    const keys = Object.keys(DEFAULT_CONFIG) as Array<keyof typeof DEFAULT_CONFIG>;
    for (const key of keys) {
      if (typeof req.body?.[key] !== "boolean") {
        return badRequest(res, `La opción ${key} debe ser verdadera o falsa`);
      }
    }

    const pool = await getPool();
    const request = pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("usuarioId", sql.Int, userId);
    for (const key of keys) request.input(key, sql.Bit, req.body[key] ? 1 : 0);
    await request.query(`
      IF EXISTS (SELECT 1 FROM dbo.ConfiguracionPortalFamilia WHERE InstitucionId = @institucionId)
      BEGIN
        UPDATE dbo.ConfiguracionPortalFamilia
        SET AccesoHabilitado = @accesoHabilitado,
            MostrarDatosEstudiante = @mostrarDatosEstudiante,
            MostrarHorario = @mostrarHorario,
            MostrarCalificaciones = @mostrarCalificaciones,
            MostrarPeriodo1 = @mostrarPeriodo1,
            MostrarPeriodo2 = @mostrarPeriodo2,
            MostrarRubricaExamen = @mostrarRubricaExamen,
            MostrarRubricaTareas = @mostrarRubricaTareas,
            MostrarRubricaCotidiano = @mostrarRubricaCotidiano,
            MostrarRubricaOtros = @mostrarRubricaOtros,
            MostrarBoletas = @mostrarBoletas,
            MostrarAusencias = @mostrarAusencias,
            MostrarMensajes = @mostrarMensajes,
            ActualizadoPorUsuarioId = @usuarioId,
            UpdatedAt = SYSDATETIME()
        WHERE InstitucionId = @institucionId;
      END
      ELSE
      BEGIN
        INSERT INTO dbo.ConfiguracionPortalFamilia
          (InstitucionId, AccesoHabilitado, MostrarDatosEstudiante, MostrarHorario, MostrarCalificaciones,
           MostrarPeriodo1, MostrarPeriodo2,
           MostrarRubricaExamen, MostrarRubricaTareas, MostrarRubricaCotidiano, MostrarRubricaOtros,
           MostrarBoletas, MostrarAusencias, MostrarMensajes, ActualizadoPorUsuarioId, UpdatedAt)
        VALUES
          (@institucionId, @accesoHabilitado, @mostrarDatosEstudiante, @mostrarHorario, @mostrarCalificaciones,
           @mostrarPeriodo1, @mostrarPeriodo2,
           @mostrarRubricaExamen, @mostrarRubricaTareas, @mostrarRubricaCotidiano, @mostrarRubricaOtros,
           @mostrarBoletas, @mostrarAusencias, @mostrarMensajes, @usuarioId, SYSDATETIME());
      END;
    `);
    return ok(res, { configuracion: await readConfig(pool, institucionId) }, "Configuración guardada correctamente");
  } catch (error) {
    return next(error);
  }
});

router.get("/mi-portal", requireRoles("PADRE_FAMILIA"), async (req, res, next) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const userId = getUserId(req, res);
    if (!userId) return;
    const pool = await getPool();

    const [configuracion, identidad] = await Promise.all([
      readConfig(pool, institucionId),
      pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("userId", sql.Int, userId)
        .query(`
          SELECT TOP 2
            e.EstudianteId AS estudianteId,
            e.Identificacion AS identificacion,
            e.Nombre AS nombre,
            e.PrimerApellido AS primerApellido,
            e.SegundoApellido AS segundoApellido,
            e.Correo AS correo,
            e.FotoUrl AS fotoUrl,
            e.FechaNacimiento AS fechaNacimiento,
            e.Sexo AS sexo,
            e.Telefono AS telefono,
            e.CodigoCarnet AS codigoCarnet,
            e.Nacionalidad AS nacionalidad,
            encargado.nombre AS nombreEncargado
          FROM dbo.Usuario u
          INNER JOIN dbo.Estudiante e
            ON LOWER(LTRIM(RTRIM(e.Correo))) = LOWER(LTRIM(RTRIM(u.Correo)))
           AND e.InstitucionId = @institucionId
           AND e.Activo = 1
          OUTER APPLY (
            SELECT TOP 1 LTRIM(RTRIM(CONCAT(
              ISNULL(en.PrimerApellido + N' ', N''),
              ISNULL(en.SegundoApellido + N' ', N''),
              ISNULL(en.Nombre, N'')
            ))) AS nombre
            FROM dbo.EstudianteEncargado ee
            INNER JOIN dbo.Encargado en ON en.EncargadoId = ee.EncargadoId
              AND en.InstitucionId = @institucionId AND ISNULL(en.Activo, 1) = 1
            WHERE ee.EstudianteId = e.EstudianteId AND ISNULL(ee.Activo, 1) = 1
            ORDER BY ISNULL(ee.EsPrincipal, 0) DESC,
              ISNULL(ee.RecibeNotificaciones, 0) DESC,
              ee.EstudianteEncargadoId DESC
          ) encargado
          WHERE u.UsuarioId = @userId
            AND u.Activo = 1
          ORDER BY e.EstudianteId DESC
        `)
    ]);

    if (!configuracion.accesoHabilitado) {
      return res.status(403).json({ ok: false, message: "El centro educativo todavía no habilitó el acceso al portal familiar" });
    }
    const estudiante = identidad.recordset[0];
    if (!estudiante) {
      return res.status(403).json({ ok: false, message: "La cuenta no está vinculada a un estudiante activo de este centro educativo" });
    }
    if (identidad.recordset.length > 1) {
      return res.status(409).json({ ok: false, message: "La cuenta coincide con más de un estudiante de este centro; Administración debe revisar los correos registrados" });
    }

    const estudianteId = Number(estudiante.estudianteId);
    const [anioResult, institucionResult] = await Promise.all([
      pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .query(`
        SELECT TOP 1 al.AnioLectivoId, al.Nombre AS nombre, al.FechaInicio, al.FechaFin
        FROM dbo.AnioLectivo al
        WHERE al.InstitucionId = @institucionId
        ORDER BY CASE
            WHEN UPPER(LTRIM(RTRIM(ISNULL(al.Estado, N'')))) = N'ACTIVO' THEN 0
            WHEN ISNULL(al.Activo, 0) = 1 THEN 1
            WHEN EXISTS (
              SELECT 1 FROM dbo.Matricula ma
              WHERE ma.EstudianteId = @estudianteId
                AND ma.AnioLectivoId = al.AnioLectivoId
                AND ma.Estado = N'Activa'
            ) THEN 2
            ELSE 3
          END,
          CASE WHEN EXISTS (
            SELECT 1 FROM dbo.Matricula ma
            WHERE ma.EstudianteId = @estudianteId
              AND ma.AnioLectivoId = al.AnioLectivoId
              AND ma.Estado = N'Activa'
          ) THEN 0 ELSE 1 END,
          al.FechaInicio DESC, al.AnioLectivoId DESC
      `),
      pool.request().input("institucionId", sql.Int, institucionId).query(`
        SELECT Nombre, NombreComercial, TelefonoPrincipal, CorreoPrincipal, WhatsAppContacto
        FROM dbo.Institucion WHERE InstitucionId = @institucionId
      `)
    ]);
    const anio = anioResult.recordset[0] || null;

    const empty = { recordset: [] as any[] };
    const [horarioResult, horarioDiasResult, horarioBloquesResult, calificacionesFormalesResult, calificacionesLegacyResult, ausenciasResult, boletasResult, notificacionesResult, reportesResult, boletasEnvioResult] = await Promise.all([
      configuracion.mostrarHorario && anio ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .input("anioLectivoId", sql.Int, anio.AnioLectivoId)
        .query(`
          SELECT
            bh.BloqueHorarioId AS bloqueHorarioId,
            hg.DiaSemana AS diaSemana,
            bh.Nombre AS bloque,
            CONVERT(varchar(5), bh.HoraInicio, 108) AS horaInicio,
            CONVERT(varchar(5), bh.HoraFin, 108) AS horaFin,
            g.Nombre AS grupo,
            g.Nivel AS nivel,
            gm.PeriodoId AS periodoId,
            p.Nombre AS periodo,
            m.Nombre AS materia,
            LTRIM(RTRIM(CONCAT(ISNULL(u.PrimerApellido + N' ', N''), ISNULL(u.SegundoApellido + N' ', N''), ISNULL(u.Nombre, N'')))) AS docente
          FROM dbo.Matricula mat
          INNER JOIN dbo.Grupo g ON g.GrupoId = mat.GrupoId AND g.InstitucionId = @institucionId
          INNER JOIN dbo.GrupoMateria gm ON gm.GrupoId = g.GrupoId AND gm.Activo = 1
          INNER JOIN dbo.Materia m ON m.MateriaId = gm.MateriaId AND m.InstitucionId = @institucionId AND m.Activa = 1
          INNER JOIN dbo.HorarioGrupo hg ON hg.GrupoMateriaId = gm.GrupoMateriaId AND hg.Activo = 1
          INNER JOIN dbo.BloqueHorario bh ON bh.BloqueHorarioId = hg.BloqueHorarioId AND bh.InstitucionId = @institucionId
          LEFT JOIN dbo.Periodo p ON p.PeriodoId = gm.PeriodoId AND p.AnioLectivoId = @anioLectivoId
          OUTER APPLY (
            SELECT TOP 1 ad.UsuarioId
            FROM dbo.AsignacionDocente ad
            WHERE ad.InstitucionId = @institucionId AND ad.GrupoId = g.GrupoId
              AND ad.Activo = 1 AND ad.TipoAsignacion = N'PROFESOR_MATERIA'
              AND ISNULL(ad.MateriaId, 0) = ISNULL(m.MateriaId, 0)
              AND (ad.PeriodoId = gm.PeriodoId OR ad.PeriodoId IS NULL)
              AND (ad.AnioLectivoId = @anioLectivoId OR ad.AnioLectivoId IS NULL)
            ORDER BY CASE WHEN ad.PeriodoId = gm.PeriodoId THEN 0 ELSE 1 END, ad.AsignacionDocenteId DESC
          ) asignacion
          LEFT JOIN dbo.Usuario u ON u.UsuarioId = asignacion.UsuarioId
          WHERE mat.EstudianteId = @estudianteId AND mat.AnioLectivoId = @anioLectivoId
            AND mat.Estado = N'Activa' AND g.Activo = 1
            AND (gm.PeriodoId IS NULL OR EXISTS (
              SELECT 1 FROM dbo.Periodo periodoHorario
              WHERE periodoHorario.PeriodoId = gm.PeriodoId AND periodoHorario.AnioLectivoId = @anioLectivoId
            ))
          ORDER BY hg.DiaSemana, bh.OrdenVisual, m.Nombre
        `) : empty,
      configuracion.mostrarHorario ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .query(`
          SELECT DiaSemana AS numero, Nombre AS nombre
          FROM dbo.DiaLectivoInstitucion
          WHERE InstitucionId = @institucionId AND Activo = 1
          ORDER BY CASE WHEN DiaSemana = 1 THEN 8 ELSE DiaSemana END
        `) : empty,
      configuracion.mostrarHorario ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .query(`
          SELECT BloqueHorarioId AS bloqueHorarioId, Nombre AS leccion,
            CONVERT(varchar(5), HoraInicio, 108) AS horaInicio,
            CONVERT(varchar(5), HoraFin, 108) AS horaFin,
            OrdenVisual AS ordenVisual
          FROM dbo.BloqueHorario
          WHERE InstitucionId = @institucionId
          ORDER BY OrdenVisual, HoraInicio
        `) : empty,
      configuracion.mostrarCalificaciones && anio ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .input("anioLectivoId", sql.Int, anio.AnioLectivoId)
        .input("mostrarPeriodo1", sql.Bit, configuracion.mostrarPeriodo1 ? 1 : 0)
        .input("mostrarPeriodo2", sql.Bit, configuracion.mostrarPeriodo2 ? 1 : 0)
        .query(`
          SELECT
            p.Nombre AS periodo,
            p.NumeroOrden AS ordenPeriodo,
            m.Nombre AS materia,
            CONCAT(ec.Descripcion, N' · ', ea.Descripcion) AS rubro,
            ec.Descripcion AS codigoRubro,
            ec.Descripcion AS tipoRubro,
            AVG(TRY_CONVERT(DECIMAL(10, 2), n.Nota)) AS calificacion
          FROM dbo.EvaluacionNota n
          INNER JOIN dbo.Estudiante e ON e.EstudianteId = n.EstudianteId AND e.InstitucionId = @institucionId
          INNER JOIN dbo.Grupo g ON g.GrupoId = n.GrupoId AND g.InstitucionId = @institucionId
          INNER JOIN dbo.EvaluacionActividad ea ON ea.EvaluacionActividadId = n.EvaluacionActividadId
          INNER JOIN dbo.EvaluacionComponente ec ON ec.EvaluacionComponenteId = ea.EvaluacionComponenteId
          INNER JOIN dbo.EvaluacionPlantilla ep ON ep.EvaluacionPlantillaId = ec.EvaluacionPlantillaId
            AND ep.InstitucionId = @institucionId
          INNER JOIN dbo.Periodo p ON p.PeriodoId = ep.PeriodoId AND p.AnioLectivoId = @anioLectivoId
          INNER JOIN dbo.Materia m ON m.MateriaId = ep.MateriaId AND m.InstitucionId = @institucionId
          WHERE n.EstudianteId = @estudianteId
            AND n.MateriaId = ep.MateriaId
            AND n.PeriodoId = ep.PeriodoId
            AND g.AnioLectivoId = @anioLectivoId
            AND ((@mostrarPeriodo1 = 1 AND p.NumeroOrden = 1) OR (@mostrarPeriodo2 = 1 AND p.NumeroOrden = 2))
            AND n.Nota IS NOT NULL
          GROUP BY p.Nombre, p.NumeroOrden, m.Nombre, ec.Descripcion, ea.Descripcion
          ORDER BY p.NumeroOrden, m.Nombre, ec.Descripcion, ea.Descripcion
        `) : empty,
      configuracion.mostrarCalificaciones && anio ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .input("anioLectivoId", sql.Int, anio.AnioLectivoId)
        .input("mostrarPeriodo1", sql.Bit, configuracion.mostrarPeriodo1 ? 1 : 0)
        .input("mostrarPeriodo2", sql.Bit, configuracion.mostrarPeriodo2 ? 1 : 0)
        .query(`
          SELECT
            p.Nombre AS periodo,
            p.NumeroOrden AS ordenPeriodo,
            m.Nombre AS materia,
            r.Nombre AS rubro,
            r.Codigo AS codigoRubro,
            r.TipoRubro AS tipoRubro,
            rr.PorcentajeAcumulado AS calificacion
          FROM dbo.ResumenRubro rr
          INNER JOIN dbo.Estudiante e ON e.EstudianteId = rr.EstudianteId AND e.InstitucionId = @institucionId
          INNER JOIN dbo.Periodo p ON p.PeriodoId = rr.PeriodoId AND p.AnioLectivoId = @anioLectivoId
          INNER JOIN dbo.GrupoMateria gm ON gm.GrupoMateriaId = rr.GrupoMateriaId
          INNER JOIN dbo.Grupo g ON g.GrupoId = gm.GrupoId AND g.InstitucionId = @institucionId
          INNER JOIN dbo.Materia m ON m.MateriaId = gm.MateriaId AND m.InstitucionId = @institucionId
          INNER JOIN dbo.RubroEvaluacion r ON r.RubroEvaluacionId = rr.RubroEvaluacionId AND r.InstitucionId = @institucionId
          WHERE rr.EstudianteId = @estudianteId
            AND ((@mostrarPeriodo1 = 1 AND p.NumeroOrden = 1) OR (@mostrarPeriodo2 = 1 AND p.NumeroOrden = 2))
            AND EXISTS (
              SELECT 1 FROM dbo.Matricula ma
              WHERE ma.EstudianteId = @estudianteId AND ma.GrupoId = g.GrupoId
                AND ma.AnioLectivoId = @anioLectivoId AND ma.Estado = N'Activa'
            )
          ORDER BY p.NumeroOrden, m.Nombre, r.Nombre
        `) : empty,
      configuracion.mostrarAusencias ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .query(`
          SELECT
            fc.Fecha AS fecha,
            ea.Nombre AS estado,
            ea.Codigo AS codigo,
            ea.PorcentajeAsistencia AS porcentajeAsistencia,
            da.Observacion AS observacion,
            g.Nombre AS grupo,
            ma.Nombre AS materia,
            p.Nombre AS periodo,
            an.Nombre AS anio
          FROM dbo.DetalleAsistencia da
          INNER JOIN dbo.Estudiante e ON e.EstudianteId = da.EstudianteId AND e.InstitucionId = @institucionId
          INNER JOIN dbo.EstadoAsistencia ea ON ea.EstadoAsistenciaId = da.EstadoAsistenciaId AND ea.InstitucionId = @institucionId
          INNER JOIN dbo.AsistenciaSesion ses ON ses.AsistenciaSesionId = da.AsistenciaSesionId
          INNER JOIN dbo.FechaClase fc ON fc.FechaClaseId = ses.FechaClaseId
          INNER JOIN dbo.Periodo p ON p.PeriodoId = fc.PeriodoId
          INNER JOIN dbo.AnioLectivo an ON an.AnioLectivoId = p.AnioLectivoId AND an.InstitucionId = @institucionId
          INNER JOIN dbo.HorarioGrupo hg ON hg.HorarioGrupoId = fc.HorarioGrupoId
          INNER JOIN dbo.GrupoMateria gm ON gm.GrupoMateriaId = hg.GrupoMateriaId
          INNER JOIN dbo.Grupo g ON g.GrupoId = gm.GrupoId AND g.InstitucionId = @institucionId
          INNER JOIN dbo.Materia ma ON ma.MateriaId = gm.MateriaId AND ma.InstitucionId = @institucionId
          WHERE da.EstudianteId = @estudianteId AND ea.PorcentajeAsistencia < 100
          ORDER BY fc.Fecha DESC, ma.Nombre
        `) : empty,
      configuracion.mostrarBoletas && anio ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .input("fechaInicio", sql.Date, anio.FechaInicio)
        .input("fechaFin", sql.Date, anio.FechaFin)
        .query(`
          IF OBJECT_ID('dbo.BoletaConducta', 'U') IS NOT NULL
            EXEC sys.sp_executesql N'
              SELECT b.BoletaConductaId AS id, b.CodigoBoleta AS codigo, b.Fecha AS fecha,
                b.DetalleHechos AS detalle, b.LugarAcontecimiento AS lugar,
                b.Seccion AS seccion, b.NombreFuncionario AS funcionario
              FROM dbo.BoletaConducta b
              WHERE b.InstitucionId = @institucionId AND b.EstudianteId = @estudianteId
                AND b.Fecha >= @fechaInicio AND b.Fecha <= @fechaFin
              ORDER BY b.Fecha DESC, b.BoletaConductaId DESC',
              N'@institucionId int, @estudianteId int, @fechaInicio date, @fechaFin date',
              @institucionId, @estudianteId, @fechaInicio, @fechaFin;
        `) : empty,
      configuracion.mostrarMensajes ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .query(`
          SELECT
            h.HistorialEnvioId AS id,
            n.NotificacionId AS notificacionId,
            n.TipoEvento AS asunto,
            n.TipoEvento AS detalle,
            CAST(NULL AS NVARCHAR(200)) AS materia,
            CAST(NULL AS NVARCHAR(200)) AS profesor,
            CAST(NULL AS NVARCHAR(200)) AS lecciones,
            cn.Nombre AS canal,
            h.FechaIntento AS fecha
          FROM dbo.Notificacion n
          INNER JOIN dbo.CanalNotificacion cn ON cn.CanalNotificacionId = n.CanalNotificacionId
          INNER JOIN dbo.HistorialEnvio h ON h.NotificacionId = n.NotificacionId
          WHERE n.InstitucionId = @institucionId
            AND (n.EstudianteId = @estudianteId OR (n.EstudianteId IS NULL AND EXISTS (
              SELECT 1 FROM dbo.EstudianteEncargado ee
              INNER JOIN dbo.Encargado en ON en.EncargadoId = ee.EncargadoId AND en.InstitucionId = @institucionId
              WHERE ee.EstudianteId = @estudianteId AND ee.EncargadoId = n.EncargadoId
                AND ISNULL(ee.Activo, 1) = 1 AND ISNULL(en.Activo, 1) = 1
            )))
          ORDER BY h.FechaIntento DESC
        `) : empty,
      configuracion.mostrarMensajes ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .query(`
          IF OBJECT_ID('dbo.ReporteEnvioBitacora', 'U') IS NOT NULL
            EXEC sys.sp_executesql N'
              SELECT reb.ReporteEnvioBitacoraId AS id, reb.Modulo AS asunto, reb.Fecha AS fecha,
                reb.CorreoEnviado AS correoEnviado, reb.WaEnviado AS whatsappEnviado,
                g.Nombre AS grupo, m.Nombre AS materia,
                docente.nombre AS profesor,
                bh.Nombre AS lecciones,
                ar.Estado AS estadoAsistencia, ar.MinutosTardia AS minutosTardia,
                ar.Observacion AS observacionAsistencia
              FROM dbo.ReporteEnvioBitacora reb
              LEFT JOIN dbo.Grupo g ON g.GrupoId = reb.GrupoId AND g.InstitucionId = @institucionId
              LEFT JOIN dbo.Materia m ON m.MateriaId = reb.MateriaId AND m.InstitucionId = @institucionId
              OUTER APPLY (
                SELECT TOP 1 LTRIM(RTRIM(CONCAT(ISNULL(u.PrimerApellido + N'' '', N''''), ISNULL(u.SegundoApellido + N'' '', N''''), ISNULL(u.Nombre, N'''')))) AS nombre
                FROM dbo.AsignacionDocente ad
                INNER JOIN dbo.Usuario u ON u.UsuarioId = ad.UsuarioId
                WHERE ad.InstitucionId = @institucionId AND ad.GrupoId = reb.GrupoId AND ad.Activo = 1
                  AND ad.TipoAsignacion = N''PROFESOR_MATERIA''
                  AND ISNULL(ad.MateriaId, 0) = ISNULL(reb.MateriaId, 0)
                  AND (ad.PeriodoId = reb.PeriodoId OR ad.PeriodoId IS NULL)
                  AND (ad.AnioLectivoId = reb.AnioLectivoId OR ad.AnioLectivoId IS NULL)
                ORDER BY CASE WHEN ad.PeriodoId = reb.PeriodoId THEN 0 ELSE 1 END, ad.AsignacionDocenteId DESC
              ) docente
              LEFT JOIN dbo.AsistenciaRegistro ar ON UPPER(reb.Modulo) = N''ASISTENCIA''
                AND ar.EstudianteId = reb.EstudianteId AND ar.GrupoId = reb.GrupoId
                AND ar.MateriaId = reb.MateriaId AND ar.AnioLectivoId = reb.AnioLectivoId
                AND ar.PeriodoId = reb.PeriodoId AND ar.Fecha = reb.Fecha
                AND ar.HorarioGrupoId = TRY_CONVERT(int, CASE WHEN CHARINDEX(N''|'', REVERSE(reb.RegistroClave)) > 0
                  THEN RIGHT(reb.RegistroClave, CHARINDEX(N''|'', REVERSE(reb.RegistroClave)) - 1) ELSE NULL END)
              LEFT JOIN dbo.HorarioGrupo hg ON hg.HorarioGrupoId = ar.HorarioGrupoId
              LEFT JOIN dbo.BloqueHorario bh ON bh.BloqueHorarioId = hg.BloqueHorarioId
                AND bh.InstitucionId = @institucionId
              WHERE reb.EstudianteId = @estudianteId AND (reb.CorreoEnviado = 1 OR reb.WaEnviado = 1)
                AND (reb.AnioLectivoId IS NULL OR reb.AnioLectivoId IN (
                  SELECT AnioLectivoId FROM dbo.AnioLectivo WHERE InstitucionId = @institucionId
                ))
              ORDER BY COALESCE(reb.UltimoEnvioAt, CONVERT(datetime2, reb.Fecha), reb.CreatedAt) DESC',
              N'@institucionId int, @estudianteId int', @institucionId, @estudianteId;
        `) : empty,
      configuracion.mostrarMensajes ? pool.request()
        .input("institucionId", sql.Int, institucionId)
        .input("estudianteId", sql.Int, estudianteId)
        .query(`
          IF OBJECT_ID('dbo.BoletaConductaEnvio', 'U') IS NOT NULL
            AND OBJECT_ID('dbo.BoletaConducta', 'U') IS NOT NULL
            EXEC sys.sp_executesql N'
              SELECT be.BoletaConductaEnvioId AS id, be.Asunto AS asunto,
                b.DetalleHechos AS detalle,
                CAST(NULL AS NVARCHAR(200)) AS materia,
                CAST(NULL AS NVARCHAR(200)) AS profesor,
                CAST(NULL AS NVARCHAR(200)) AS lecciones,
                be.CreatedAt AS fecha,
                CONCAT(CASE WHEN be.CorreoEnviado = 1 THEN N''Correo'' ELSE N'''' END,
                  CASE WHEN be.CorreoEnviado = 1 AND be.WhatsAppEnviado = 1 THEN N'' y '' ELSE N'''' END,
                  CASE WHEN be.WhatsAppEnviado = 1 THEN N''WhatsApp'' ELSE N'''' END) AS canal,
                b.CodigoBoleta AS codigoBoleta
              FROM dbo.BoletaConductaEnvio be
              INNER JOIN dbo.BoletaConducta b ON b.BoletaConductaId = be.BoletaConductaId
              INNER JOIN dbo.Estudiante e ON e.EstudianteId = be.EstudianteId
              WHERE be.InstitucionId = @institucionId AND be.EstudianteId = @estudianteId
                AND (be.CorreoEnviado = 1 OR be.WhatsAppEnviado = 1 OR be.Enviado = 1)
                AND (LOWER(LTRIM(RTRIM(ISNULL(be.CorreoDestino, N'''')))) = LOWER(LTRIM(RTRIM(ISNULL(e.Correo, N''''))))
                  OR EXISTS (
                    SELECT 1
                    FROM dbo.EstudianteEncargado ee
                    INNER JOIN dbo.Encargado en ON en.EncargadoId = ee.EncargadoId
                      AND en.InstitucionId = @institucionId AND ISNULL(en.Activo, 1) = 1
                    CROSS APPLY STRING_SPLIT(REPLACE(ISNULL(be.CorreoCC, N''''), N'';'', N'',''), N'','') destinatario
                    WHERE ee.EstudianteId = @estudianteId AND ISNULL(ee.Activo, 1) = 1
                      AND NULLIF(LTRIM(RTRIM(ISNULL(en.Correo, N''''))), N'''') IS NOT NULL
                      AND LOWER(LTRIM(RTRIM(destinatario.value))) = LOWER(LTRIM(RTRIM(en.Correo)))))
              ORDER BY be.CreatedAt DESC',
              N'@institucionId int, @estudianteId int', @institucionId, @estudianteId;
        `) : empty
    ]);

    const enabledCategories = new Set<string>();
    if (configuracion.mostrarRubricaExamen) enabledCategories.add("EXAMEN");
    if (configuracion.mostrarRubricaTareas) enabledCategories.add("TAREAS");
    if (configuracion.mostrarRubricaCotidiano) enabledCategories.add("COTIDIANO");
    if (configuracion.mostrarRubricaOtros) enabledCategories.add("OTROS");
    const categorize = (row: any) => {
      const text = `${row.tipoRubro || ""} ${row.codigoRubro || ""} ${row.rubro || ""}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
      if (/EXAM/.test(text)) return "EXAMEN";
      if (/COTIDIANO|CLASE|DIARIO/.test(text)) return "COTIDIANO";
      if (/TAREA|TRABAJO/.test(text)) return "TAREAS";
      return "OTROS";
    };
    const calificacionesOrigen = calificacionesFormalesResult.recordset.length
      ? calificacionesFormalesResult.recordset
      : calificacionesLegacyResult.recordset;
    const calificaciones = configuracion.mostrarCalificaciones
      ? calificacionesOrigen.filter((row: any) => enabledCategories.has(categorize(row))).map((row: any) => ({ ...row, categoria: categorize(row) }))
      : [];

    const dias = horarioDiasResult.recordset.length
      ? horarioDiasResult.recordset.map((row: any) => ({ numero: Number(row.numero), nombre: String(row.nombre) }))
      : [{ numero: 2, nombre: "Lunes" }, { numero: 3, nombre: "Martes" }, { numero: 4, nombre: "Miércoles" }, { numero: 5, nombre: "Jueves" }, { numero: 6, nombre: "Viernes" }];
    const bloques = horarioBloquesResult.recordset;
    const filasHorario = bloques.map((bloque: any) => ({
      bloqueHorarioId: Number(bloque.bloqueHorarioId),
      leccion: bloque.leccion,
      horaInicio: bloque.horaInicio,
      horaFin: bloque.horaFin,
      ...Object.fromEntries(dias.map((dia: any) => [dia.nombre, "Libre"]))
    }));
    const filasHorarioPorId = new Map(filasHorario.map((fila: any) => [fila.bloqueHorarioId, fila]));
    for (const item of horarioResult.recordset) {
      const fila: any = filasHorarioPorId.get(Number(item.bloqueHorarioId));
      const dia = dias.find((candidate: any) => candidate.numero === Number(item.diaSemana));
      if (!fila || !dia) continue;
      const valor = [item.materia, item.docente].filter(Boolean).join("\n");
      fila[dia.nombre] = fila[dia.nombre] === "Libre" ? valor : `${fila[dia.nombre]}\n\n${valor}`;
    }
    const primerHorario = horarioResult.recordset[0];
    const periodosHorario = [...new Set(horarioResult.recordset.map((row: any) => row.periodo).filter(Boolean))];
    const horarioVista = {
      vista: "estudiante",
      encabezado: {
        grupo: primerHorario?.grupo || "",
        nivel: primerHorario?.nivel || "",
        anioLectivo: anio?.nombre || "",
        periodo: periodosHorario.join(", ")
      },
      dias,
      filas: filasHorario,
      detalles: horarioResult.recordset
    };

    const reportesComunicacion = new Map<string, any>();
    for (const row of reportesResult.recordset || []) {
      const modulo = String(row.asunto || "Reporte");
      const esAsistencia = modulo.trim().toUpperCase() === "ASISTENCIA";
      const estado = String(row.estadoAsistencia || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
      const accion = estado.includes("TARD") ? "Tardía" : estado.includes("AUSEN") ? "Ausencia" : estado ? "Asistencia" : "Aviso de asistencia";
      const detalle = esAsistencia
        ? `${accion}${row.minutosTardia ? ` (${row.minutosTardia} minutos)` : ""}${row.observacionAsistencia ? `: ${row.observacionAsistencia}` : ""}`
        : String(row.detalle || modulo);
      const clave = esAsistencia
        ? [modulo, row.fecha, row.materia || "", row.profesor || "", row.grupo || ""].join("|")
        : `reporte-${row.id}`;
      const current = reportesComunicacion.get(clave) || {
        id: `reporte-${row.id}`,
        asunto: esAsistencia ? "Asistencia" : modulo,
        fecha: row.fecha,
        detalle: new Set<string>(),
        materia: row.materia || null,
        profesor: row.profesor || null,
        lecciones: new Set<string>(),
        canales: new Set<string>(),
        origen: "Reporte"
      };
      current.detalle.add(detalle);
      if (row.lecciones) current.lecciones.add(String(row.lecciones));
      if (row.correoEnviado) current.canales.add("Correo");
      if (row.whatsappEnviado) current.canales.add("WhatsApp");
      reportesComunicacion.set(clave, current);
    }

    const comunicaciones = [
      ...(notificacionesResult.recordset || []).map((row: any) => ({ ...row, origen: "Notificación" })),
      ...Array.from(reportesComunicacion.values()).map((row: any) => ({
        ...row,
        detalle: Array.from(row.detalle).join("; "),
        lecciones: Array.from(row.lecciones).join(", "),
        canal: Array.from(row.canales).join(" y ")
      })),
      ...(boletasEnvioResult.recordset || []).map((row: any) => ({ ...row, origen: "Boleta" }))
    ].sort((a: any, b: any) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime());

    return ok(res, {
      estudiante: {
        estudianteId,
        identificacion: estudiante.identificacion,
        nombre: [estudiante.nombre, estudiante.primerApellido, estudiante.segundoApellido].filter(Boolean).join(" "),
        correo: estudiante.correo,
        fotoUrl: estudiante.fotoUrl || null,
        fechaNacimiento: estudiante.fechaNacimiento,
        sexo: estudiante.sexo,
        telefono: estudiante.telefono,
        codigoCarnet: estudiante.codigoCarnet,
        nacionalidad: estudiante.nacionalidad,
        nombreEncargado: estudiante.nombreEncargado || null
      },
      anioLectivo: anio,
      configuracion,
      contacto: {
        centro: institucionResult.recordset[0]?.NombreComercial || institucionResult.recordset[0]?.Nombre || "Centro educativo",
        telefono: institucionResult.recordset[0]?.TelefonoPrincipal || null,
        whatsapp: institucionResult.recordset[0]?.WhatsAppContacto || null,
        correo: institucionResult.recordset[0]?.CorreoPrincipal || null
      },
      horario: horarioVista,
      calificaciones,
      boletas: boletasResult.recordset || [],
      ausencias: ausenciasResult.recordset,
      comunicaciones
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/foto", requireRoles("PADRE_FAMILIA"), (req, res, next) => {
  photoUpload.single("archivo")(req, res, (error: any) => {
    if (error) return badRequest(res, error.message || "No se pudo procesar la imagen");
    next();
  });
}, async (req, res, next) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const userId = getUserId(req, res);
    if (!userId) return;
    if (!req.file) return badRequest(res, "Seleccioná una imagen JPG, PNG o WEBP");
    if (!cloudinaryEnabled) return res.status(503).json({ ok: false, message: "La carga de fotos no está configurada para este centro educativo" });

    const pool = await getPool();
    const eligible = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("userId", sql.Int, userId)
      .query(`
        SELECT TOP 1 e.EstudianteId
        FROM dbo.Estudiante e
        INNER JOIN dbo.Usuario u
          ON LOWER(LTRIM(RTRIM(e.Correo))) = LOWER(LTRIM(RTRIM(u.Correo)))
        WHERE u.UsuarioId = @userId AND u.Activo = 1
          AND e.InstitucionId = @institucionId AND e.Activo = 1
          AND (e.FotoUrl IS NULL OR LTRIM(RTRIM(e.FotoUrl)) = N'');
      `);
    if (!eligible.recordset.length) return res.status(409).json({ ok: false, message: "No se encontró un estudiante sin foto asociado a esta cuenta en este centro" });

    const uploaded = await new Promise<any>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: `${env.cloudinary.folder}/estudiantes`, resource_type: "image" },
        (error, result) => error ? reject(error) : resolve(result)
      );
      streamifier.createReadStream(req.file!.buffer).pipe(stream);
    });
    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("userId", sql.Int, userId)
      .input("fotoUrl", sql.NVarChar(500), uploaded.secure_url)
      .query(`
        UPDATE e SET FotoUrl = @fotoUrl
        OUTPUT inserted.FotoUrl AS fotoUrl
        FROM dbo.Estudiante e
        INNER JOIN dbo.Usuario u
          ON LOWER(LTRIM(RTRIM(e.Correo))) = LOWER(LTRIM(RTRIM(u.Correo)))
        WHERE u.UsuarioId = @userId AND u.Activo = 1
          AND e.InstitucionId = @institucionId AND e.Activo = 1
          AND (e.FotoUrl IS NULL OR LTRIM(RTRIM(e.FotoUrl)) = N'');
      `);
    const fotoUrl = result.recordset[0]?.fotoUrl;
    if (!fotoUrl) return res.status(409).json({ ok: false, message: "No se encontró un estudiante sin foto asociado a esta cuenta en este centro" });
    return ok(res, { fotoUrl }, "Foto del estudiante guardada correctamente");
  } catch (error) {
    return next(error);
  }
});

export default router;
