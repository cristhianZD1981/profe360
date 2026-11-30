import { Router } from "express";
import jwt from "jsonwebtoken";
import { createHash, randomBytes } from "crypto";
import { getPool, sql, timedQuery } from "../../config/database";
import { env } from "../../config/env";
import { comparePassword, hashPassword } from "../../utils/password";
import { badRequest, ok } from "../../utils/http";
import { requireAuth } from "../../middlewares/auth.middleware";
import { sendEmail } from "../../services/email.service";

const router = Router();

type InstitutionAccess = {
  institucionId: number;
  sedeId: number | null;
  institucionNombre: string | null;
  institucionNombreComercial: string | null;
  institucionLogoUrl: string | null;
  roles: string[];
};

type UserContext = {
  institucionId: number | null;
  institucionNombre: string | null;
  institucionNombreComercial: string | null;
  institucionLogoUrl: string | null;
  rolActivo: string;
};

function buildUserContexts(globalRoles: string[], accesses: InstitutionAccess[]): UserContext[] {
  const contexts: UserContext[] = [];
  if (globalRoles.includes("SUPER_ADMIN")) {
    contexts.push({
      institucionId: null,
      institucionNombre: null,
      institucionNombreComercial: "Acceso global",
      institucionLogoUrl: null,
      rolActivo: "SUPER_ADMIN"
    });
  }
  for (const access of accesses) {
    for (const role of access.roles) {
      contexts.push({
        institucionId: access.institucionId,
        institucionNombre: access.institucionNombre,
        institucionNombreComercial: access.institucionNombreComercial,
        institucionLogoUrl: access.institucionLogoUrl,
        rolActivo: role
      });
    }
  }
  return contexts;
}

function normalizeCorreo(value: string) {
  return String(value || "").trim().toLowerCase();
}

function normalizeCedula(value: string) {
  return String(value || "").trim();
}

function escapeHtml(value: string) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function hashResetToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function buildResetLink(token: string) {
  const baseUrl = String(env.frontendUrl || "https://profe360cr.com").replace(/\/+$/, "");
  return `${baseUrl}/restablecer-clave?token=${encodeURIComponent(token)}`;
}

function buildForgotPasswordHtml(params: {
  nombre: string;
  correo: string;
  link: string;
}) {
  const nombre = escapeHtml(params.nombre);
  const correo = escapeHtml(params.correo);
  const link = escapeHtml(params.link);

  return `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #111827; line-height: 1.6;">
      <h2 style="margin-bottom: 8px;">Restablecimiento de clave - Profe360</h2>
      <p>Hola ${nombre},</p>
      <p>Recibimos una solicitud para restablecer la clave de tu cuenta.</p>
      <p><strong>Usuario:</strong> ${correo}</p>
      <p>Para continuar, hacé clic en el siguiente enlace:</p>
      <p>
        <a href="${link}" style="display:inline-block;padding:10px 16px;background:#16b5d9;color:#04111f;border-radius:8px;text-decoration:none;font-weight:700;">
          Restablecer clave
        </a>
      </p>
      <p>En la pantalla se te pedirá tu correo, tu número de cédula y la nueva clave.</p>
      <p>Si vos no hiciste esta solicitud, podés ignorar este mensaje.</p>
      <p style="margin-top: 24px;">Este correo es automático, por favor no responder.</p>
    </div>
  `;
}

function buildPasswordChangedHtml(params: {
  nombre: string;
  correo: string;
}) {
  const nombre = escapeHtml(params.nombre);
  const correo = escapeHtml(params.correo);

  return `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #111827; line-height: 1.6;">
      <h2 style="margin-bottom: 8px;">Cambio de clave - Profe360</h2>
      <p>Hola ${nombre},</p>
      <p>Te informamos que la clave de la cuenta <strong>${correo}</strong> fue cambiada correctamente.</p>
      <p>Si vos no realizaste este cambio, contactá al administrador de inmediato.</p>
      <p style="margin-top: 24px;">Este correo es automático, por favor no responder.</p>
    </div>
  `;
}

