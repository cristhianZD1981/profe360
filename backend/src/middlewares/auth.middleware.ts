import { NextFunction, Request, Response } from "express";
import { forbidden, unauthorized } from "../utils/http";
import { verifyToken } from "../utils/jwt";
import { getPool, sql } from "../config/database";

declare global {
  namespace Express { interface Request { auth?: import("../utils/jwt").JwtPayload; } }
}

const institutionAccessCache = new Map<string, { roles: string[]; expiresAt: number }>();
const INSTITUTION_ACCESS_CACHE_MS = 20_000;

export function invalidateInstitutionAccessCache(userId: number, institucionId?: number) {
  const prefix = `${userId}:`;
  for (const key of institutionAccessCache.keys()) {
    if (key.startsWith(prefix) && (institucionId == null || key === `${prefix}${institucionId}`)) {
      institutionAccessCache.delete(key);
    }
  }
}

export async function getActiveInstitutionRoles(userId: number, institucionId: number): Promise<string[]> {
  const cacheKey = `${userId}:${institucionId}`;
  const cached = institutionAccessCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.roles;

  const pool = await getPool();
  const result = await pool.request()
    .input("usuarioId", sql.Int, userId)
    .input("institucionId", sql.Int, institucionId)
    .query(`
      SELECT r.Nombre AS Rol
      FROM dbo.Usuario u
      INNER JOIN dbo.UsuarioInstitucion ui
        ON ui.UsuarioId = u.UsuarioId
       AND ui.InstitucionId = @institucionId
       AND ui.Activo = 1
      INNER JOIN dbo.Institucion i
        ON i.InstitucionId = ui.InstitucionId
       AND i.Activo = 1
      INNER JOIN dbo.UsuarioInstitucionRol uir
        ON uir.UsuarioInstitucionId = ui.UsuarioInstitucionId
       AND uir.Activo = 1
      INNER JOIN dbo.Rol r ON r.RolId = uir.RolId AND r.Activo = 1
      WHERE u.UsuarioId = @usuarioId AND u.Activo = 1
      ORDER BY r.Nombre
    `);
  const roles = result.recordset.map((row) => String(row.Rol));
  institutionAccessCache.set(cacheKey, { roles, expiresAt: Date.now() + INSTITUTION_ACCESS_CACHE_MS });
  return roles;
}

export async function getActiveGlobalRoles(userId: number): Promise<string[]> {
  const pool = await getPool();
  const result = await pool.request()
    .input("usuarioId", sql.Int, userId)
    .query(`
      SELECT r.Nombre AS Rol
      FROM dbo.Usuario u
      INNER JOIN dbo.UsuarioRol ur ON ur.UsuarioId = u.UsuarioId AND ur.Activo = 1
      INNER JOIN dbo.Rol r ON r.RolId = ur.RolId AND r.Activo = 1
      WHERE u.UsuarioId = @usuarioId AND u.Activo = 1 AND r.Nombre = N'SUPER_ADMIN'
    `);
  return result.recordset.map((row) => String(row.Rol));
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return unauthorized(res, "Token no enviado");
  try {
    req.auth = verifyToken(header.replace("Bearer ", "").trim());
    const userId = Number(req.auth.userId || req.auth.usuarioId || 0);
    const institucionId = Number(req.auth.institucionId || 0);
    const tokenRoles = req.auth.roles || [];
    const selectedRole = String(req.auth.rolActivo || tokenRoles[0] || "").trim();
    if (!userId || !selectedRole) return unauthorized(res, "Volvé a iniciar sesión para elegir tu centro y rol");

    if (selectedRole === "SUPER_ADMIN") {
      const roles = await getActiveGlobalRoles(userId);
      if (!roles.includes("SUPER_ADMIN")) return forbidden(res, "No tenés acceso global de super administrador");
      req.auth = { ...req.auth, institucionId: null, rolActivo: selectedRole, roles: [selectedRole] };
    } else {
      if (!institucionId) return forbidden(res, "La sesión no tiene un centro educativo activo");
      const roles = await getActiveInstitutionRoles(userId, institucionId);
      if (!roles.includes(selectedRole)) return forbidden(res, "No tenés ese rol activo en este centro educativo");
      req.auth = { ...req.auth, rolActivo: selectedRole, roles: [selectedRole] };
    }
    if (!enforceInstitutionRequestScope(req, res, req.auth.institucionId, req.auth.roles || [])) return;
    if (selectedRole === "PADRE_FAMILIA") {
      const requestPath = String(req.originalUrl || "").split("?")[0];
      const isPortalRequest = /^\/api\/portal-familia(?:\/|$)/.test(requestPath);
      const isAuthRequest = /^\/api\/auth(?:\/|$)/.test(requestPath);
      const isOwnCarnetRequest = /^\/api\/estudiantes\/\d+\/carnet$/.test(requestPath);
      if (!isPortalRequest && !isAuthRequest && !isOwnCarnetRequest) {
        return forbidden(res, "El rol Padre de Familia solo puede consultar su portal personal");
      }
    }
    next();
  } catch (error) {
    if (error instanceof Error && error.name !== "JsonWebTokenError" && error.name !== "TokenExpiredError") return next(error);
    return unauthorized(res, "Token inválido o vencido");
  }
}

