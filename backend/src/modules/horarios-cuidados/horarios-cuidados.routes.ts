import { Router } from "express";
import ExcelJS from "exceljs";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware";
import { getPool, sql } from "../../config/database";
import { ok } from "../../utils/http";

const router = Router();
const ACCESS_ROLES = ["PROFESOR"];

router.use(requireAuth, requireRoles(...ACCESS_ROLES));

function institutionIdFrom(req: any, res: any) {
  const id = Number(req.auth?.institucionId || 0);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ ok: false, message: "El usuario debe conectarse a un centro educativo para crear horarios de cuido." });
    return null;
  }
  return id;
}

async function authorizeCommitteeAccess(req: any, res: any, pool: any, institucionId: number, anioLectivoId: number) {
  const usuarioId = positiveInt(req.auth?.usuarioId ?? req.auth?.userId ?? req.auth?.id);
  if (usuarioId) {
    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, anioLectivoId)
      .input("usuarioId", sql.Int, usuarioId)
      .query(`
        SELECT TOP 1 1 AS TieneAcceso
        FROM dbo.AsignacionDocente ad
        INNER JOIN dbo.Grupo g ON g.GrupoId=ad.GrupoId
        INNER JOIN dbo.Materia m ON m.MateriaId=ad.MateriaId
        INNER JOIN dbo.AnioLectivo a ON a.AnioLectivoId=ad.AnioLectivoId
        WHERE ad.InstitucionId=@institucionId AND ad.AnioLectivoId=@anioLectivoId
          AND ad.UsuarioId=@usuarioId AND ad.Activo=1 AND ad.TipoAsignacion=N'PROFESOR_MATERIA'
          AND g.InstitucionId=@institucionId AND g.Activo=1
          AND (g.Nombre LIKE N'%20-26%' OR g.Nivel LIKE N'%20-26%')
          AND m.InstitucionId=@institucionId
          AND m.Nombre COLLATE Latin1_General_CI_AI LIKE N'%comite%de%evaluacion%'
          AND a.Estado=N'Activo' AND a.Activo=1
      `);
    if (result.recordset?.length) return true;
  }
  res.status(403).json({ ok: false, message: "Solo los docentes asignados a 20-26 - Comité de Evaluación pueden abrir Horarios de Cuido." });
  return false;
}

function positiveInt(value: unknown) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseDate(value: unknown) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return { iso: `${match[1]}-${match[2]}-${match[3]}`, year, month, day, weekday: date.getUTCDay() === 0 ? 1 : date.getUTCDay() + 1 };
}

function cleanFilename(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
}

function sectionSortParts(group: any) {
  const name = String(group.Nombre || "");
  const match = name.match(/(\d+)\D+(\d+)/);
  if (match) return [Number(match[1]), Number(match[2]), name] as const;
  const level = String(group.Nivel || "").toLocaleLowerCase("es");
  const gradeByName: Record<string, number> = {
    primero: 1, primera: 1, segundo: 2, segunda: 2, tercero: 3, tercera: 3,
    cuarto: 4, cuarta: 4, quinto: 5, quinta: 5, sexto: 6, sexta: 6,
    septimo: 7, septima: 7, "sétimo": 7, "sétima": 7, octavo: 8, octava: 8,
    noveno: 9, novena: 9, decimo: 10, decima: 10, undecimo: 11, undecima: 11,
    duodecimo: 12, duodecima: 12
  };
  const folded = level.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const grade = Number(folded.match(/\d+/)?.[0] || gradeByName[folded] || 999);
  const section = Number(name.match(/\d+/)?.[0] || 0);
  return [grade, section, name] as const;
}

function compareGroups(a: any, b: any) {
  const left = sectionSortParts(a);
  const right = sectionSortParts(b);
  return left[0] - right[0] || left[1] - right[1] || left[2].localeCompare(right[2], "es", { numeric: true });
}

function fullName(item: any) {
  return [item.PrimerApellido || "", item.SegundoApellido || "", item.Nombre || ""]
    .join(" ").replace(/\s+/g, " ").trim();
}

function timeLabel(value: any) {
  if (value instanceof Date) return `${String(value.getUTCHours()).padStart(2, "0")}:${String(value.getUTCMinutes()).padStart(2, "0")}`;
  const raw = String(value || "");
  const match = raw.match(/(?:T|^)(\d{2}:\d{2})/);
  return match?.[1] || raw.slice(0, 5);
}

function formatDateLong(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("es-CR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" })
    .format(new Date(Date.UTC(year, month - 1, day))).toLocaleUpperCase("es-CR");
}

function formatTimeShort(value: any) {
  const raw = timeLabel(value);
  const [hourText, minute] = raw.split(":");
  const hour = Number(hourText);
  if (!Number.isFinite(hour)) return raw;
  const suffix = hour < 12 ? "a.m." : "p.m.";
  const hour12 = hour % 12 || 12;
  return `${hour12}:${minute || "00"} ${suffix}`;
}

function foldText(value: unknown) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toLocaleUpperCase("es-CR");
}