async function getInstitutionAccesses(usuarioId: number): Promise<InstitutionAccess[]> {
  const pool = await getPool();
  const result = await pool.request()
    .input("usuarioId", sql.Int, usuarioId)
    .query(`
      SELECT
        ui.InstitucionId,
        ui.SedeId,
        i.Nombre AS InstitucionNombre,
        i.NombreComercial AS InstitucionNombreComercial,
        i.LogoUrl AS InstitucionLogoUrl,
        r.Nombre AS Rol
      FROM dbo.UsuarioInstitucion ui
      INNER JOIN dbo.Institucion i
        ON i.InstitucionId = ui.InstitucionId
      LEFT JOIN dbo.UsuarioInstitucionRol uir
        ON uir.UsuarioInstitucionId = ui.UsuarioInstitucionId
       AND uir.Activo = 1
      LEFT JOIN dbo.Rol r
        ON r.RolId = uir.RolId
       AND r.Activo = 1
      WHERE ui.UsuarioId = @usuarioId
        AND ui.Activo = 1
        AND i.Activo = 1
      ORDER BY i.NombreComercial, i.Nombre, ui.InstitucionId, r.Nombre
    `);

  const accesses = new Map<number, InstitutionAccess>();
  for (const row of result.recordset) {
    const institucionId = Number(row.InstitucionId);
    if (!accesses.has(institucionId)) {
      accesses.set(institucionId, {
        institucionId,
        sedeId: row.SedeId == null ? null : Number(row.SedeId),
        institucionNombre: row.InstitucionNombre ?? null,
        institucionNombreComercial: row.InstitucionNombreComercial ?? null,
        institucionLogoUrl: row.InstitucionLogoUrl ?? null,
        roles: []
      });
    }
    if (row.Rol) accesses.get(institucionId)!.roles.push(String(row.Rol));
  }
  return [...accesses.values()].filter((access) => access.roles.length > 0);
}

async function getGlobalRoles(usuarioId: number): Promise<string[]> {
  const pool = await getPool();
  const rolesResult = await pool.request()
    .input("usuarioId", sql.Int, usuarioId)
    .query(`
      SELECT r.Nombre
      FROM dbo.UsuarioRol ur
      INNER JOIN dbo.Rol r ON r.RolId = ur.RolId AND r.Activo = 1
      WHERE ur.UsuarioId = @usuarioId AND ur.Activo = 1
        AND r.Nombre = N'SUPER_ADMIN'
    `);
  return rolesResult.recordset.map((row) => String(row.Nombre));
}

async function getUserPayloadById(usuarioId: number, selectedInstitutionId: number | null, selectedRole: string) {
  const pool = await getPool();
  const userResult = await pool.request()
    .input("usuarioId", sql.Int, usuarioId)
    .query(`
      SELECT TOP 1
        u.UsuarioId,
        u.InstitucionId,
        u.SedeId,
        u.Correo,
        u.Nombre,
        u.PrimerApellido,
        u.SegundoApellido,
        u.NumeroCedula,
        u.Activo,
        ISNULL(u.DebeCambiarPassword, 0) AS DebeCambiarPassword
      FROM dbo.Usuario u
      WHERE u.UsuarioId = @usuarioId
    `);
  if (!userResult.recordset.length) return null;
  const user = userResult.recordset[0];
  if (!user.Activo) return null;
  const globalRoles = await getGlobalRoles(usuarioId);
  const accesses = await getInstitutionAccesses(usuarioId);
  const isGlobalContext = selectedRole === "SUPER_ADMIN" && selectedInstitutionId == null;
  const activeAccess = selectedInstitutionId == null
    ? null
    : accesses.find((item) => item.institucionId === selectedInstitutionId) || null;

  if (isGlobalContext && !globalRoles.includes("SUPER_ADMIN")) return null;
  if (!isGlobalContext && (!selectedRole || selectedRole === "SUPER_ADMIN" || !activeAccess?.roles.includes(selectedRole))) return null;

  const institutionId = isGlobalContext ? null : activeAccess!.institucionId;
  const institutionResult = institutionId == null
    ? { recordset: [] as any[] }
    : await pool.request()
      .input("institucionId", sql.Int, institutionId)
      .query(`
        SELECT TOP 1 Nombre, NombreComercial, LogoUrl
        FROM dbo.Institucion
        WHERE InstitucionId = @institucionId
      `);
  const institution = institutionResult.recordset[0] || null;

  return {
    userId: user.UsuarioId,
    correo: user.Correo,
    institucionId: institutionId,
    sedeId: activeAccess?.sedeId ?? (isGlobalContext ? user.SedeId : null),
    roles: [selectedRole],
    rolActivo: selectedRole,
    nombre: `${user.Nombre ?? ""} ${user.PrimerApellido ?? ""}`.trim(),
    institucionNombre: activeAccess?.institucionNombre ?? institution?.Nombre ?? null,
    institucionNombreComercial: activeAccess?.institucionNombreComercial ?? institution?.NombreComercial ?? null,
    institucionLogoUrl: activeAccess?.institucionLogoUrl ?? institution?.LogoUrl ?? null,
    instituciones: accesses,
    contextos: buildUserContexts(globalRoles, accesses),
    numeroCedula: user.NumeroCedula ?? null,
    debeCambiarPassword: !!user.DebeCambiarPassword
  };
}

