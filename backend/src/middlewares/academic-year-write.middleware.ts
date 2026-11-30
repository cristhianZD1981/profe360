import { NextFunction, Request, Response } from "express";
import { getPool, sql } from "../config/database";
import { verifyToken } from "../utils/jwt";

/** Cross-module safety net: writes carrying academic year/period/group IDs
 * are rejected unless that scope is currently editable. */
export async function guardAcademicYearWrites(req: Request, res: Response, next: NextFunction) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method) || req.path.startsWith("/auth/") || req.path.startsWith("/webhooks/")) return next();
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return next(); // The regular route auth middleware returns the 401.
  let auth: any;
  try { auth = verifyToken(header.replace("Bearer ", "").trim()); } catch { return next(); }
  const body: any = { ...(req.query || {}), ...(req.body || {}) };
  const pathGroupId = Number(req.path.match(/\/academico\/grupos\/(\d+)/)?.[1] || "");
  const pathMatriculaId = Number(req.path.match(/\/academico\/matriculas\/(\d+)/)?.[1] || "");
  const positive = (...values: any[]) => {
    const raw = values.find((value) => value !== undefined && value !== null && value !== "");
    const number = Number(raw);
    return Number.isInteger(number) && number > 0 ? number : null;
  };
  const anioId = positive(body.anioLectivoId, body.AnioLectivoId);
  const periodoId = positive(body.periodoId, body.PeriodoId);
  const grupoId = positive(body.grupoId, body.GrupoId, pathGroupId);
  const matriculaId = positive(body.matriculaId, body.MatriculaId, pathMatriculaId);
  if (!anioId && !periodoId && !grupoId && !matriculaId) return next();
  try {
    const pool = await getPool();
    const result = await pool.request()
      .input("institucionId", sql.Int, auth.institucionId ? Number(auth.institucionId) : null)
      .input("anioId", sql.Int, anioId)
      .input("periodoId", sql.Int, periodoId)
      .input("grupoId", sql.Int, grupoId)
      .input("matriculaId", sql.Int, matriculaId)
      .query(`
        SELECT CAST(CASE WHEN EXISTS (SELECT 1 FROM (
          SELECT a.AnioLectivoId, CAST(NULL AS INT) PeriodoId FROM dbo.AnioLectivo a WHERE a.AnioLectivoId=@anioId AND (@institucionId IS NULL OR a.InstitucionId=@institucionId)
          UNION ALL SELECT p.AnioLectivoId, p.PeriodoId FROM dbo.Periodo p WHERE p.PeriodoId=@periodoId
          UNION ALL SELECT g.AnioLectivoId, CAST(NULL AS INT) FROM dbo.Grupo g WHERE g.GrupoId=@grupoId AND (@institucionId IS NULL OR g.InstitucionId=@institucionId)
          UNION ALL SELECT m.AnioLectivoId, CAST(NULL AS INT) FROM dbo.Matricula m JOIN dbo.Estudiante e ON e.EstudianteId=m.EstudianteId WHERE m.MatriculaId=@matriculaId AND (@institucionId IS NULL OR e.InstitucionId=@institucionId)
        ) scope
        JOIN dbo.AnioLectivo a ON a.AnioLectivoId=scope.AnioLectivoId
        LEFT JOIN dbo.Periodo p ON p.PeriodoId=scope.PeriodoId
        WHERE a.Estado <> N'Activo' OR (p.Estado IS NOT NULL AND p.Estado <> N'Activo')
        ) THEN 1 ELSE 0 END AS BIT) AS Blocked
      `);
    const state = result.recordset[0];
    if (state?.Blocked) {
      const isEarlyEnrollment = (
        req.path.startsWith("/academico/matriculas-anticipadas") && req.method === "POST" ||
        req.path === "/academico/matriculas" && req.method === "POST" ||
        /^\/academico\/matriculas\/\d+$/.test(req.path) && req.method === "PUT"
      ) && anioId;
      if (isEarlyEnrollment) {
        const windowResult = await pool.request()
          .input("anioId", sql.Int, anioId)
          .input("institucionId", sql.Int, auth.institucionId ? Number(auth.institucionId) : null)
          .query(`SELECT MatriculaAnticipadaHabilitada, FechaInicioMatriculaAnticipada, FechaFinMatriculaAnticipada FROM dbo.AnioLectivo WHERE AnioLectivoId=@anioId AND Estado=N'Inactivo' AND (@institucionId IS NULL OR InstitucionId=@institucionId)`);
        const window = windowResult.recordset[0];
        const todayParts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Costa_Rica", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
        const today = `${todayParts.find((part) => part.type === "year")?.value}-${todayParts.find((part) => part.type === "month")?.value}-${todayParts.find((part) => part.type === "day")?.value}`;
        const start = window?.FechaInicioMatriculaAnticipada instanceof Date ? window.FechaInicioMatriculaAnticipada.toISOString().slice(0, 10) : String(window?.FechaInicioMatriculaAnticipada || "").slice(0, 10);
        const end = window?.FechaFinMatriculaAnticipada instanceof Date ? window.FechaFinMatriculaAnticipada.toISOString().slice(0, 10) : String(window?.FechaFinMatriculaAnticipada || "").slice(0, 10);
        if (window?.MatriculaAnticipadaHabilitada && start && end && today >= start && today <= end) return next();
      }
      return res.status(409).json({ ok: false, code: "ANIO_LECTIVO_NO_EDITABLE", message: "La gestión está deshabilitada porque su año lectivo o período no está activo. Los años cerrados son solo de consulta." });
    }
    return next();
  } catch (error) { return next(error); }
}
