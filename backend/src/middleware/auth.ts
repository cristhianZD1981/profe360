import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { enforceInstitutionRequestScope, getActiveGlobalRoles, getActiveInstitutionRoles } from "../middlewares/auth.middleware";

export type JwtUser = {
  userId: number;
  institucionId: number | null;
  roles: string[];
  rolActivo?: string;
};

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;

  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Token no enviado" });
  }

  const token = header.replace("Bearer ", "");

  let payload: JwtUser;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET!) as JwtUser;
  } catch {
    return res.status(401).json({ message: "Token inválido" });
  }

  try {
    const tokenRoles = payload.roles || [];
    const selectedRole = String(payload.rolActivo || tokenRoles[0] || "").trim();
    if (!payload.userId || !selectedRole) return res.status(401).json({ message: "Volvé a iniciar sesión para elegir tu centro y rol" });
    if (selectedRole === "SUPER_ADMIN") {
      const globalRoles = await getActiveGlobalRoles(Number(payload.userId));
      if (!globalRoles.includes("SUPER_ADMIN")) return res.status(403).json({ message: "No tenés acceso global de super administrador" });
      payload.institucionId = null;
      payload.rolActivo = selectedRole;
      payload.roles = [selectedRole];
    } else {
      const institutionId = Number(payload.institucionId || 0);
      if (!institutionId) return res.status(403).json({ message: "La sesión no tiene un centro educativo activo" });
      const institutionRoles = await getActiveInstitutionRoles(Number(payload.userId), institutionId);
      if (!institutionRoles.includes(selectedRole)) return res.status(403).json({ message: "No tenés ese rol activo en este centro educativo" });
      payload.rolActivo = selectedRole;
      payload.roles = [selectedRole];
    }
    if (!enforceInstitutionRequestScope(req, res, payload.institucionId, payload.roles || [])) return;
    req.user = payload;
    next();
  } catch (error) {
    return next(error);
  }
}

export function requireRole(...allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ message: "No autenticado" });
    }

    const hasRole = req.user.roles.some((role) => allowedRoles.includes(role));
    if (!hasRole) {
      return res.status(403).json({ message: "Sin permisos" });
    }

    next();
  };
}