async function getUserByCorreo(correo: string) {
  const pool = await getPool();

  const result = await timedQuery("auth.usuario.porCorreo", () =>
    pool.request()
      .input("correo", sql.NVarChar, normalizeCorreo(correo))
      .query(`
      SELECT TOP 1
        u.UsuarioId,
        u.InstitucionId,
        u.SedeId,
        u.Correo,
        u.HashPassword,
        u.Nombre,
        u.PrimerApellido,
        u.SegundoApellido,
        u.NumeroCedula,
        u.Activo,
        ISNULL(u.DebeCambiarPassword, 0) AS DebeCambiarPassword,
        i.Nombre AS InstitucionNombre,
        i.NombreComercial AS InstitucionNombreComercial,
        i.LogoUrl AS InstitucionLogoUrl
      FROM dbo.Usuario u
      LEFT JOIN dbo.Institucion i
        ON i.InstitucionId = u.InstitucionId
      WHERE u.Correo = @correo
    `)
  );

  return result.recordset[0] || null;
}

async function createPasswordResetToken(usuarioId: number) {
  const pool = await getPool();
  const token = randomBytes(32).toString("hex");
  const tokenHash = hashResetToken(token);
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60);

  await pool.request()
    .input("usuarioId", sql.Int, usuarioId)
    .query(`
      UPDATE dbo.UsuarioResetPasswordToken
      SET UsedAt = SYSDATETIME()
      WHERE UsuarioId = @usuarioId
        AND UsedAt IS NULL
    `);

  await pool.request()
    .input("usuarioId", sql.Int, usuarioId)
    .input("tokenHash", sql.NVarChar, tokenHash)
    .input("expiresAt", sql.DateTime2, expiresAt)
    .query(`
      INSERT INTO dbo.UsuarioResetPasswordToken
      (
        UsuarioId,
        TokenHash,
        ExpiresAt
      )
      VALUES
      (
        @usuarioId,
        @tokenHash,
        @expiresAt
      )
    `);

  return token;
}