async function reconstructConfigFromExcel(pool: any, institucionId: number, anioLectivoId: number, archivoExcel: Buffer, fechaResumen: string) {
  const [periodResult, blockResult, mappingResult] = await Promise.all([
    pool.request().input("anioLectivoId", sql.Int, anioLectivoId).query(`SELECT PeriodoId, Nombre FROM dbo.Periodo WHERE AnioLectivoId=@anioLectivoId ORDER BY NumeroOrden, PeriodoId`),
    pool.request().input("institucionId", sql.Int, institucionId).query(`SELECT BloqueHorarioId, Nombre, OrdenVisual FROM dbo.BloqueHorario WHERE InstitucionId=@institucionId`),
    pool.request().input("institucionId", sql.Int, institucionId).input("anioLectivoId", sql.Int, anioLectivoId).query(`
      SELECT gm.GrupoId, gm.MateriaId, gm.PeriodoId, g.Nombre AS GrupoNombre, g.Nivel AS GrupoNivel, m.Nombre AS MateriaNombre
      FROM dbo.GrupoMateria gm
      INNER JOIN dbo.Grupo g ON g.GrupoId=gm.GrupoId
      INNER JOIN dbo.Materia m ON m.MateriaId=gm.MateriaId
      WHERE g.InstitucionId=@institucionId AND g.AnioLectivoId=@anioLectivoId
        AND m.InstitucionId=@institucionId
    `)
  ]);
  const periods = periodResult.recordset || [];
  const blocks = blockResult.recordset || [];
  const mappings = mappingResult.recordset || [];
  const dateOptions = String(fechaResumen || "").split(",").map((value) => value.trim()).filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(archivoExcel) as any);
  const sheet = workbook.worksheets[0];
  if (!sheet) return null;

  const lines = new Map<string, any>();
  let current: { periodoId: number; pruebas: string[]; fecha: string; bloqueIds: number[] | null; hasHeader: boolean } | null = null;
  for (let rowIndex = 1; rowIndex <= sheet.rowCount; rowIndex += 1) {
    const row = sheet.getRow(rowIndex);
    const first = String(row.getCell(1).text || row.getCell(1).value || "").trim();
    if (!first) continue;
    const normalizedFirst = foldText(first);
    if (normalizedFirst.startsWith("HORARIO CUIDO ")) {
      const match = first.match(/^HORARIO CUIDO\s+(.+?)\s+PRUEBAS?,\s+(.+)$/i);
      if (!match) { current = null; continue; }
      const proofText = foldText(match[1]);
      const pruebas = ["I", "II"].filter((proof) => new RegExp(`(^|\\W)${proof}(\\W|$)`).test(proofText));
      const periodText = foldText(match[2]);
      const period = [...periods].sort((a: any, b: any) => String(b.Nombre).length - String(a.Nombre).length)
        .find((item: any) => periodText.includes(foldText(item.Nombre)));
      current = period && pruebas.length ? { periodoId: Number(period.PeriodoId), pruebas, fecha: "", bloqueIds: null, hasHeader: false } : null;
      continue;
    }
    if (!current) continue;
    if (!current.fecha) {
      const date = dateOptions.find((candidate) => foldText(formatDateLong(candidate)) === normalizedFirst);
      if (date) current.fecha = date;
      continue;
    }
    if (!current.bloqueIds) {
      const lessonNames = first.split("·")[0].trim().split(/\s+Y\s+/i).map(foldText);
      const matchedBlocks = lessonNames.map((name) => blocks.find((block: any) => foldText(block.Nombre) === name));
      if (matchedBlocks.length && matchedBlocks.every(Boolean)) {
        current.bloqueIds = matchedBlocks.map((block: any) => Number(block.BloqueHorarioId));
      }
      continue;
    }
    if (normalizedFirst === "ASIGNATURA") { current.hasHeader = true; continue; }
    if (!current.hasHeader || !current.bloqueIds) continue;
    const groupName = String(row.getCell(2).text || row.getCell(2).value || "").trim();
    if (!groupName) continue;
    const subjectName = first;
    const mapping = mappings.find((item: any) => foldText(item.GrupoNombre) === foldText(groupName)
      && foldText(item.MateriaNombre) === foldText(subjectName)
      && (item.PeriodoId == null || Number(item.PeriodoId) === current?.periodoId));
    if (!mapping) continue;
    const sortedBlockIds = [...current.bloqueIds].sort((a, b) => Number(blocks.find((item: any) => Number(item.BloqueHorarioId) === a)?.OrdenVisual || a) - Number(blocks.find((item: any) => Number(item.BloqueHorarioId) === b)?.OrdenVisual || b) || a - b);
    const key = `${current.periodoId}|${current.pruebas.join("+")}|${current.fecha}|${sortedBlockIds.join(",")}|${Number(mapping.MateriaId)}`;
    if (!lines.has(key)) lines.set(key, { periodoId: current.periodoId, pruebas: current.pruebas, fecha: current.fecha, materiaId: Number(mapping.MateriaId), bloqueIds: sortedBlockIds, grupoIds: [] });
    const line = lines.get(key);
    if (!line.grupoIds.includes(Number(mapping.GrupoId))) line.grupoIds.push(Number(mapping.GrupoId));
  }
  return lines.size ? { anioLectivoId, lineas: [...lines.values()] } : null;
}

router.get("/bootstrap", async (req, res) => {
  try {
    const institucionId = institutionIdFrom(req, res);
    if (!institucionId) return;
    const pool = await getPool();
    const yearResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT TOP 1 AnioLectivoId, Nombre
      FROM dbo.AnioLectivo
      WHERE InstitucionId = @institucionId AND Estado = N'Activo' AND Activo = 1
      ORDER BY FechaInicio DESC, AnioLectivoId DESC
    `);
    const year = yearResult.recordset[0];
    if (!year) return res.status(409).json({ ok: false, message: "No hay un año lectivo activo para el centro educativo." });
    if (!await authorizeCommitteeAccess(req, res, pool, institucionId, Number(year.AnioLectivoId))) return;

    const periodsResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, Number(year.AnioLectivoId))
      .query(`
        SELECT PeriodoId, AnioLectivoId, Nombre, NumeroOrden, FechaInicio, FechaFin
        FROM dbo.Periodo
        WHERE AnioLectivoId = @anioLectivoId AND Estado = N'Activo' AND Activo = 1
        ORDER BY NumeroOrden, PeriodoId
      `);
    const periods = periodsResult.recordset || [];
    const blocksResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT BloqueHorarioId, Nombre, HoraInicio, HoraFin, OrdenVisual
      FROM dbo.BloqueHorario
      WHERE InstitucionId = @institucionId
      ORDER BY OrdenVisual, HoraInicio, BloqueHorarioId
    `);
    const mappingResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, Number(year.AnioLectivoId))
      .query(`
        SELECT DISTINCT
          gm.GrupoMateriaId, gm.GrupoId, gm.MateriaId, gm.PeriodoId,
          g.Nombre AS GrupoNombre, g.Nivel AS GrupoNivel,
          m.Nombre AS MateriaNombre
        FROM dbo.GrupoMateria gm
        INNER JOIN dbo.Grupo g ON g.GrupoId = gm.GrupoId
        INNER JOIN dbo.Materia m ON m.MateriaId = gm.MateriaId
        WHERE g.InstitucionId = @institucionId
          AND g.AnioLectivoId = @anioLectivoId AND g.Activo = 1
          AND m.InstitucionId = @institucionId AND m.Activa = 1
          AND gm.Activo = 1
          AND (gm.PeriodoId IS NULL OR EXISTS (
            SELECT 1 FROM dbo.Periodo p
            WHERE p.PeriodoId = gm.PeriodoId AND p.AnioLectivoId = @anioLectivoId
              AND p.Estado = N'Activo' AND p.Activo = 1
          ))
        ORDER BY g.Nivel, g.Nombre, m.Nombre
      `);

    return ok(res, {
      anio: { AnioLectivoId: Number(year.AnioLectivoId), Nombre: String(year.Nombre) },
      periodos: periods,
      bloques: blocksResult.recordset || [],
      gruposMaterias: mappingResult.recordset || []
    });
  } catch (error) {
    console.error("Error al preparar Horarios de Cuido:", error);
    return res.status(500).json({ ok: false, message: "No se pudieron cargar los datos para Horarios de Cuido." });
  }
});