/** Rejects caller-supplied tenant IDs that differ from the institution signed into the token. */
export function enforceInstitutionRequestScope(
  req: Request,
  res: Response,
  institucionId?: number | null,
  roles: string[] = []
) {
  if (roles.includes("SUPER_ADMIN")) return true;
  const activeInstitutionId = Number(institucionId || 0);
  if (!activeInstitutionId) {
    res.status(403).json({ ok: false, message: "La sesión no tiene un centro educativo activo" });
    return false;
  }

  const isInstitutionSwitch = /\/auth$/.test(req.baseUrl)
    && ["/switch-institution", "/switch-context"].includes(req.path);
  if (isInstitutionSwitch) return true;

  const candidates: Array<Record<string, unknown> | undefined> = [req.query, req.body];
  for (const source of candidates) {
    if (!source || typeof source !== "object") continue;
    for (const [key, raw] of Object.entries(source)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z]/g, "");
      if (!/(institucion|institution)(seleccionada|selected)?id$/.test(normalizedKey)) continue;
      const values = Array.isArray(raw) ? raw : [raw];
      for (const value of values) {
        if (value == null || String(value).trim() === "") continue;
        if (Number(value) !== activeInstitutionId) {
          res.status(403).json({ ok: false, message: "No tenés acceso a la institución solicitada" });
          return false;
        }
      }
    }
  }

  if (req.baseUrl.includes("/instituciones")) {
    const match = req.path.match(/^\/(\d+)(?:\/|$)/);
    if (match && Number(match[1]) !== activeInstitutionId) {
      res.status(403).json({ ok: false, message: "No tenés acceso a la institución solicitada" });
      return false;
    }
  }
  return true;
}

export function requireRoles(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth) return unauthorized(res);
    const hasRole = req.auth.roles.some((role) => roles.includes(role));
    if (!hasRole) return forbidden(res, "No tenés permisos para esta acción");
    next();
  };
}

/** Applies a caller-selected school only for Super Admin requests. The value is
 * verified against the institution table before it becomes the request scope. */
export function applyInstitutionScope(options: { required?: boolean } = {}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth?.roles?.includes("SUPER_ADMIN")) return next();

    const rawId = req.header("x-institucion-id");
    if (!rawId) {
      if (options.required) return res.status(400).json({ message: "Seleccioná una institución para continuar" });
      return next();
    }

    const institucionId = Number(rawId);
    if (!Number.isInteger(institucionId) || institucionId <= 0) {
      return res.status(400).json({ message: "La institución seleccionada no es válida" });
    }

    try {
      const pool = await getPool();
      const result = await pool.request()
        .input("institucionId", sql.Int, institucionId)
        .query("SELECT TOP 1 InstitucionId FROM dbo.Institucion WHERE InstitucionId = @institucionId AND Activo = 1");
      if (!result.recordset.length) {
        return res.status(400).json({ message: "La institución seleccionada no existe o está inactiva" });
      }

      req.auth = { ...req.auth, institucionId };
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