router.post("/login", async (req, res) => {
  try {
    const correo = normalizeCorreo(req.body?.correo);
    const password = String(req.body?.password || "");

    if (!correo || !password) {
      return badRequest(res, "correo y password son obligatorios");
    }

    const user = await getUserByCorreo(correo);

    if (!user) {
      return res.status(401).json({ ok: false, message: "Credenciales inválidas" });
    }

    if (!user.Activo) {
      return res.status(403).json({ ok: false, message: "La cuenta está inactiva" });
    }

    const passwordOk = await comparePassword(password, String(user.HashPassword || ""));
    if (!passwordOk) {
      return res.status(401).json({ ok: false, message: "Credenciales inválidas" });
    }

    const globalRoles = await getGlobalRoles(Number(user.UsuarioId));
    const availableInstitutions = await getInstitutionAccesses(Number(user.UsuarioId));
    const contexts = buildUserContexts(globalRoles, availableInstitutions);
    const requestedRole = String(req.body?.rolActivo || "").trim();
    const requestedInstitutionId = req.body?.institucionId == null || req.body?.institucionId === ""
      ? null
      : Number(req.body.institucionId);

    if (!contexts.length) {
      return res.status(403).json({ ok: false, message: "Tu cuenta no tiene un centro educativo activo asignado" });
    }

    if (!requestedRole && contexts.length > 1) {
      return ok(res, {
        requiereSeleccionContexto: true,
        contextos: contexts
      });
    }

    let selectedContext: UserContext | undefined;
    if (requestedRole) {
      selectedContext = contexts.find((context) =>
        context.rolActivo === requestedRole && context.institucionId === requestedInstitutionId
      );
    } else if (requestedInstitutionId != null) {
      const candidates = contexts.filter((context) => context.institucionId === requestedInstitutionId);
      if (candidates.length === 1) selectedContext = candidates[0];
      else if (candidates.length > 1) return ok(res, { requiereSeleccionContexto: true, contextos: candidates });
    } else if (contexts.length === 1) {
      selectedContext = contexts[0];
    }

    if (!selectedContext) return res.status(403).json({ ok: false, message: "No tenés acceso a ese centro y rol" });

    const payload = await getUserPayloadById(Number(user.UsuarioId), selectedContext.institucionId, selectedContext.rolActivo);
    if (!payload) return res.status(403).json({ ok: false, message: "No tenés acceso activo a ese centro y rol" });

    const token = jwt.sign(
      payload,
      process.env.JWT_SECRET || "dev_secret_change_me",
      { expiresIn: "8h" }
    );

    return ok(res, { token, user: payload });
  } catch (error) {
    console.error("Error en login:", error);
    return res.status(500).json({ ok: false, message: "Error interno al iniciar sesión" });
  }
});

router.post("/forgot-password", async (req, res) => {
  try {
    const correo = normalizeCorreo(req.body?.correo);

    if (!correo) {
      return badRequest(res, "correo es obligatorio");
    }

    const user = await getUserByCorreo(correo);

    if (!user || !user.Activo || !user.NumeroCedula) {
      return ok(
        res,
        { enviado: true },
        "Si el correo existe, se enviará un enlace de recuperación"
      );
    }

    const token = await createPasswordResetToken(user.UsuarioId);
    const link = buildResetLink(token);
    const nombre = `${user.Nombre || ""} ${user.PrimerApellido || ""}`.trim() || "Usuario";

    await sendEmail({
      to: user.Correo,
      subject: "Restablecimiento de clave - Profe360",
      html: buildForgotPasswordHtml({
        nombre,
        correo: user.Correo,
        link
      }),
      text: `Hola ${nombre}

Recibimos una solicitud para restablecer la clave de tu cuenta en Profe360.

Usuario: ${user.Correo}
Enlace: ${link}

En la pantalla se te pedirá tu correo, tu número de cédula y la nueva clave.

Este correo es automático, por favor no responder.`
    });

    return ok(
      res,
      { enviado: true },
      "Si el correo existe, se enviará un enlace de recuperación"
    );
  } catch (error) {
    console.error("Error en forgot-password:", error);
    return res.status(500).json({ ok: false, message: "Error interno al recuperar la clave" });
  }
});