router.get("/historial", async (req, res) => {
  try {
    const institucionId = institutionIdFrom(req, res);
    if (!institucionId) return;
    const pool = await getPool();
    const yearResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT TOP 1 AnioLectivoId
      FROM dbo.AnioLectivo
      WHERE InstitucionId=@institucionId AND Estado=N'Activo' AND Activo=1
      ORDER BY FechaInicio DESC, AnioLectivoId DESC
    `);
    const activeYearId = Number(yearResult.recordset[0]?.AnioLectivoId || 0);
    if (!activeYearId) return res.status(409).json({ ok: false, message: "No hay un año lectivo activo para consultar los horarios guardados." });
    if (!await authorizeCommitteeAccess(req, res, pool, institucionId, activeYearId)) return;
    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("activeYearId", sql.Int, activeYearId)
      .query(`
      SELECT
        h.HorarioCuidoGeneracionId,
        h.AnioLectivoId,
        a.Nombre AS AnioNombre,
        h.PeriodoResumen,
        h.PruebaResumen,
        h.DatosJson,
        h.FechaPruebaResumen,
        h.TotalLineas,
        h.NombreArchivo,
        h.CreatedAt,
        LTRIM(RTRIM(CONCAT(ISNULL(u.PrimerApellido, N''), N' ', ISNULL(u.SegundoApellido, N''), N' ', ISNULL(u.Nombre, N'')))) AS CreadoPor,
        CONVERT(bit, CASE WHEN h.AnioLectivoId=@activeYearId THEN 1 ELSE 0 END) AS PuedeEditar
      FROM dbo.HorarioCuidoGeneracion h
      INNER JOIN dbo.AnioLectivo a ON a.AnioLectivoId=h.AnioLectivoId
      INNER JOIN dbo.Usuario u ON u.UsuarioId=h.CreadoPorUsuarioId
      WHERE h.InstitucionId=@institucionId
      ORDER BY h.CreatedAt DESC, h.HorarioCuidoGeneracionId DESC
    `);
    const blockResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT BloqueHorarioId, Nombre
      FROM dbo.BloqueHorario
      WHERE InstitucionId=@institucionId
    `);
    const blockNames = new Map<number, string>((blockResult.recordset || []).map((row: any) => [Number(row.BloqueHorarioId), String(row.Nombre || "")]));
    const history = (result.recordset || []).map((row: any) => {
      let ids: number[] = [];
      try {
        const config = row.DatosJson ? JSON.parse(String(row.DatosJson)) : null;
        const lines = Array.isArray(config?.lineas) ? config.lineas : [];
        const uniqueIds = new Set<number>();
        for (const line of lines) {
          if (!Array.isArray(line?.bloqueIds)) continue;
          for (const rawId of line.bloqueIds) {
            const id = Number(rawId);
            if (Number.isInteger(id) && id > 0) uniqueIds.add(id);
          }
        }
        ids = [...uniqueIds];
      } catch { /* Older saved records may not have a readable configuration. */ }
      const safeRow = { ...row };
      delete safeRow.DatosJson;
      return {
        ...safeRow,
        LeccionesResumen: ids.map((id) => blockNames.get(id) || `Lección ${id}`).join(", ")
      };
    });
    return ok(res, history);
  } catch (error) {
    console.error("Error al listar horarios de cuido guardados:", error);
    return res.status(500).json({ ok: false, message: "No se pudo cargar el historial de horarios de cuido. Verificá que se haya aplicado el script de historial." });
  }
});

router.get("/historial/:id/configuracion", async (req, res) => {
  try {
    const institucionId = institutionIdFrom(req, res);
    if (!institucionId) return;
    const id = positiveInt(req.params.id);
    if (!id) return res.status(400).json({ ok: false, message: "El horario solicitado no es válido." });
    const pool = await getPool();
    const yearResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT TOP 1 AnioLectivoId FROM dbo.AnioLectivo
      WHERE InstitucionId=@institucionId AND Estado=N'Activo' AND Activo=1
      ORDER BY FechaInicio DESC, AnioLectivoId DESC
    `);
    const activeYearId = Number(yearResult.recordset[0]?.AnioLectivoId || 0);
    if (!activeYearId) return res.status(409).json({ ok: false, message: "No hay un año lectivo activo para editar horarios." });
    if (!await authorizeCommitteeAccess(req, res, pool, institucionId, activeYearId)) return;
    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .input("activeYearId", sql.Int, activeYearId)
      .query(`
        SELECT TOP 1 AnioLectivoId, DatosJson, ArchivoExcel, FechaPruebaResumen
        FROM dbo.HorarioCuidoGeneracion
        WHERE HorarioCuidoGeneracionId=@id AND InstitucionId=@institucionId
      `);
    const saved = result.recordset[0];
    if (!saved) return res.status(404).json({ ok: false, message: "No se encontró el horario guardado." });
    if (Number(saved.AnioLectivoId) !== activeYearId) return res.status(409).json({ ok: false, message: "Los horarios de años lectivos anteriores son de consulta y no se pueden editar." });
    let lineas: any[] | null = null;
    try { lineas = saved.DatosJson ? JSON.parse(String(saved.DatosJson))?.lineas || null : null; } catch { lineas = null; }
    if (!lineas && saved.ArchivoExcel) {
      const reconstructed = await reconstructConfigFromExcel(pool, institucionId, activeYearId, Buffer.from(saved.ArchivoExcel), String(saved.FechaPruebaResumen || ""));
      lineas = reconstructed?.lineas || null;
    }
    return ok(res, { anioLectivoId: activeYearId, lineas });
  } catch (error) {
    console.error("Error al leer la configuración del horario de cuido:", error);
    if (Number((error as any)?.number) === 207) return res.status(500).json({ ok: false, message: "Falta aplicar la actualización SQL de edición de Horarios de Cuido." });
    return res.status(500).json({ ok: false, message: "No se pudo cargar la configuración del horario." });
  }
});

router.delete("/historial/:id", async (req, res) => {
  try {
    const institucionId = institutionIdFrom(req, res);
    if (!institucionId) return;
    const id = positiveInt(req.params.id);
    if (!id) return res.status(400).json({ ok: false, message: "El horario solicitado no es válido." });
    const pool = await getPool();
    const yearResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT TOP 1 AnioLectivoId FROM dbo.AnioLectivo
      WHERE InstitucionId=@institucionId AND Estado=N'Activo' AND Activo=1
      ORDER BY FechaInicio DESC, AnioLectivoId DESC
    `);
    const activeYearId = Number(yearResult.recordset[0]?.AnioLectivoId || 0);
    if (!activeYearId) return res.status(409).json({ ok: false, message: "No hay un año lectivo activo para administrar horarios." });
    if (!await authorizeCommitteeAccess(req, res, pool, institucionId, activeYearId)) return;
    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .input("activeYearId", sql.Int, activeYearId)
      .query(`
        DELETE FROM dbo.HorarioCuidoGeneracion
        WHERE HorarioCuidoGeneracionId=@id AND InstitucionId=@institucionId AND AnioLectivoId=@activeYearId;
        SELECT @@ROWCOUNT AS Eliminados;
      `);
    if (!Number(result.recordset?.[0]?.Eliminados || 0)) return res.status(409).json({ ok: false, message: "El horario no existe en este centro o pertenece a un año cerrado; solo se permite consultar." });
    return ok(res, { eliminado: true });
  } catch (error) {
    console.error("Error al eliminar un horario de cuido:", error);
    return res.status(500).json({ ok: false, message: "No se pudo eliminar el horario guardado." });
  }
});