router.post("/reset-password", async (req, res) => {
  try {
    const token = String(req.body?.token || "").trim();
    const correo = normalizeCorreo(req.body?.correo);
    const numeroCedula = normalizeCedula(req.body?.numeroCedula);
    const newPassword = String(req.body?.newPassword || "");

    if (!token || !correo || !numeroCedula || !newPassword) {
      return badRequest(
        res,
        "token, correo, numeroCedula y newPassword son obligatorios"
      );
    }

    const tokenHash = hashResetToken(token);
    const pool = await getPool();

    const result = await pool.request()
      .input("tokenHash", sql.NVarChar, tokenHash)
      .input("correo", sql.NVarChar, correo)
      .input("numeroCedula", sql.NVarChar, numeroCedula)
      .query(`
        SELECT TOP 1
          t.UsuarioResetPasswordTokenId,
          t.UsuarioId,
          u.Correo,
          u.NumeroCedula,
          u.Nombre,
          u.PrimerApellido,
          u.Activo
        FROM dbo.UsuarioResetPasswordToken t
        INNER JOIN dbo.Usuario u
          ON u.UsuarioId = t.UsuarioId
        WHERE t.TokenHash = @tokenHash
          AND t.UsedAt IS NULL
          AND t.ExpiresAt >= SYSDATETIME()
          AND u.Correo = @correo
          AND u.NumeroCedula = @numeroCedula
      `);

    if (!result.recordset.length) {
      return res.status(400).json({
        ok: false,
        message: "El enlace o los datos de validación no son válidos"
      });
    }

    const row = result.recordset[0];

    if (!row.Activo) {
      return res.status(403).json({
        ok: false,
        message: "La cuenta está inactiva"
      });
    }

    const hash = await hashPassword(newPassword);

    await pool.request()
      .input("usuarioId", sql.Int, row.UsuarioId)
      .input("hashPassword", sql.NVarChar, hash)
      .query(`
        UPDATE dbo.Usuario
        SET
          HashPassword = @hashPassword,
          DebeCambiarPassword = 0,
          UpdatedAt = SYSDATETIME()
        WHERE UsuarioId = @usuarioId
      `);

    await pool.request()
      .input("tokenHash", sql.NVarChar, tokenHash)
      .query(`
        UPDATE dbo.UsuarioResetPasswordToken
        SET UsedAt = SYSDATETIME()
        WHERE TokenHash = @tokenHash
      `);

    const nombre = `${row.Nombre || ""} ${row.PrimerApellido || ""}`.trim() || "Usuario";

    try {
      await sendEmail({
        to: row.Correo,
        subject: "Cambio de clave - Profe360",
        html: buildPasswordChangedHtml({
          nombre,
          correo: row.Correo
        }),
        text: `Hola ${nombre}

Te informamos que la clave de la cuenta ${row.Correo} fue cambiada correctamente.

Si vos no realizaste este cambio, contactá al administrador de inmediato.

Este correo es automático, por favor no responder.`
      });
    } catch (mailError) {
      console.error("No se pudo enviar el correo de confirmación de cambio de clave:", mailError);
    }

    return ok(res, { actualizado: true }, "Clave restablecida correctamente");
  } catch (error) {
    console.error("Error en reset-password:", error);
    return res.status(500).json({ ok: false, message: "Error interno al restablecer la clave" });
  }
});

router.post("/change-password", requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const usuarioId = req.auth?.userId;

    if (!usuarioId) {
      return res.status(401).json({ ok: false, message: "No autenticado" });
    }

    if (!currentPassword || !newPassword) {
      return badRequest(res, "currentPassword y newPassword son obligatorios");
    }

    const pool = await getPool();
    const result = await pool.request()
      .input("usuarioId", sql.Int, usuarioId)
      .query(`
        SELECT TOP 1
          UsuarioId,
          Correo,
          HashPassword,
          Nombre,
          PrimerApellido
        FROM dbo.Usuario
        WHERE UsuarioId = @usuarioId
      `);

    if (!result.recordset.length) {
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }

    const user = result.recordset[0];
    const okPassword = await comparePassword(currentPassword, user.HashPassword);

    if (!okPassword) {
      return res.status(400).json({ ok: false, message: "La clave actual no es correcta" });
    }

    const hash = await hashPassword(newPassword);

    await pool.request()
      .input("usuarioId", sql.Int, usuarioId)
      .input("hashPassword", sql.NVarChar, hash)
      .query(`
        UPDATE dbo.Usuario
        SET
          HashPassword = @hashPassword,
          DebeCambiarPassword = 0,
          UpdatedAt = SYSDATETIME()
        WHERE UsuarioId = @usuarioId
      `);

    try {
      const nombre = `${user.Nombre || ""} ${user.PrimerApellido || ""}`.trim() || "Usuario";

      await sendEmail({
        to: user.Correo,
        subject: "Cambio de clave - Profe360",
        html: buildPasswordChangedHtml({
          nombre,
          correo: user.Correo
        }),
        text: `Hola ${nombre}

Te informamos que la clave de la cuenta ${user.Correo} fue cambiada correctamente.

Si vos no realizaste este cambio, contactá al administrador de inmediato.

Este correo es automático, por favor no responder.`
      });
    } catch (mailError) {
      console.error("No se pudo enviar correo de confirmación de cambio de clave:", mailError);
    }

    const payload = await getUserPayloadById(
      usuarioId,
      req.auth?.institucionId == null ? null : Number(req.auth.institucionId),
      String(req.auth?.rolActivo || req.auth?.roles?.[0] || "")
    );
    const token = jwt.sign(
      payload as object,
      process.env.JWT_SECRET || "dev_secret_change_me",
      { expiresIn: "8h" }
    );

    return ok(res, { token, user: payload }, "Clave actualizada correctamente");
  } catch (error) {
    console.error("Error en change-password:", error);
    return res.status(500).json({ ok: false, message: "Error interno al cambiar la clave" });
  }
});

router.post("/switch-context", requireAuth, async (req, res) => {
  try {
    const usuarioId = Number(req.auth?.userId || 0);
    const institucionId = req.body?.institucionId == null || req.body?.institucionId === ""
      ? null
      : Number(req.body.institucionId);
    const rolActivo = String(req.body?.rolActivo || "").trim();
    if (!usuarioId || !rolActivo || (institucionId != null && (!Number.isInteger(institucionId) || institucionId <= 0))) {
      return badRequest(res, "Seleccioná un centro educativo y un rol válidos");
    }

    const payload = await getUserPayloadById(usuarioId, institucionId, rolActivo);
    if (!payload || !payload.roles.length) {
      return res.status(403).json({ ok: false, message: "No tenés acceso activo a ese centro y rol" });
    }

    const token = jwt.sign(
      payload as object,
      process.env.JWT_SECRET || "dev_secret_change_me",
      { expiresIn: "8h" }
    );
    return ok(res, { token, user: payload }, "Centro educativo y rol cambiados correctamente");
  } catch (error) {
    console.error("Error al cambiar de centro y rol:", error);
    return res.status(500).json({ ok: false, message: "No se pudo cambiar el centro y rol" });
  }
});

router.post("/switch-institution", requireAuth, async (req, res) => {
  try {
    const usuarioId = Number(req.auth?.userId || 0);
    const institucionId = Number(req.body?.institucionId || 0);
    if (!usuarioId || !Number.isInteger(institucionId) || institucionId <= 0) {
      return badRequest(res, "institucionId es obligatorio y debe ser válido");
    }
    const accesses = await getInstitutionAccesses(usuarioId);
    const access = accesses.find((item) => item.institucionId === institucionId);
    if (!access) return res.status(403).json({ ok: false, message: "No tenés acceso activo a ese centro educativo" });
    const currentRole = String(req.auth?.rolActivo || "");
    const rolActivo = req.body?.rolActivo
      ? String(req.body.rolActivo)
      : access.roles.includes(currentRole)
        ? currentRole
        : access.roles.length === 1
          ? access.roles[0]
          : "";
    if (!rolActivo) return res.status(409).json({ ok: false, message: "Seleccioná también el rol para este centro" });
    const payload = await getUserPayloadById(usuarioId, institucionId, rolActivo);
    if (!payload) return res.status(403).json({ ok: false, message: "No tenés acceso activo a ese centro y rol" });
    const token = jwt.sign(payload as object, process.env.JWT_SECRET || "dev_secret_change_me", { expiresIn: "8h" });
    return ok(res, { token, user: payload }, "Centro educativo cambiado correctamente");
  } catch (error) {
    console.error("Error al cambiar de centro educativo:", error);
    return res.status(500).json({ ok: false, message: "No se pudo cambiar el centro educativo" });
  }
});

router.get("/me", requireAuth, async (req, res) => {
  try {
    if (!req.auth?.userId) {
      return res.status(401).json({ ok: false, message: "No autenticado" });
    }

    const payload = await getUserPayloadById(
      req.auth.userId,
      req.auth.institucionId == null ? null : Number(req.auth.institucionId),
      String(req.auth.rolActivo || req.auth.roles?.[0] || "")
    );
    if (!payload) {
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }

    return ok(res, payload);
  } catch (error) {
    console.error("Error en /me:", error);
    return res.status(500).json({ ok: false, message: "Error interno al consultar el usuario" });
  }
});

export default router;