router.get("/historial/:id/excel", async (req, res) => {
  try {
    const institucionId = institutionIdFrom(req, res);
    if (!institucionId) return;
    const id = positiveInt(req.params.id);
    if (!id) return res.status(400).json({ ok: false, message: "El horario solicitado no es válido." });
    const pool = await getPool();
    const yearResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT TOP 1 AnioLectivoId
      FROM dbo.AnioLectivo
      WHERE InstitucionId=@institucionId AND Estado=N'Activo' AND Activo=1
      ORDER BY FechaInicio DESC, AnioLectivoId DESC
    `);
    const activeYearId = Number(yearResult.recordset[0]?.AnioLectivoId || 0);
    if (!activeYearId) return res.status(409).json({ ok: false, message: "No hay un año lectivo activo para consultar los horarios guardados." });
    if (!await authorizeCommitteeAccess(req, res, pool, institucionId, activeYearId)) return;
    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`SELECT TOP 1 NombreArchivo, ArchivoExcel FROM dbo.HorarioCuidoGeneracion WHERE HorarioCuidoGeneracionId=@id AND InstitucionId=@institucionId`);
    const saved = result.recordset[0];
    if (!saved) return res.status(404).json({ ok: false, message: "No se encontró el horario guardado." });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    const savedFilename = String(saved.NombreArchivo || "horario-de-cuido.xlsx").replace(/["\\]/g, "_");
    res.setHeader("Content-Disposition", `attachment; filename="${savedFilename}"`);
    return res.status(200).send(Buffer.from(saved.ArchivoExcel));
  } catch (error) {
    console.error("Error al abrir un horario de cuido guardado:", error);
    return res.status(500).json({ ok: false, message: "No se pudo abrir el horario de cuido guardado." });
  }
});

router.post("/generar", async (req, res) => {
  try {
    const institucionId = institutionIdFrom(req, res);
    if (!institucionId) return;
    const creadoPorUsuarioId = positiveInt(req.auth?.usuarioId ?? req.auth?.userId ?? req.auth?.id);
    if (!creadoPorUsuarioId) return res.status(400).json({ ok: false, message: "No se pudo identificar al docente que genera el horario." });
    const anioLectivoId = positiveInt(req.body?.anioLectivoId);
    const generacionId = req.body?.generacionId == null ? null : positiveInt(req.body.generacionId);
    if (req.body?.generacionId != null && !generacionId) return res.status(400).json({ ok: false, message: "El horario que querés actualizar no es válido." });
    const lines = Array.isArray(req.body?.lineas) ? req.body.lineas : [];
    if (!anioLectivoId || !lines.length || lines.length > 100) {
      return res.status(400).json({ ok: false, message: "Agregá al menos una asignación válida (máximo 100 líneas)." });
    }

    const normalized: any[] = [];
    const persistedLines: any[] = [];
    for (const [index, raw] of lines.entries()) {
      const periodoId = positiveInt(raw?.periodoId);
      const pruebasRaw = Array.isArray(raw?.pruebas) ? raw.pruebas : [raw?.prueba];
      const pruebas = [...new Set(pruebasRaw.map((value: any) => String(value || "").trim()).filter(Boolean))];
      const date = parseDate(raw?.fecha);
      const materiaId = positiveInt(raw?.materiaId);
      // Accept 0 as a block ID too: legacy catalogs can use it for the first lesson.
      // The institution-scoped blockMap check below still rejects IDs outside this center.
      const bloqueIds = Array.isArray(raw?.bloqueIds)
        ? [...new Set(raw.bloqueIds.map(Number).filter((id: number) => Number.isInteger(id) && id >= 0))] as number[]
        : [];
      const grupoIds = Array.isArray(raw?.grupoIds) ? [...new Set(raw.grupoIds.map(positiveInt).filter(Boolean))] as number[] : [];
      if (pruebas.length !== 1 || pruebas.some((prueba: string) => !["I", "II"].includes(prueba))) {
        return res.status(400).json({ ok: false, message: `La línea ${index + 1} debe tener exactamente un número de prueba: I Primera o II Segunda.` });
      }
      if (!periodoId || !date || !materiaId || !bloqueIds.length || !grupoIds.length) {
        return res.status(400).json({ ok: false, message: `Completá período, prueba, fecha, lecciones, materia y al menos una sección en la línea ${index + 1}.` });
      }
      const prueba = pruebas[0];
      persistedLines.push({ periodoId, prueba, fecha: date.iso, materiaId, bloqueIds, grupoIds });
      normalized.push({ periodoId, prueba, date, materiaId, bloqueIds, grupoIds, sourceLineIndex: index });
    }

    const pool = await getPool();
    const yearResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, anioLectivoId)
      .query(`SELECT TOP 1 AnioLectivoId, Nombre FROM dbo.AnioLectivo WHERE AnioLectivoId=@anioLectivoId AND InstitucionId=@institucionId AND Estado=N'Activo' AND Activo=1`);
    const year = yearResult.recordset[0];
    if (!year) return res.status(409).json({ ok: false, message: "El año lectivo dejó de estar activo. Actualizá la pantalla y volvé a intentarlo." });
    if (!await authorizeCommitteeAccess(req, res, pool, institucionId, anioLectivoId)) return;
    if (generacionId) {
      const existing = await pool.request()
        .input("id", sql.Int, generacionId)
        .input("institucionId", sql.Int, institucionId)
        .input("anioLectivoId", sql.Int, anioLectivoId)
        .query(`SELECT TOP 1 HorarioCuidoGeneracionId FROM dbo.HorarioCuidoGeneracion WHERE HorarioCuidoGeneracionId=@id AND InstitucionId=@institucionId AND AnioLectivoId=@anioLectivoId`);
      if (!existing.recordset?.length) return res.status(409).json({ ok: false, message: "El horario ya no pertenece al año lectivo activo y no puede editarse." });
    }

    const activePeriodsResult = await pool.request().input("anioLectivoId", sql.Int, anioLectivoId).query(`
      SELECT PeriodoId, Nombre, NumeroOrden
      FROM dbo.Periodo
      WHERE AnioLectivoId=@anioLectivoId AND Estado=N'Activo' AND Activo=1
      ORDER BY NumeroOrden, PeriodoId
    `);
    const periodMap = new Map<number, any>((activePeriodsResult.recordset || []).map((period: any) => [Number(period.PeriodoId), period]));
    if (normalized.some((line) => !periodMap.has(line.periodoId))) {
      return res.status(409).json({ ok: false, message: "Cada línea debe usar un período activo del año lectivo." });
    }

    const blockResult = await pool.request().input("institucionId", sql.Int, institucionId).query(`
      SELECT BloqueHorarioId, Nombre, HoraInicio, HoraFin, OrdenVisual
      FROM dbo.BloqueHorario WHERE InstitucionId=@institucionId
      ORDER BY OrdenVisual, HoraInicio, BloqueHorarioId
    `);
    const blockMap = new Map<number, any>((blockResult.recordset || []).map((block: any) => [Number(block.BloqueHorarioId), block]));
    if (normalized.some((line) => line.bloqueIds.some((id: number) => !blockMap.has(id)))) {
      return res.status(400).json({ ok: false, message: "Una de las lecciones seleccionadas no pertenece al centro educativo." });
    }

    const mappingResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, anioLectivoId)
      .query(`
        SELECT DISTINCT gm.GrupoId, gm.MateriaId, gm.PeriodoId,
          g.Nombre AS GrupoNombre, g.Nivel AS GrupoNivel, m.Nombre AS MateriaNombre
        FROM dbo.GrupoMateria gm
        INNER JOIN dbo.Grupo g ON g.GrupoId=gm.GrupoId
        INNER JOIN dbo.Materia m ON m.MateriaId=gm.MateriaId
        WHERE g.InstitucionId=@institucionId AND g.AnioLectivoId=@anioLectivoId AND g.Activo=1
          AND m.InstitucionId=@institucionId AND m.Activa=1 AND gm.Activo=1
          AND (gm.PeriodoId IS NULL OR gm.PeriodoId IN (SELECT PeriodoId FROM dbo.Periodo WHERE AnioLectivoId=@anioLectivoId AND Estado=N'Activo' AND Activo=1))
      `);
    const mappings = mappingResult.recordset || [];
    const mappingFor = (periodId: number, groupId: number, subjectId: number) => mappings.some((mapping: any) =>
      Number(mapping.GrupoId) === groupId && Number(mapping.MateriaId) === subjectId &&
      (mapping.PeriodoId == null || Number(mapping.PeriodoId) === periodId)
    );
    for (const [index, line] of normalized.entries()) {
      if (line.grupoIds.some((groupId: number) => !mappingFor(line.periodoId, groupId, line.materiaId))) {
        return res.status(400).json({ ok: false, message: `La materia o una sección de la línea ${index + 1} no corresponde al período seleccionado.` });
      }
    }
    for (let firstIndex = 0; firstIndex < normalized.length; firstIndex += 1) {
      const first = normalized[firstIndex];
      for (let secondIndex = firstIndex + 1; secondIndex < normalized.length; secondIndex += 1) {
        const second = normalized[secondIndex];
        if (first.sourceLineIndex === second.sourceLineIndex || first.date.iso !== second.date.iso) continue;
        const sameGroup = first.grupoIds.some((groupId: number) => second.grupoIds.includes(groupId));
        const sameLesson = first.bloqueIds.some((blockId: number) => second.bloqueIds.includes(blockId));
        if (sameGroup && sameLesson) {
          const groupId = first.grupoIds.find((value: number) => second.grupoIds.includes(value));
          const blockId = first.bloqueIds.find((value: number) => second.bloqueIds.includes(value));
          const groupName = mappings.find((mapping: any) => Number(mapping.GrupoId) === groupId)?.GrupoNombre || `sesión ${groupId}`;
          const blockName = blockMap.get(blockId)?.Nombre || `lección ${blockId}`;
          return res.status(409).json({ ok: false, message: `La sesión ${groupName} ya tiene otro examen el ${first.date.iso} en la lección ${blockName} (líneas ${first.sourceLineIndex + 1} y ${second.sourceLineIndex + 1}). Cambiá el día o la lección.` });
        }
      }
    }

    const assignmentsResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, anioLectivoId)
      .query(`
        SELECT DISTINCT ad.GrupoId, ad.PeriodoId, ad.MateriaId, ad.UsuarioId,
          u.Nombre, u.PrimerApellido, u.SegundoApellido
        FROM dbo.AsignacionDocente ad
        INNER JOIN dbo.Usuario u ON u.UsuarioId=ad.UsuarioId AND u.Activo=1
        WHERE ad.InstitucionId=@institucionId AND ad.AnioLectivoId=@anioLectivoId
          AND ad.Activo=1 AND ad.TipoAsignacion=N'PROFESOR_MATERIA'
          AND (ad.PeriodoId IS NULL OR ad.PeriodoId IN (SELECT PeriodoId FROM dbo.Periodo WHERE AnioLectivoId=@anioLectivoId AND Estado=N'Activo' AND Activo=1))
      `);
    const assignments = assignmentsResult.recordset || [];

    const schedulesResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, anioLectivoId)
      .query(`
        SELECT DISTINCT
          g.GrupoId, p.PeriodoId, hg.BloqueHorarioId, hg.DiaSemana,
          ad.MateriaId, ad.UsuarioId, u.Nombre, u.PrimerApellido, u.SegundoApellido
        FROM dbo.HorarioGrupo hg
        INNER JOIN dbo.GrupoMateria gm ON gm.GrupoMateriaId=hg.GrupoMateriaId AND gm.Activo=1
        INNER JOIN dbo.Grupo g ON g.GrupoId=gm.GrupoId AND g.Activo=1
        INNER JOIN dbo.Periodo p
          ON p.AnioLectivoId=g.AnioLectivoId AND p.Estado=N'Activo' AND p.Activo=1
         AND (gm.PeriodoId IS NULL OR gm.PeriodoId=p.PeriodoId)
        INNER JOIN dbo.AsignacionDocente ad
          ON ad.InstitucionId=@institucionId AND ad.GrupoId=gm.GrupoId AND ad.MateriaId=gm.MateriaId
         AND ad.AnioLectivoId=g.AnioLectivoId AND ad.Activo=1 AND ad.TipoAsignacion=N'PROFESOR_MATERIA'
         AND (ad.PeriodoId=p.PeriodoId OR ad.PeriodoId IS NULL)
        INNER JOIN dbo.Usuario u ON u.UsuarioId=ad.UsuarioId AND u.Activo=1
        WHERE g.InstitucionId=@institucionId AND g.AnioLectivoId=@anioLectivoId
          AND hg.Activo=1
      `);
    const schedules = schedulesResult.recordset || [];

    const blocksByProof = new Map<string, any>();
    for (const line of normalized) {
      const sortedBlockIds = [...line.bloqueIds].sort((a: number, b: number) => Number(blockMap.get(a)?.OrdenVisual || a) - Number(blockMap.get(b)?.OrdenVisual || b) || a - b);
      const blockKey = `${line.periodoId}|${line.date.iso}|${sortedBlockIds.join(",")}`;
      if (!blocksByProof.has(blockKey)) {
        blocksByProof.set(blockKey, { key: blockKey, periodoId: line.periodoId, fecha: line.date.iso, weekday: line.date.weekday, bloqueIds: sortedBlockIds, proofs: new Map<string, any>() });
      }
      const baseBlock = blocksByProof.get(blockKey);
      if (!baseBlock.proofs.has(line.prueba)) baseBlock.proofs.set(line.prueba, { items: [], itemKeys: new Set<string>(), groups: new Map<number, any>() });
      const proofBlock = baseBlock.proofs.get(line.prueba);
      for (const groupId of line.grupoIds) {
        const mapping = mappings.find((item: any) => Number(item.GrupoId) === groupId && Number(item.MateriaId) === line.materiaId && (item.PeriodoId == null || Number(item.PeriodoId) === line.periodoId));
        const group = { GrupoId: groupId, Nombre: String(mapping.GrupoNombre || ""), Nivel: mapping.GrupoNivel || "" };
        if (!proofBlock.groups.has(groupId)) proofBlock.groups.set(groupId, group);
        const itemKey = `${groupId}|${line.materiaId}`;
        if (!proofBlock.itemKeys.has(itemKey)) {
          proofBlock.itemKeys.add(itemKey);
          proofBlock.items.push({ materiaId: line.materiaId, materiaNombre: String(mapping.MateriaNombre || ""), grupoId: groupId, grupoNombre: group.Nombre });
        }
      }
    }

    // Keep each table assigned to exactly one prueba. Lines of the same
    // prueba, date and lesson block are grouped together.
    const blockGroups = new Map<string, any>();
    for (const baseBlock of blocksByProof.values()) {
      for (const prueba of ["I", "II"]) {
        const proofBlock = baseBlock.proofs.get(prueba);
        if (!proofBlock?.items.length) continue;
        const signature = [...proofBlock.itemKeys].sort().join(",");
        const key = `${baseBlock.key}|${prueba}|${signature}`;
        blockGroups.set(key, {
          key,
          periodoId: baseBlock.periodoId,
          pruebas: new Set<string>([prueba]),
          fecha: baseBlock.fecha,
          weekday: baseBlock.weekday,
          bloqueIds: baseBlock.bloqueIds,
          items: proofBlock.items,
          groups: proofBlock.groups
        });
      }
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Profe360";
    workbook.created = new Date();
    const sheet = workbook.addWorksheet("Horarios de cuido", {
      // Leave paper size at ExcelJS's default. PaperSize is a TypeScript enum
      // but is not present in the runtime export in the installed package.
      pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.25, right: 0.25, top: 0.45, bottom: 0.45, header: 0.2, footer: 0.2 } }
    });
    sheet.columns = [
      { key: "materia", width: 32 },
      { key: "seccion", width: 13 },
      { key: "aula", width: 10 },
      { key: "aplicador", width: 48 }
    ];
    const sortedBlocks = [...blockGroups.values()].sort((a, b) => a.fecha.localeCompare(b.fecha) || a.bloqueIds[0] - b.bloqueIds[0] || a.periodoId - b.periodoId);
    const teacherReservationsByDate = new Map<string, Array<{ teacherId: number; bloqueIds: number[] }>>();
    for (const [blockIndex, block] of sortedBlocks.entries()) {
      if (blockIndex) sheet.addRow([]);
      const period = periodMap.get(block.periodoId);
      const periodLabel = String(period?.Nombre || `Período ${block.periodoId}`).toLocaleUpperCase("es-CR");
      const orderedPruebas = ["I", "II"].filter((prueba) => block.pruebas.has(prueba));
      const pruebaLabel = orderedPruebas.map((prueba) => `${prueba} ${prueba === "I" ? "PRIMERA" : "SEGUNDA"}`).join(" Y ");
      const title = `HORARIO CUIDO ${pruebaLabel} ${orderedPruebas.length > 1 ? "PRUEBAS" : "PRUEBA"}, ${periodLabel} ${year.Nombre}`;
      const firstTitleRow = sheet.addRow([title]);
      sheet.mergeCells(firstTitleRow.number, 1, firstTitleRow.number, 4);
      firstTitleRow.height = 26;
      firstTitleRow.getCell(1).font = { bold: true, size: 16, color: { argb: "FF12365A" } };
      firstTitleRow.getCell(1).alignment = { horizontal: "center", vertical: "middle", wrapText: true };

      const dateRow = sheet.addRow([formatDateLong(block.fecha)]);
      sheet.mergeCells(dateRow.number, 1, dateRow.number, 4);
      dateRow.height = 23;
      dateRow.getCell(1).font = { bold: true, size: 13, color: { argb: "FF12365A" } };
      dateRow.getCell(1).alignment = { horizontal: "center", vertical: "middle" };

      const blockNames = block.bloqueIds.map((id: number) => String(blockMap.get(id)?.Nombre || `Lección ${id}`));
      const blockTimes = block.bloqueIds.map((id: number) => formatTimeShort(blockMap.get(id)?.HoraInicio));
      const lessonText = blockNames.join(" Y ").toLocaleUpperCase("es-CR");
      const timeText = [...new Set(blockTimes)].join(" Y ");
      const timeRow = sheet.addRow([`${lessonText}${timeText ? ` · ${timeText}` : ""}`]);
      sheet.mergeCells(timeRow.number, 1, timeRow.number, 4);
      timeRow.height = 22;
      timeRow.getCell(1).font = { bold: true, size: 12, color: { argb: "FF12365A" } };
      timeRow.getCell(1).alignment = { horizontal: "center", vertical: "middle" };

      const header = sheet.addRow(["Asignatura", "Sec", "Aula", "Aplicador"]);
      header.height = 22;
      header.eachCell((cell) => {
        cell.font = { bold: true, size: 12, color: { argb: "FF102A43" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } };
        cell.alignment = { horizontal: "center", vertical: "middle" };
        cell.border = { bottom: { style: "thin", color: { argb: "FF9CA3AF" } } };
      });

      const orderedGroups = [...block.groups.values()].sort(compareGroups);
      const roomByGroup = new Map<number, number>();
      orderedGroups.forEach((group: any, index: number) => roomByGroup.set(Number(group.GrupoId), index + 1));
      const targets: any[] = [...new Map<string, any>(block.items.map((item: any) => [`${item.grupoId}|${item.materiaId}`, item] as [string, any])).values()];
      const candidatesByTarget = new Map<string, { rows: any[]; scheduled: boolean; item: any; examTeacherIds: Set<number> }>();
      const priorReservations = teacherReservationsByDate.get(block.fecha) || [];
      const isReservedForOverlappingLessons = (teacherId: number) => priorReservations.some((reservation) =>
        reservation.teacherId === teacherId && reservation.bloqueIds.some((blockId) => block.bloqueIds.includes(blockId))
      );
      for (const item of targets) {
        const targetKey = `${item.grupoId}|${item.materiaId}`;
        const examTeacherIds = new Set<number>(assignments
          .filter((row: any) => Number(row.GrupoId) === Number(item.grupoId)
            && Number(row.MateriaId) === Number(item.materiaId)
            && (row.PeriodoId == null || Number(row.PeriodoId) === block.periodoId))
          .map((row: any) => Number(row.UsuarioId)));
        const scheduled = schedules.filter((row: any) => Number(row.GrupoId) === Number(item.grupoId)
          && Number(row.PeriodoId) === block.periodoId
          && Number(row.DiaSemana) === block.weekday
          && block.bloqueIds.includes(Number(row.BloqueHorarioId))
          && !examTeacherIds.has(Number(row.UsuarioId))
          && !isReservedForOverlappingLessons(Number(row.UsuarioId)));
        const source = scheduled.length ? scheduled : assignments.filter((row: any) => Number(row.GrupoId) === Number(item.grupoId)
          && (row.PeriodoId == null || Number(row.PeriodoId) === block.periodoId)
          && Number(row.MateriaId) !== Number(item.materiaId)
          && !isReservedForOverlappingLessons(Number(row.UsuarioId)));
        const candidates = [...new Map(source.map((row: any) => [Number(row.UsuarioId), row])).values()]
          .sort((a: any, b: any) => fullName(a).localeCompare(fullName(b), "es"));
        candidatesByTarget.set(targetKey, { rows: candidates, scheduled: scheduled.length > 0, item, examTeacherIds });
      }

      // Keep each teacher on at most one simultaneous exam assignment. The
      // matching prioritizes targets with fewer available teachers.
      const teacherOwner = new Map<number, string>();
      const primaryTeacher = new Map<string, any>();
      const matchingOrder = [...targets].sort((a: any, b: any) => {
        const aKey = `${a.grupoId}|${a.materiaId}`;
        const bKey = `${b.grupoId}|${b.materiaId}`;
        const choiceDifference = (candidatesByTarget.get(aKey)?.rows.length || 0) - (candidatesByTarget.get(bKey)?.rows.length || 0);
        return choiceDifference || compareGroups(block.groups.get(a.grupoId), block.groups.get(b.grupoId)) || a.materiaNombre.localeCompare(b.materiaNombre, "es");
      });
      const assignPrimary = (targetKey: string, seenTeachers: Set<number>): boolean => {
        const candidates = candidatesByTarget.get(targetKey)?.rows || [];
        for (const teacher of candidates) {
          const teacherId = Number(teacher.UsuarioId);
          if (!teacherId || seenTeachers.has(teacherId)) continue;
          seenTeachers.add(teacherId);
          const currentTarget = teacherOwner.get(teacherId);
          if (currentTarget === undefined || assignPrimary(currentTarget, seenTeachers)) {
            teacherOwner.set(teacherId, targetKey);
            primaryTeacher.set(targetKey, teacher);
            return true;
          }
        }
        return false;
      };
      for (const item of matchingOrder) assignPrimary(`${item.grupoId}|${item.materiaId}`, new Set<number>());

      const allocatedByTarget = new Map<string, any[]>();
      for (const item of targets) {
        const targetKey = `${item.grupoId}|${item.materiaId}`;
        allocatedByTarget.set(targetKey, primaryTeacher.has(targetKey) ? [primaryTeacher.get(targetKey)] : []);
      }
      // First use each additional proctor to cover a section with no assigned
      // teacher. Only after all possible gaps are covered do we place extra
      // teachers back with their original section.
      const spareTeachers = [...new Map<string, any>(targets.flatMap((item: any) => {
        const targetKey = `${item.grupoId}|${item.materiaId}`;
        const info = candidatesByTarget.get(targetKey);
        return info ? info.rows.map((teacher: any) => [`${targetKey}|${Number(teacher.UsuarioId)}`, { teacher, originKey: targetKey, scheduled: info.scheduled }] as [string, any]) : [];
      })).values()].sort((a: any, b: any) => Number(b.scheduled) - Number(a.scheduled) || fullName(a.teacher).localeCompare(fullName(b.teacher), "es"));
      const unmatchedTargets = [...targets]
        .filter((item: any) => !(allocatedByTarget.get(`${item.grupoId}|${item.materiaId}`) || []).length)
        .sort((a: any, b: any) => compareGroups(block.groups.get(a.grupoId), block.groups.get(b.grupoId)) || a.materiaNombre.localeCompare(b.materiaNombre, "es"));
      const spareUnassigned = () => spareTeachers.filter((entry: any) => !teacherOwner.has(Number(entry.teacher.UsuarioId)));
      for (const item of unmatchedTargets) {
        const targetKey = `${item.grupoId}|${item.materiaId}`;
        const teacherIndex = spareUnassigned().findIndex((entry: any) => !candidatesByTarget.get(targetKey)?.examTeacherIds?.has(Number(entry.teacher.UsuarioId)));
        if (teacherIndex < 0) continue;
        const entry = spareUnassigned()[teacherIndex];
        teacherOwner.set(Number(entry.teacher.UsuarioId), targetKey);
        allocatedByTarget.get(targetKey)?.push(entry.teacher);
      }
      for (const entry of spareUnassigned()) {
        const teacherId = Number(entry.teacher.UsuarioId);
        if (!teacherId || teacherOwner.has(teacherId)) continue;
        const targetKey = entry.originKey;
        if (candidatesByTarget.get(targetKey)?.examTeacherIds?.has(teacherId)) continue;
        teacherOwner.set(teacherId, targetKey);
        allocatedByTarget.get(targetKey)?.push(entry.teacher);
      }

      const reservationsForDate = teacherReservationsByDate.get(block.fecha) || [];
      for (const allocated of allocatedByTarget.values()) {
        for (const teacher of allocated) {
          const teacherId = Number(teacher.UsuarioId);
          if (!teacherId || reservationsForDate.some((reservation) => reservation.teacherId === teacherId && reservation.bloqueIds.some((blockId) => block.bloqueIds.includes(blockId)))) continue;
          reservationsForDate.push({ teacherId, bloqueIds: [...block.bloqueIds] });
        }
      }
      teacherReservationsByDate.set(block.fecha, reservationsForDate);

      const orderedItems = [...block.items].sort((a, b) => a.materiaNombre.localeCompare(b.materiaNombre, "es") || compareGroups(block.groups.get(a.grupoId), block.groups.get(b.grupoId)));
      for (const item of orderedItems) {
        const targetKey = `${item.grupoId}|${item.materiaId}`;
        const teachers = (allocatedByTarget.get(targetKey) || []).map(fullName).filter(Boolean);
        const row = sheet.addRow([
          item.materiaNombre,
          item.grupoNombre,
          roomByGroup.get(Number(item.grupoId)),
          teachers.length ? teachers.join(" / ") : "SIN APLICADOR DISPONIBLE"
        ]);
        row.height = teachers.length ? 23 : 25;
        row.eachCell((cell, col) => {
          cell.alignment = { vertical: "middle", horizontal: col === 3 ? "center" : "left", wrapText: true };
          cell.border = { bottom: { style: "hair", color: { argb: "FFD1D5DB" } } };
          if (col === 4 && !teachers.length) {
            cell.font = { bold: true, color: { argb: "FF9B1C1C" } };
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };
          }
        });
      }
    }
    if (!sortedBlocks.length) return res.status(400).json({ ok: false, message: "No hay asignaciones para generar." });

    const firstBlock = sortedBlocks[0];
    const firstPeriod = periodMap.get(firstBlock.periodoId);
    const generationDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Costa_Rica", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const allPruebas = ["I", "II"].filter((prueba) => normalized.some((line) => line.prueba === prueba));
    const fileName = `${allPruebas.join("_")}_Prueba_${cleanFilename(String(firstPeriod?.Nombre || "Periodo"))}_${generationDate}.xlsx`;
    const lastRow = sheet.rowCount;
    sheet.pageSetup.printArea = `A1:D${lastRow}`;
    const buffer = await workbook.xlsx.writeBuffer();
    const periodNames = [...new Set(sortedBlocks.map((block) => String(periodMap.get(block.periodoId)?.Nombre || "")))].filter(Boolean);
    const pruebaNames = allPruebas.map((prueba) => `${prueba} ${prueba === "I" ? "Primera" : "Segunda"}`);
    const examDates = [...new Set(sortedBlocks.map((block) => block.fecha))].sort();
    const totalLineas = sortedBlocks.reduce((total, block) => total + block.items.length, 0);
    const configJson = JSON.stringify({ anioLectivoId, lineas: persistedLines });
    const persistRequest = pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("anioLectivoId", sql.Int, anioLectivoId)
      .input("creadoPorUsuarioId", sql.Int, creadoPorUsuarioId)
      .input("periodoResumen", sql.NVarChar(500), periodNames.join(" / "))
      .input("pruebaResumen", sql.NVarChar(100), pruebaNames.join(" / "))
      .input("fechaPruebaResumen", sql.NVarChar(2000), examDates.join(", "))
      .input("totalLineas", sql.Int, totalLineas)
      .input("nombreArchivo", sql.NVarChar(260), fileName)
      .input("archivoExcel", sql.VarBinary(sql.MAX), Buffer.from(buffer))
      .input("datosJson", sql.NVarChar(sql.MAX), configJson);
    if (generacionId) {
      await persistRequest.input("generacionId", sql.Int, generacionId).query(`
        UPDATE dbo.HorarioCuidoGeneracion
        SET AnioLectivoId=@anioLectivoId, CreadoPorUsuarioId=@creadoPorUsuarioId,
            PeriodoResumen=@periodoResumen, PruebaResumen=@pruebaResumen,
            FechaPruebaResumen=@fechaPruebaResumen, TotalLineas=@totalLineas,
            NombreArchivo=@nombreArchivo, ArchivoExcel=@archivoExcel,
            DatosJson=@datosJson, CreatedAt=SYSDATETIME()
        WHERE HorarioCuidoGeneracionId=@generacionId
          AND InstitucionId=@institucionId AND AnioLectivoId=@anioLectivoId
      `);
    } else {
      await persistRequest.query(`
        INSERT INTO dbo.HorarioCuidoGeneracion (
          InstitucionId, AnioLectivoId, CreadoPorUsuarioId, PeriodoResumen,
          PruebaResumen, FechaPruebaResumen, TotalLineas, NombreArchivo, ArchivoExcel, DatosJson
        )
        VALUES (
          @institucionId, @anioLectivoId, @creadoPorUsuarioId, @periodoResumen,
          @pruebaResumen, @fechaPruebaResumen, @totalLineas, @nombreArchivo, @archivoExcel, @datosJson
        )
      `);
    }
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", String(buffer.byteLength));
    return res.status(200).send(Buffer.from(buffer));
  } catch (error) {
    console.error("Error al generar Horarios de Cuido:", error);
    if (Number((error as any)?.number) === 208) {
      return res.status(500).json({ ok: false, message: "Falta crear el historial de Horarios de Cuido. Ejecutá el script SQL de esta mejora." });
    }
    if (Number((error as any)?.number) === 207) {
      return res.status(500).json({ ok: false, message: "Falta aplicar la actualización SQL de edición de Horarios de Cuido." });
    }
    return res.status(500).json({ ok: false, message: "No se pudo generar el archivo de Horarios de Cuido." });
  }
});

export default router;
