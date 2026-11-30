import { Router } from "express";
import multer from "multer";
import * as XLSX from "xlsx";
import { invalidateInstitutionAccessCache, requireAuth, requireRoles } from "../../middlewares/auth.middleware";
import { getPool, sql } from "../../config/database";
import { ok, created, badRequest } from "../../utils/http";
import { hashPassword } from "../../utils/password";
import { sendEmail } from "../../services/email.service";

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });

router.use(requireAuth);
router.use(requireRoles("SUPER_ADMIN", "ADMIN_INSTITUCIONAL", "ADMINISTRATIVO"));

const ROLES_PERMITIDOS_SUPER_ADMIN = [
  "SUPER_ADMIN",
  "ADMIN_INSTITUCIONAL",
  "PROFESOR",
  "PROFESOR_GUIA",
  "ADMINISTRATIVO",
  "PADRE_FAMILIA"
];

const ROLES_PERMITIDOS_GESTION_INSTITUCIONAL = [
  "PROFESOR",
  "PROFESOR_GUIA",
  "ADMINISTRATIVO",
  "PADRE_FAMILIA"
];

function getRolesPermitidos(currentRoles: string[]) {
  if (currentRoles.includes("SUPER_ADMIN")) {
    return ROLES_PERMITIDOS_SUPER_ADMIN;
  }

  if (
    currentRoles.includes("ADMIN_INSTITUCIONAL") ||
    currentRoles.includes("ADMINISTRATIVO")
  ) {
    return ROLES_PERMITIDOS_GESTION_INSTITUCIONAL;
  }

  return [];
}

function validarRolesAsignables(currentRoles: string[], roleNames: string[]) {
  const permitidos = getRolesPermitidos(currentRoles);
  return roleNames.every((role) => permitidos.includes(String(role)));
}

function normalizeCorreo(value: string) {
  return String(value || "").trim().toLowerCase();
}

function normalizeCedula(value: string) {
  return String(value || "").trim();
}

function toNullableString(value: any) {
  if (value === undefined || value === null) return null;
  const str = String(value).trim();
  return str ? str : null;
}

function normalizeSexo(value: any) {
  const str = String(value || "").trim().toUpperCase();
  if (!str) return null;
  if (str === "MASCULINO" || str === "FEMENINO") return str;
  return null;
}

async function ensureUsuarioSexoColumn(pool: Awaited<ReturnType<typeof getPool>>) {
  await pool.request().query(`
    IF COL_LENGTH('dbo.Usuario', 'Sexo') IS NULL
    BEGIN
      ALTER TABLE dbo.Usuario
      ADD Sexo NVARCHAR(20) NULL;
    END

    IF COL_LENGTH('dbo.Usuario', 'Titulo') IS NULL
    BEGIN
      ALTER TABLE dbo.Usuario
      ADD Titulo NVARCHAR(100) NULL;
    END
  `);
}

async function ensureInstitutionMembership(
  tx: sql.Transaction,
  usuarioId: number,
  institucionId: number,
  cargo?: string | null
) {
  const request = new sql.Request(tx)
    .input("usuarioId", sql.Int, usuarioId)
    .input("institucionId", sql.Int, institucionId)
    .input("cargo", sql.NVarChar(100), cargo || null);
  const existing = await request.query(`
    SELECT TOP 1 UsuarioInstitucionId
    FROM dbo.UsuarioInstitucion
    WHERE UsuarioId = @usuarioId AND InstitucionId = @institucionId
  `);

  if (existing.recordset.length) {
    const membershipId = Number(existing.recordset[0].UsuarioInstitucionId);
    await new sql.Request(tx)
      .input("membershipId", sql.Int, membershipId)
      .input("cargo", sql.NVarChar(100), cargo || null)
      .query(`UPDATE dbo.UsuarioInstitucion SET Activo = 1, Cargo = COALESCE(@cargo, Cargo), UpdatedAt = SYSDATETIME() WHERE UsuarioInstitucionId = @membershipId`);
    return membershipId;
  }

  const createdMembership = await new sql.Request(tx)
    .input("usuarioId", sql.Int, usuarioId)
    .input("institucionId", sql.Int, institucionId)
    .input("cargo", sql.NVarChar(100), cargo || null)
    .query(`
      INSERT INTO dbo.UsuarioInstitucion (UsuarioId, InstitucionId, Cargo, Activo)
      OUTPUT INSERTED.UsuarioInstitucionId
      VALUES (@usuarioId, @institucionId, @cargo, 1)
    `);
  return Number(createdMembership.recordset[0].UsuarioInstitucionId);
}

async function replaceInstitutionRoles(
  tx: sql.Transaction,
  usuarioId: number,
  membershipId: number,
  roleNames: string[]
) {
  await new sql.Request(tx)
    .input("membershipId", sql.Int, membershipId)
    .query(`UPDATE dbo.UsuarioInstitucionRol SET Activo = 0 WHERE UsuarioInstitucionId = @membershipId`);

  for (const roleName of [...new Set(roleNames.map((role) => String(role).trim()))]) {
    if (roleName === "SUPER_ADMIN") {
      await new sql.Request(tx)
        .input("usuarioId", sql.Int, usuarioId)
        .input("roleName", sql.NVarChar, roleName)
        .query(`
          UPDATE ur
          SET Activo = 1
          FROM dbo.UsuarioRol ur
          INNER JOIN dbo.Rol r ON r.RolId = ur.RolId
          WHERE ur.UsuarioId = @usuarioId AND r.Nombre = @roleName;
          IF @@ROWCOUNT = 0
            INSERT INTO dbo.UsuarioRol (UsuarioId, RolId, Activo)
            SELECT @usuarioId, RolId, 1 FROM dbo.Rol WHERE Nombre = @roleName AND Activo = 1;
        `);
      continue;
    }
    const result = await new sql.Request(tx)
      .input("membershipId", sql.Int, membershipId)
      .input("usuarioId", sql.Int, usuarioId)
      .input("roleName", sql.NVarChar, roleName)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.Rol WHERE Nombre = @roleName AND Activo = 1)
          THROW 50001, 'El rol seleccionado no existe o está inactivo', 1;

        UPDATE uir
        SET Activo = 1
        FROM dbo.UsuarioInstitucionRol uir
        INNER JOIN dbo.Rol r ON r.RolId = uir.RolId
        WHERE uir.UsuarioInstitucionId = @membershipId AND r.Nombre = @roleName;

        IF @@ROWCOUNT = 0
        BEGIN
          INSERT INTO dbo.UsuarioInstitucionRol (UsuarioInstitucionId, RolId, Activo)
          SELECT @membershipId, RolId, 1 FROM dbo.Rol WHERE Nombre = @roleName AND Activo = 1;
        END;

        UPDATE ur
        SET Activo = 1
        FROM dbo.UsuarioRol ur
        INNER JOIN dbo.Rol r ON r.RolId = ur.RolId
        WHERE ur.UsuarioId = @usuarioId AND r.Nombre = @roleName;

        IF @@ROWCOUNT = 0
        BEGIN
          INSERT INTO dbo.UsuarioRol (UsuarioId, RolId, Activo)
          SELECT @usuarioId, RolId, 1 FROM dbo.Rol WHERE Nombre = @roleName AND Activo = 1;
        END;
        SELECT 1 AS Asignado;
      `);
    if (!result.recordset.length) throw new Error(`No se pudo asignar el rol ${roleName}`);
  }

  await new sql.Request(tx)
    .input("usuarioId", sql.Int, usuarioId)
    .query(`
      UPDATE ur
      SET Activo = CASE WHEN EXISTS (
        SELECT 1
        FROM dbo.UsuarioInstitucion ui
        INNER JOIN dbo.UsuarioInstitucionRol uir
          ON uir.UsuarioInstitucionId = ui.UsuarioInstitucionId
         AND uir.Activo = 1
        WHERE ui.UsuarioId = ur.UsuarioId
          AND ui.Activo = 1
          AND uir.RolId = ur.RolId
      ) THEN 1 ELSE 0 END
      FROM dbo.UsuarioRol ur
      INNER JOIN dbo.Rol r ON r.RolId = ur.RolId
      WHERE ur.UsuarioId = @usuarioId AND r.Nombre <> N'SUPER_ADMIN'
    `);
}

async function setGlobalSuperAdmin(tx: sql.Transaction, usuarioId: number, enabled: boolean) {
  await new sql.Request(tx)
    .input("usuarioId", sql.Int, usuarioId)
    .input("enabled", sql.Bit, enabled)
    .query(`
      UPDATE ur
      SET Activo = @enabled
      FROM dbo.UsuarioRol ur
      INNER JOIN dbo.Rol r ON r.RolId = ur.RolId
      WHERE ur.UsuarioId = @usuarioId AND r.Nombre = N'SUPER_ADMIN';

      IF @@ROWCOUNT = 0 AND @enabled = 1
        INSERT INTO dbo.UsuarioRol (UsuarioId, RolId, Activo)
        SELECT @usuarioId, RolId, 1 FROM dbo.Rol WHERE Nombre = N'SUPER_ADMIN' AND Activo = 1;
    `);
}

function escapeHtml(value: string) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function buildWelcomeUserHtml(params: {
  nombre: string;
  correo: string;
  numeroCedula: string;
}) {
  const nombre = escapeHtml(params.nombre);
  const correo = escapeHtml(params.correo);
  const numeroCedula = escapeHtml(params.numeroCedula);

  return `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #111827; line-height: 1.6;">
      <h2 style="margin-bottom: 8px;">Bienvenido a Profe360</h2>
      <p>Hola ${nombre},</p>
      <p>Se creó correctamente tu usuario en la plataforma.</p>
      <p><strong>Dirección:</strong> <a href="https://profe360cr.com">https://profe360cr.com</a></p>
      <p><strong>Usuario:</strong> ${correo}</p>
      <p><strong>Clave inicial:</strong> ${numeroCedula}</p>
      <p>Al ingresar por primera vez, el sistema te solicitará cambiar la clave.</p>
      <p style="margin-top: 24px;">Este correo es automático, por favor no responder.</p>
    </div>
  `;
}

function buildResetToCedulaHtml(params: {
  nombre: string;
  correo: string;
  numeroCedula: string;
}) {
  const nombre = escapeHtml(params.nombre);
  const correo = escapeHtml(params.correo);
  const numeroCedula = escapeHtml(params.numeroCedula);

  return `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #111827; line-height: 1.6;">
      <h2 style="margin-bottom: 8px;">Restablecimiento de clave - Profe360</h2>
      <p>Hola ${nombre},</p>
      <p>Un administrador restableció la clave de tu cuenta.</p>
      <p><strong>Dirección:</strong> <a href="https://profe360cr.com">https://profe360cr.com</a></p>
      <p><strong>Usuario:</strong> ${correo}</p>
      <p><strong>Clave restablecida:</strong> ${numeroCedula}</p>
      <p>Al ingresar nuevamente, el sistema te solicitará cambiar la clave.</p>
      <p style="margin-top: 24px;">Este correo es automático, por favor no responder.</p>
    </div>
  `;
}

async function enviarCorreoBienvenida(params: {
  correo: string;
  nombre: string;
  numeroCedula: string;
}) {
  try {
    const envio = await sendEmail({
      to: params.correo,
      subject: "Bienvenido a Profe360",
      html: buildWelcomeUserHtml({
        nombre: params.nombre,
        correo: params.correo,
        numeroCedula: params.numeroCedula
      }),
      text: `Hola ${params.nombre}

Se creó correctamente tu usuario en Profe360.

Dirección: https://profe360cr.com
Usuario: ${params.correo}
Clave inicial: ${params.numeroCedula}

Al ingresar por primera vez, el sistema te solicitará cambiar la clave.

Este correo es automático, por favor no responder.`
    });

    return envio;
  } catch (error) {
    console.error("No se pudo enviar el correo de bienvenida:", error);
    return null;
  }
}

router.get("/", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const pageSize = Math.min(500, Math.max(25, Number(req.query.pageSize || 100) || 100));
    const offset = (page - 1) * pageSize;

    const pool = await getPool();
    await ensureUsuarioSexoColumn(pool);


    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const institucionId = esSuperAdmin ? null : Number(req.auth?.institucionId || 0);

    const request = pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("q", sql.NVarChar, `%${q}%`)
      .input("offset", sql.Int, offset)
      .input("pageSize", sql.Int, pageSize);

    const result = await request.query(`
      WITH base AS (
        SELECT
          u.UsuarioId,
          COALESCE(ui.InstitucionId, u.InstitucionId) AS InstitucionId,
          ui.UsuarioInstitucionId,
          i.Nombre AS InstitucionNombre,
          i.NombreComercial AS InstitucionNombreComercial,
          u.Correo,
          u.NumeroCedula,
          u.Titulo,
          u.Nombre,
          u.PrimerApellido,
          u.SegundoApellido,
          u.Telefono,
          ui.Cargo AS Cargo,
          u.Sexo,
          u.Activo AS CuentaActiva,
          CONVERT(bit, CASE WHEN EXISTS (
            SELECT 1
            FROM dbo.UsuarioRol globalRole
            INNER JOIN dbo.Rol globalRoleCatalog ON globalRoleCatalog.RolId = globalRole.RolId
            WHERE globalRole.UsuarioId = u.UsuarioId
              AND globalRole.Activo = 1
              AND globalRoleCatalog.Activo = 1
              AND globalRoleCatalog.Nombre = N'SUPER_ADMIN'
          ) THEN 1 ELSE 0 END) AS EsSuperAdmin,
          CONVERT(bit, CASE WHEN u.Activo = 1 AND ISNULL(ui.Activo, 1) = 1 THEN 1 ELSE 0 END) AS Activo,
          COALESCE(STRING_AGG(r.Nombre, ', '), '') AS Roles
        FROM dbo.Usuario u
        LEFT JOIN dbo.UsuarioInstitucion ui
          ON ui.UsuarioId = u.UsuarioId
        LEFT JOIN dbo.Institucion i
          ON i.InstitucionId = COALESCE(ui.InstitucionId, u.InstitucionId)
        LEFT JOIN dbo.UsuarioInstitucionRol uir
          ON uir.UsuarioInstitucionId = ui.UsuarioInstitucionId
         AND uir.Activo = 1
        LEFT JOIN dbo.UsuarioRol ur
          ON ur.UsuarioId = u.UsuarioId
         AND ur.Activo = 1
         AND ui.UsuarioInstitucionId IS NULL
        LEFT JOIN dbo.Rol r
          ON r.RolId = COALESCE(uir.RolId, ur.RolId)
         AND r.Activo = 1
        WHERE (@institucionId IS NULL OR ui.InstitucionId = @institucionId)
          AND (
            @q = '%%'
            OR u.Correo LIKE @q
            OR u.NumeroCedula LIKE @q
            OR u.Titulo LIKE @q
            OR u.Nombre LIKE @q
            OR u.PrimerApellido LIKE @q
            OR u.SegundoApellido LIKE @q
            OR ui.Cargo LIKE @q
          )
        GROUP BY
          u.UsuarioId,
          COALESCE(ui.InstitucionId, u.InstitucionId),
          ui.UsuarioInstitucionId,
          i.Nombre,
          i.NombreComercial,
          u.Correo,
          u.NumeroCedula,
          u.Titulo,
          u.Nombre,
          u.PrimerApellido,
          u.SegundoApellido,
          u.Telefono,
          ui.Cargo,
          u.Sexo,
          u.Activo,
          ui.Activo
      )
      SELECT
        base.*,
        COUNT(1) OVER() AS TotalRegistros
      FROM base
      ORDER BY PrimerApellido, SegundoApellido, Nombre, UsuarioId
      OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
    `);

    const total = Number(result.recordset[0]?.TotalRegistros || 0);
    const items = result.recordset.map(({ TotalRegistros, ...row }: any) => row);

    return ok(res, { items, total, page, pageSize });
  } catch (error) {
    console.error("Error al listar usuarios:", error);
    return res.status(500).json({
      ok: false,
      message: "Error interno al listar usuarios"
    });
  }
});

router.get("/plantilla-excel", async (req, res) => {
  try {
    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");

    const wb = XLSX.utils.book_new();

    const instrucciones = [
      {
        Campo: "correo",
        Obligatorio: "Sí",
        Descripcion: "Correo del usuario, será también el usuario para ingresar"
      },
      {
        Campo: "numeroCedula",
        Obligatorio: "Sí",
        Descripcion: "Número de cédula del usuario, será la clave inicial"
      },
      {
        Campo: "nombre",
        Obligatorio: "Sí",
        Descripcion: "Nombre del usuario"
      },
      {
        Campo: "primerApellido",
        Obligatorio: "No",
        Descripcion: "Primer apellido"
      },
      {
        Campo: "segundoApellido",
        Obligatorio: "No",
        Descripcion: "Segundo apellido"
      },
      {
        Campo: "telefono",
        Obligatorio: "No",
        Descripcion: "Teléfono"
      },
      {
        Campo: "cargo",
        Obligatorio: "No",
        Descripcion: "Cargo del usuario. Ejemplo: Directora, Profesor, Auxiliar Administrativo"
      },
      {
        Campo: "sexo",
        Obligatorio: "No",
        Descripcion: "Masculino o Femenino"
      },
      {
        Campo: "rol",
        Obligatorio: "Sí",
        Descripcion: esSuperAdmin
          ? "SUPER_ADMIN, ADMIN_INSTITUCIONAL, PROFESOR, PROFESOR_GUIA, ADMINISTRATIVO, PADRE_FAMILIA"
          : "PROFESOR, PROFESOR_GUIA, ADMINISTRATIVO, PADRE_FAMILIA"
      },
      {
        Campo: "institucionId",
        Obligatorio: esSuperAdmin ? "Sí" : "No",
        Descripcion: esSuperAdmin
          ? "Solo para SUPER_ADMIN"
          : "Se ignora para roles institucionales"
      }
    ];

    const ejemplo = [
      {
        correo: "usuario1@colegio.edu",
        numeroCedula: "123456789",
        nombre: "María",
        primerApellido: "Pérez",
        segundoApellido: "Rojas",
        telefono: "88888888",
        cargo: "Profesor",
        sexo: "Femenino",
        rol: "PROFESOR",
        institucionId: esSuperAdmin ? "1" : ""
      }
    ];

    const wsInstrucciones = XLSX.utils.json_to_sheet(instrucciones);
    const wsUsuarios = XLSX.utils.json_to_sheet(ejemplo);

    XLSX.utils.book_append_sheet(wb, wsInstrucciones, "Instrucciones");
    XLSX.utils.book_append_sheet(wb, wsUsuarios, "Usuarios");

    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    res.setHeader(
      "Content-Disposition",
      'attachment; filename="plantilla_usuarios.xlsx"'
    );
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    return res.send(buffer);
  } catch (error) {
    console.error("Error generando plantilla de usuarios:", error);
    return res.status(500).json({
      ok: false,
      message: "No se pudo generar la plantilla"
    });
  }
});

router.post("/importar-excel", upload.single("archivo"), async (req, res) => {
  try {
    const pool = await getPool();
    await ensureUsuarioSexoColumn(pool);

    if (!req.file?.buffer) {
      return badRequest(res, "Debés adjuntar un archivo Excel");
    }

    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const currentRoles = req.auth?.roles || [];
    const authInstitucionId = Number(req.auth?.institucionId || 0);

    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames.includes("Usuarios")
      ? "Usuarios"
      : workbook.SheetNames[0];

    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json<any>(sheet, { defval: "" });

    if (!rows.length) {
      return badRequest(res, "El archivo no contiene registros para importar");
    }

    const resultados: Array<{
      fila: number;
      correo: string;
      estado: "OK" | "ERROR";
      motivo: string;
    }> = [];

    let totalOk = 0;
    let totalError = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const fila = i + 2;

      const correo = normalizeCorreo(row.correo);
      const numeroCedula = normalizeCedula(row.numeroCedula);
      const titulo = toNullableString(row.titulo);
      const nombre = String(row.nombre || "").trim();
      const primerApellido = toNullableString(row.primerApellido);
      const segundoApellido = toNullableString(row.segundoApellido);
      const telefono = toNullableString(row.telefono);
      const cargo = toNullableString(row.cargo);
      const sexo = normalizeSexo(row.sexo);
      const roleName = String(row.rol || "").trim();

      const targetInstitucionId = esSuperAdmin
        ? Number(row.institucionId || 0)
        : authInstitucionId;

      if (!correo || !numeroCedula || !nombre || !roleName) {
        resultados.push({
          fila,
          correo,
          estado: "ERROR",
          motivo: "correo, numeroCedula, nombre y rol son obligatorios"
        });
        totalError++;
        continue;
      }

      if (!validarRolesAsignables(currentRoles, [roleName])) {
        resultados.push({
          fila,
          correo,
          estado: "ERROR",
          motivo: `No tenés permisos para asignar el rol ${roleName}`
        });
        totalError++;
        continue;
      }

      if (!targetInstitucionId) {
        resultados.push({
          fila,
          correo,
          estado: "ERROR",
          motivo: "institucionId es obligatorio para este registro"
        });
        totalError++;
        continue;
      }

      try {
        const existeCorreo = await pool.request()
          .input("correo", sql.NVarChar, correo)
          .query(`
            SELECT TOP 1 UsuarioId
            FROM dbo.Usuario
            WHERE Correo = @correo
          `);

        if (existeCorreo.recordset.length > 0) {
          resultados.push({
            fila,
            correo,
            estado: "ERROR",
            motivo: "Ya existe un usuario con ese correo"
          });
          totalError++;
          continue;
        }

        const existeCedula = await pool.request()
          .input("numeroCedula", sql.NVarChar, numeroCedula)
          .query(`
            SELECT TOP 1 UsuarioId
            FROM dbo.Usuario
            WHERE NumeroCedula = @numeroCedula
          `);

        if (existeCedula.recordset.length > 0) {
          resultados.push({
            fila,
            correo,
            estado: "ERROR",
            motivo: "Ya existe un usuario con ese número de cédula"
          });
          totalError++;
          continue;
        }

        const tx = new sql.Transaction(pool);
        await tx.begin();

        try {
          const hash = await hashPassword(numeroCedula);

          const insertUser = await new sql.Request(tx)
            .input("institucionId", sql.Int, targetInstitucionId)
            .input("correo", sql.NVarChar, correo)
            .input("numeroCedula", sql.NVarChar, numeroCedula)
            .input("hashPassword", sql.NVarChar, hash)
            .input("titulo", sql.NVarChar, titulo)
            .input("nombre", sql.NVarChar, nombre)
            .input("primerApellido", sql.NVarChar, primerApellido)
            .input("segundoApellido", sql.NVarChar, segundoApellido)
            .input("telefono", sql.NVarChar, telefono)
            .input("cargo", sql.NVarChar, cargo)
            .input("sexo", sql.NVarChar, sexo)
            .query(`
              INSERT INTO dbo.Usuario
              (
                InstitucionId,
                Correo,
                NumeroCedula,
                HashPassword,
                Titulo,
                Nombre,
                PrimerApellido,
                SegundoApellido,
                Telefono,
                Cargo,
                Sexo,
                Activo,
                DebeCambiarPassword
              )
              OUTPUT
                INSERTED.UsuarioId,
                INSERTED.Correo,
                INSERTED.NumeroCedula,
                INSERTED.Titulo,
                INSERTED.Nombre,
                INSERTED.PrimerApellido,
                INSERTED.Sexo
              VALUES
              (
                @institucionId,
                @correo,
                @numeroCedula,
                @hashPassword,
                @titulo,
                @nombre,
                @primerApellido,
                @segundoApellido,
                @telefono,
                @cargo,
                @sexo,
                1,
                1
              )
            `);

          const createdUser = insertUser.recordset[0];
          const membershipId = await ensureInstitutionMembership(tx, Number(createdUser.UsuarioId), targetInstitucionId, cargo);
          await replaceInstitutionRoles(tx, Number(createdUser.UsuarioId), membershipId, [roleName]);

          await tx.commit();
          invalidateInstitutionAccessCache(Number(createdUser.UsuarioId), targetInstitucionId);

          const nombreCompleto =
            `${createdUser.Nombre || ""} ${createdUser.PrimerApellido || ""}`.trim() ||
            "Usuario";

          await enviarCorreoBienvenida({
            correo: createdUser.Correo,
            nombre: nombreCompleto,
            numeroCedula: createdUser.NumeroCedula
          });

          resultados.push({
            fila,
            correo,
            estado: "OK",
            motivo: "Usuario importado correctamente"
          });
          totalOk++;
        } catch (innerError: any) {
          try {
            await tx.rollback();
          } catch {}

          resultados.push({
            fila,
            correo,
            estado: "ERROR",
            motivo:
              innerError?.message || "No se pudo importar el usuario"
          });
          totalError++;
        }
      } catch (error: any) {
        resultados.push({
          fila,
          correo,
          estado: "ERROR",
          motivo: error?.message || "No se pudo procesar el registro"
        });
        totalError++;
      }
    }

    return ok(
      res,
      {
        totalRegistros: rows.length,
        totalOk,
        totalError,
        resultados
      },
      "Importación procesada correctamente"
    );
  } catch (error) {
    console.error("Error importando usuarios:", error);
    return res.status(500).json({
      ok: false,
      message: "No se pudo importar el archivo Excel"
    });
  }
});

router.post("/vincular", async (req, res) => {
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  try {
    const correo = normalizeCorreo(req.body?.correo);
    const roleNames = Array.isArray(req.body?.roleNames) ? req.body.roleNames.map(String) : [];
    const cargo = toNullableString(req.body?.cargo);
    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const institucionId = esSuperAdmin
      ? Number(req.body?.institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);

    if (!correo || !institucionId || !roleNames.length) {
      return badRequest(res, "correo, institucionId y al menos un rol son obligatorios");
    }
    if (roleNames.includes("SUPER_ADMIN")) {
      return badRequest(res, "SUPER_ADMIN es un permiso global y no se puede asignar como vínculo institucional");
    }
    if (!validarRolesAsignables(req.auth?.roles || [], roleNames)) {
      return res.status(403).json({ ok: false, message: "No tenés permisos para asignar uno o más de los roles seleccionados" });
    }

    const institution = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .query(`SELECT TOP 1 InstitucionId FROM dbo.Institucion WHERE InstitucionId = @institucionId AND Activo = 1`);
    if (!institution.recordset.length) return badRequest(res, "El centro educativo no existe o está inactivo");

    const userResult = await pool.request()
      .input("correo", sql.NVarChar, correo)
      .query(`
        SELECT TOP 1 UsuarioId, Activo, Correo, Nombre, PrimerApellido
        FROM dbo.Usuario
        WHERE Correo = @correo
      `);
    if (!userResult.recordset.length) {
      return res.status(404).json({ ok: false, code: "CUENTA_NO_EXISTE", message: "No existe una cuenta con ese correo; creá el usuario para este centro" });
    }
    const account = userResult.recordset[0];
    if (!account.Activo) return badRequest(res, "La cuenta está inactiva; no se puede vincular a otro centro");

    const currentMembership = await pool.request()
      .input("usuarioId", sql.Int, account.UsuarioId)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT TOP 1 Activo
        FROM dbo.UsuarioInstitucion
        WHERE UsuarioId = @usuarioId AND InstitucionId = @institucionId
      `);
    if (currentMembership.recordset[0]?.Activo) {
      return res.status(409).json({ ok: false, code: "VINCULO_DUPLICADO", message: "La cuenta ya está vinculada a este centro" });
    }

    await tx.begin();
    const membershipId = await ensureInstitutionMembership(tx, Number(account.UsuarioId), institucionId, cargo);
    await replaceInstitutionRoles(tx, Number(account.UsuarioId), membershipId, roleNames);
    await tx.commit();
    invalidateInstitutionAccessCache(Number(account.UsuarioId), institucionId);

    return created(res, {
      UsuarioId: account.UsuarioId,
      UsuarioInstitucionId: membershipId,
      InstitucionId: institucionId,
      Correo: account.Correo
    }, "Cuenta vinculada correctamente al centro educativo");
  } catch (error: any) {
    try { await tx.rollback(); } catch {}
    if (error?.number === 2627 || error?.number === 2601) {
      return res.status(409).json({ ok: false, code: "VINCULO_DUPLICADO", message: "La cuenta ya está vinculada a este centro" });
    }
    console.error("Error al vincular una cuenta existente:", error);
    return res.status(500).json({ ok: false, message: "No se pudo vincular la cuenta existente" });
  }
});

router.post("/", async (req, res) => {
  const txPool = await getPool();
  const tx = new sql.Transaction(txPool);

  try {
    const {
      correo,
      numeroCedula,
      titulo,
      nombre,
      primerApellido,
      segundoApellido,
      telefono,
      cargo,
      sexo,
      institucionId,
      roleNames = [],
      esSuperAdmin = false
    } = req.body;

    const correoNormalizado = normalizeCorreo(correo);
    const numeroCedulaNormalizado = normalizeCedula(numeroCedula);
    const sexoNormalizado = normalizeSexo(sexo);
    const tituloNormalizado = toNullableString(titulo);

    if (!correoNormalizado || !numeroCedulaNormalizado || !nombre) {
      return badRequest(res, "correo, numeroCedula y nombre son obligatorios");
    }

    if (!Array.isArray(roleNames) || (!roleNames.length && !esSuperAdmin)) {
      return badRequest(res, "Seleccioná al menos un rol institucional o el acceso global de super administrador");
    }

    if (esSuperAdmin && !(req.auth?.roles || []).includes("SUPER_ADMIN")) {
      return res.status(403).json({ ok: false, message: "Solo un super administrador puede asignar acceso global" });
    }

    if (!validarRolesAsignables(req.auth?.roles || [], roleNames)) {
      return res.status(403).json({
        ok: false,
        message: "No tenés permisos para asignar uno o más de los roles seleccionados"
      });
    }

    const actorIsSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const targetInstitutionValue = actorIsSuperAdmin
      ? Number(institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);
    const targetInstitucionId = targetInstitutionValue > 0 ? targetInstitutionValue : null;

    if (!targetInstitucionId && (!actorIsSuperAdmin || !esSuperAdmin || roleNames.length > 0)) {
      return badRequest(res, "Seleccioná el centro educativo para asignar roles institucionales");
    }

    const pool = await getPool();
    await ensureUsuarioSexoColumn(pool);

    const existeCorreo = await pool.request()
      .input("correo", sql.NVarChar, correoNormalizado)
      .query(`
        SELECT TOP 1 UsuarioId
        FROM dbo.Usuario
        WHERE Correo = @correo
      `);

    if (existeCorreo.recordset.length > 0) {
      return res.status(409).json({
        ok: false,
        code: "USUARIO_DUPLICADO",
        message: "Ya existe un usuario con ese correo"
      });
    }

    const existeCedula = await pool.request()
      .input("numeroCedula", sql.NVarChar, numeroCedulaNormalizado)
      .query(`
        SELECT TOP 1 UsuarioId
        FROM dbo.Usuario
        WHERE NumeroCedula = @numeroCedula
      `);

    if (existeCedula.recordset.length > 0) {
      return res.status(409).json({
        ok: false,
        code: "CEDULA_DUPLICADA",
        message: "Ya existe un usuario con ese número de cédula"
      });
    }

    await tx.begin();

    const hash = await hashPassword(numeroCedulaNormalizado);

    const insertUser = await new sql.Request(tx)
      .input("institucionId", sql.Int, targetInstitucionId)
      .input("correo", sql.NVarChar, correoNormalizado)
      .input("numeroCedula", sql.NVarChar, numeroCedulaNormalizado)
      .input("hashPassword", sql.NVarChar, hash)
      .input("titulo", sql.NVarChar, tituloNormalizado)
      .input("nombre", sql.NVarChar, nombre)
      .input("primerApellido", sql.NVarChar, primerApellido || null)
      .input("segundoApellido", sql.NVarChar, segundoApellido || null)
       .input("telefono", sql.NVarChar, telefono || null)
      .input("sexo", sql.NVarChar, sexoNormalizado)
      .query(`
        INSERT INTO dbo.Usuario
        (
          InstitucionId,
          Correo,
          NumeroCedula,
          HashPassword,
          Titulo,
          Nombre,
          PrimerApellido,
          SegundoApellido,
          Telefono,
          Cargo,
          Sexo,
          Activo,
          DebeCambiarPassword
        )
        OUTPUT
          INSERTED.UsuarioId,
          INSERTED.InstitucionId,
          INSERTED.Correo,
          INSERTED.NumeroCedula,
          INSERTED.Titulo,
          INSERTED.Nombre,
          INSERTED.PrimerApellido,
          INSERTED.Cargo,
          INSERTED.Sexo,
          INSERTED.Activo
        VALUES
        (
          @institucionId,
          @correo,
          @numeroCedula,
          @hashPassword,
          @titulo,
          @nombre,
          @primerApellido,
          @segundoApellido,
          @telefono,
          @cargo,
          @sexo,
          1,
          1
        )
      `);

    const createdUser = insertUser.recordset[0];
    if (targetInstitucionId) {
      const membershipId = await ensureInstitutionMembership(tx, Number(createdUser.UsuarioId), targetInstitucionId, toNullableString(cargo));
      await replaceInstitutionRoles(tx, Number(createdUser.UsuarioId), membershipId, roleNames);
    }
    if (actorIsSuperAdmin) {
      await setGlobalSuperAdmin(tx, Number(createdUser.UsuarioId), Boolean(esSuperAdmin));
    }

    await tx.commit();
    if (targetInstitucionId) invalidateInstitutionAccessCache(Number(createdUser.UsuarioId), targetInstitucionId);

    let message = "Usuario creado correctamente";

    const nombreCompleto =
      `${createdUser.Nombre || ""} ${createdUser.PrimerApellido || ""}`.trim() ||
      "Usuario";

    const envio = await enviarCorreoBienvenida({
      correo: createdUser.Correo,
      nombre: nombreCompleto,
      numeroCedula: createdUser.NumeroCedula
    });

    if (envio && (envio as any).modo === "simulado") {
      message =
        "Usuario creado correctamente. El correo quedó en modo simulado porque falta configurar Resend";
    }

    return created(res, createdUser, message);
  } catch (error: any) {
    try {
      if ((tx as any)?._aborted === false || (tx as any)?._aborted == null) {
        await tx.rollback();
      }
    } catch {}

    console.error("Error al crear usuario:", error);

    if (error?.number === 2627 || error?.number === 2601) {
      return res.status(409).json({
        ok: false,
        code: "USUARIO_DUPLICADO",
        message: "Ya existe un usuario con ese correo o número de cédula"
      });
    }

    return res.status(500).json({
      ok: false,
      message: "Error interno al crear usuario"
    });
  }
});

router.put("/:id", async (req, res) => {
  const txPool = await getPool();
  const tx = new sql.Transaction(txPool);

  try {
    const id = Number(req.params.id);
    const {
      correo,
      numeroCedula,
      titulo,
      nombre,
      primerApellido,
      segundoApellido,
      telefono,
      cargo,
      sexo,
      roleNames = [],
      esSuperAdmin: globalSuperAdminRequested,
      institucionId
    } = req.body;

    const correoNormalizado = normalizeCorreo(correo);
    const numeroCedulaNormalizado = normalizeCedula(numeroCedula);
    const sexoNormalizado = normalizeSexo(sexo);
    const tituloNormalizado = toNullableString(titulo);

    if (!id) {
      return badRequest(res, "Id inválido");
    }

    if (!correoNormalizado || !numeroCedulaNormalizado || !nombre) {
      return badRequest(res, "correo, numeroCedula y nombre son obligatorios");
    }

    if (!Array.isArray(roleNames) || (!roleNames.length && !globalSuperAdminRequested)) {
      return badRequest(res, "Seleccioná al menos un rol institucional o el acceso global de super administrador");
    }

    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    if (globalSuperAdminRequested !== undefined && !esSuperAdmin) {
      return res.status(403).json({ ok: false, message: "Solo un super administrador puede modificar el acceso global" });
    }
    if (globalSuperAdminRequested && !esSuperAdmin) {
      return res.status(403).json({ ok: false, message: "Solo un super administrador puede asignar acceso global" });
    }

    if (!validarRolesAsignables(req.auth?.roles || [], roleNames)) {
      return res.status(403).json({
        ok: false,
        message: "No tenés permisos para asignar uno o más de los roles seleccionados"
      });
    }

    const targetInstitucionId = esSuperAdmin
      ? Number(institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);

    if (!targetInstitucionId && (!esSuperAdmin || !globalSuperAdminRequested || roleNames.length > 0)) {
      return badRequest(res, "Seleccioná un centro para administrar roles institucionales");
    }

    const pool = await getPool();
    await ensureUsuarioSexoColumn(pool);

    const existeCorreo = await pool.request()
      .input("correo", sql.NVarChar, correoNormalizado)
      .input("id", sql.Int, id)
      .query(`
        SELECT TOP 1 UsuarioId
        FROM dbo.Usuario
        WHERE Correo = @correo
          AND UsuarioId <> @id
      `);

    if (existeCorreo.recordset.length > 0) {
      return res.status(409).json({
        ok: false,
        code: "USUARIO_DUPLICADO",
        message: "Ya existe otro usuario con ese correo"
      });
    }

    const existeCedula = await pool.request()
      .input("numeroCedula", sql.NVarChar, numeroCedulaNormalizado)
      .input("id", sql.Int, id)
      .query(`
        SELECT TOP 1 UsuarioId
        FROM dbo.Usuario
        WHERE NumeroCedula = @numeroCedula
          AND UsuarioId <> @id
      `);

    if (existeCedula.recordset.length > 0) {
      return res.status(409).json({
        ok: false,
        code: "CEDULA_DUPLICADA",
        message: "Ya existe otro usuario con ese número de cédula"
      });
    }

    if (!targetInstitucionId) {
      await tx.begin();
      const updateGlobalUser = await new sql.Request(tx)
        .input("id", sql.Int, id)
        .input("correo", sql.NVarChar, correoNormalizado)
        .input("numeroCedula", sql.NVarChar, numeroCedulaNormalizado)
        .input("titulo", sql.NVarChar, tituloNormalizado)
        .input("nombre", sql.NVarChar, nombre)
        .input("primerApellido", sql.NVarChar, primerApellido || null)
        .input("segundoApellido", sql.NVarChar, segundoApellido || null)
        .input("telefono", sql.NVarChar, telefono || null)
        .input("sexo", sql.NVarChar, sexoNormalizado)
        .query(`
          UPDATE dbo.Usuario
          SET Correo = @correo, NumeroCedula = @numeroCedula, Titulo = @titulo,
              Nombre = @nombre, PrimerApellido = @primerApellido, SegundoApellido = @segundoApellido,
              Telefono = @telefono, Sexo = @sexo, UpdatedAt = SYSDATETIME()
          OUTPUT INSERTED.UsuarioId, INSERTED.InstitucionId, INSERTED.Correo,
                 INSERTED.NumeroCedula, INSERTED.Titulo, INSERTED.Nombre,
                 INSERTED.PrimerApellido, INSERTED.Cargo, INSERTED.Sexo, INSERTED.Activo
          WHERE UsuarioId = @id
        `);
      if (!updateGlobalUser.recordset.length) {
        await tx.rollback();
        return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
      }
      await setGlobalSuperAdmin(tx, id, true);
      await tx.commit();
      invalidateInstitutionAccessCache(id);
      return ok(res, updateGlobalUser.recordset[0], "Usuario global actualizado correctamente");
    }

    await tx.begin();

    const updateResult = await new sql.Request(tx)
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, targetInstitucionId)
      .input("correo", sql.NVarChar, correoNormalizado)
      .input("numeroCedula", sql.NVarChar, numeroCedulaNormalizado)
      .input("titulo", sql.NVarChar, tituloNormalizado)
      .input("nombre", sql.NVarChar, nombre)
      .input("primerApellido", sql.NVarChar, primerApellido || null)
      .input("segundoApellido", sql.NVarChar, segundoApellido || null)
       .input("telefono", sql.NVarChar, telefono || null)
      .input("cargo", sql.NVarChar, cargo || null)
      .input("sexo", sql.NVarChar, sexoNormalizado)
      .query(`
        UPDATE dbo.Usuario
        SET
          Correo = @correo,
          NumeroCedula = @numeroCedula,
          Titulo = @titulo,
          Nombre = @nombre,
          PrimerApellido = @primerApellido,
          SegundoApellido = @segundoApellido,
          Telefono = @telefono,
          Sexo = @sexo,
          UpdatedAt = SYSDATETIME()
        OUTPUT
          INSERTED.UsuarioId,
          INSERTED.InstitucionId,
          INSERTED.Correo,
          INSERTED.NumeroCedula,
          INSERTED.Titulo,
          INSERTED.Nombre,
          INSERTED.PrimerApellido,
          INSERTED.Cargo,
          INSERTED.Sexo,
          INSERTED.Activo
        WHERE UsuarioId = @id
          AND EXISTS (
            SELECT 1 FROM dbo.UsuarioInstitucion ui
            WHERE ui.UsuarioId = dbo.Usuario.UsuarioId
              AND ui.InstitucionId = @institucionId
          )
      `);

    if (!updateResult.recordset.length) {
      await tx.rollback();
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado"
      });
    }

    const membershipResult = await new sql.Request(tx)
      .input("usuarioId", sql.Int, id)
      .input("institucionId", sql.Int, targetInstitucionId)
      .query(`
        SELECT TOP 1 UsuarioInstitucionId
        FROM dbo.UsuarioInstitucion
        WHERE UsuarioId = @usuarioId AND InstitucionId = @institucionId
      `);
    const membershipId = Number(membershipResult.recordset[0]?.UsuarioInstitucionId || 0);
    if (!membershipId) {
      await tx.rollback();
      return res.status(404).json({ ok: false, message: "No existe el vínculo del usuario con este centro" });
    }
    await new sql.Request(tx)
      .input("membershipId", sql.Int, membershipId)
      .input("cargo", sql.NVarChar(100), toNullableString(cargo))
      .query(`UPDATE dbo.UsuarioInstitucion SET Cargo = @cargo, UpdatedAt = SYSDATETIME() WHERE UsuarioInstitucionId = @membershipId`);
    await replaceInstitutionRoles(tx, id, membershipId, roleNames);

    if (esSuperAdmin) {
      await setGlobalSuperAdmin(
        tx,
        id,
        globalSuperAdminRequested === undefined
          ? roleNames.includes("SUPER_ADMIN")
          : Boolean(globalSuperAdminRequested)
      );
    }

    await tx.commit();
    invalidateInstitutionAccessCache(id, targetInstitucionId);

    return ok(res, updateResult.recordset[0], "Usuario actualizado correctamente");
  } catch (error: any) {
    try {
      if ((tx as any)?._aborted === false || (tx as any)?._aborted == null) {
        await tx.rollback();
      }
    } catch {}

    console.error("Error al actualizar usuario:", error);

    if (error?.number === 2627 || error?.number === 2601) {
      return res.status(409).json({
        ok: false,
        code: "USUARIO_DUPLICADO",
        message: "Ya existe otro usuario con ese correo o número de cédula"
      });
    }

    return res.status(500).json({
      ok: false,
      message: "Error interno al actualizar usuario"
    });
  }
});

router.post("/:id/restablecer-clave", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!id) {
      return badRequest(res, "Id inválido");
    }

    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const institucionId = esSuperAdmin
      ? Number(req.body?.institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);
    if (!institucionId) return badRequest(res, "institucionId es obligatorio para esta acción");
    const pool = await getPool();

    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT TOP 1
          u.UsuarioId,
          u.Correo,
          u.NumeroCedula,
          u.Nombre,
          u.PrimerApellido,
          u.Activo
        FROM dbo.Usuario u
        WHERE u.UsuarioId = @id
          AND EXISTS (
            SELECT 1 FROM dbo.UsuarioInstitucion ui
            WHERE ui.UsuarioId = u.UsuarioId AND ui.InstitucionId = @institucionId
          )
      `);

    if (!result.recordset.length) {
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado"
      });
    }

    invalidateInstitutionAccessCache(id, institucionId);

    const user = result.recordset[0];

    if (!user.Activo) {
      return res.status(400).json({
        ok: false,
        message: "No se puede restablecer la clave de un usuario inactivo"
      });
    }

    if (!user.Correo || !user.NumeroCedula) {
      return res.status(400).json({
        ok: false,
        message: "El usuario debe tener correo y número de cédula para restablecer la clave"
      });
    }

    const hash = await hashPassword(String(user.NumeroCedula).trim());

    await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .input("hashPassword", sql.NVarChar, hash)
      .query(`
        UPDATE dbo.Usuario
        SET
          HashPassword = @hashPassword,
          DebeCambiarPassword = 1,
          UpdatedAt = SYSDATETIME()
        WHERE UsuarioId = @id
          AND EXISTS (
            SELECT 1 FROM dbo.UsuarioInstitucion ui
            WHERE ui.UsuarioId = dbo.Usuario.UsuarioId AND ui.InstitucionId = @institucionId
          )
      `);

    const nombre = `${user.Nombre || ""} ${user.PrimerApellido || ""}`.trim() || "Usuario";

    await sendEmail({
      to: user.Correo,
      subject: "Restablecimiento de clave - Profe360",
      html: buildResetToCedulaHtml({
        nombre,
        correo: user.Correo,
        numeroCedula: String(user.NumeroCedula).trim()
      }),
      text: `Hola ${nombre}

Un administrador restableció la clave de tu cuenta en Profe360.

Dirección: https://profe360cr.com
Usuario: ${user.Correo}
Clave restablecida: ${String(user.NumeroCedula).trim()}

Al ingresar nuevamente, el sistema te solicitará cambiar la clave.

Este correo es automático, por favor no responder.`
    });

    return ok(
      res,
      {
        enviado: true,
        usuarioId: user.UsuarioId,
        correo: user.Correo
      },
      `La clave fue restablecida a la cédula y se notificó a ${user.Correo}`
    );
  } catch (error) {
    console.error("Error al restablecer la clave del usuario:", error);
    return res.status(500).json({
      ok: false,
      message: "Error interno al restablecer la clave del usuario"
    });
  }
});

router.patch("/:id/inactivar", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!id) {
      return badRequest(res, "Id inválido");
    }

    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const institucionId = esSuperAdmin
      ? Number(req.body?.institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);
    if (!institucionId) return badRequest(res, "institucionId es obligatorio para esta acción");

    const pool = await getPool();

    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        UPDATE dbo.UsuarioInstitucion
        SET
          Activo = 0,
          UpdatedAt = SYSDATETIME()
        OUTPUT INSERTED.UsuarioId
        WHERE UsuarioId = @id AND InstitucionId = @institucionId
      `);

    if (!result.recordset.length) {
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado"
      });
    }

    invalidateInstitutionAccessCache(id, institucionId);

    return ok(res, { UsuarioId: id }, "Usuario inactivado correctamente");
  } catch (error) {
    console.error("Error al inactivar usuario:", error);
    return res.status(500).json({
      ok: false,
      message: "Error interno al inactivar usuario"
    });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!id) {
      return badRequest(res, "Id inválido");
    }

    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const institucionId = esSuperAdmin
      ? Number(req.body?.institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);
    if (!institucionId) return badRequest(res, "institucionId es obligatorio para esta acción");

    const pool = await getPool();

    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        UPDATE dbo.UsuarioInstitucion
        SET
          Activo = 0,
          UpdatedAt = SYSDATETIME()
        OUTPUT INSERTED.UsuarioId
        WHERE UsuarioId = @id AND InstitucionId = @institucionId
      `);

    if (!result.recordset.length) {
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado"
      });
    }

    return ok(res, { UsuarioId: id }, "Usuario inactivado correctamente");
  } catch (error) {
    console.error("Error al inactivar usuario:", error);
    return res.status(500).json({
      ok: false,
      message: "Error interno al inactivar usuario"
    });
  }
});

router.delete("/:id/eliminar", async (req, res) => {
  const txPool = await getPool();
  const tx = new sql.Transaction(txPool);

  try {
    const id = Number(req.params.id);

    if (!id) {
      return badRequest(res, "Id inválido");
    }

    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const institucionId = esSuperAdmin
      ? Number(req.body?.institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);
    if (!institucionId) return badRequest(res, "institucionId es obligatorio para esta acción");

    await tx.begin();

    const exists = await new sql.Request(tx)
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT TOP 1 UsuarioId
        FROM dbo.UsuarioInstitucion
        WHERE UsuarioId = @id AND InstitucionId = @institucionId
      `);

    if (!exists.recordset.length) {
      await tx.rollback();
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado"
      });
    }

    await new sql.Request(tx)
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        UPDATE dbo.UsuarioInstitucion
        SET Activo = 0, UpdatedAt = SYSDATETIME()
        WHERE UsuarioId = @id AND InstitucionId = @institucionId
      `);

    await tx.commit();
    invalidateInstitutionAccessCache(id, institucionId);

    return ok(res, { UsuarioId: id, InstitucionId: institucionId }, "Cuenta desvinculada de este centro educativo");
  } catch (error: any) {
    try {
      await tx.rollback();
    } catch {}

    console.error("Error eliminando usuario:", error);

    if (error?.number === 547) {
      return res.status(400).json({
        ok: false,
        message:
          "No se puede eliminar el usuario porque tiene información relacionada en el sistema"
      });
    }

    return res.status(500).json({
      ok: false,
      message: "Error interno al eliminar el usuario"
    });
  }
});

router.patch("/:id/reactivar", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!id) {
      return badRequest(res, "Id inválido");
    }

    const esSuperAdmin = (req.auth?.roles || []).includes("SUPER_ADMIN");
    const institucionId = esSuperAdmin
      ? Number(req.body?.institucionId || req.auth?.institucionId || 0)
      : Number(req.auth?.institucionId || 0);
    if (!institucionId) return badRequest(res, "institucionId es obligatorio para esta acción");

    const pool = await getPool();
    const tx = new sql.Transaction(pool);
    await tx.begin();

    const account = await new sql.Request(tx)
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT TOP 1 u.Activo AS CuentaActiva
        FROM dbo.Usuario u
        INNER JOIN dbo.UsuarioInstitucion ui ON ui.UsuarioId = u.UsuarioId
        WHERE u.UsuarioId = @id AND ui.InstitucionId = @institucionId
      `);

    if (!account.recordset.length) {
      await tx.rollback();
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }

    if (!account.recordset[0].CuentaActiva && !esSuperAdmin) {
      await tx.rollback();
      return res.status(403).json({
        ok: false,
        message: "La cuenta está desactivada globalmente; solo un super administrador puede reactivarla"
      });
    }

    if (!account.recordset[0].CuentaActiva) {
      await new sql.Request(tx)
        .input("id", sql.Int, id)
        .query(`UPDATE dbo.Usuario SET Activo = 1, UpdatedAt = SYSDATETIME() WHERE UsuarioId = @id`);
    }

    const result = await new sql.Request(tx)
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        UPDATE dbo.UsuarioInstitucion
        SET Activo = 1, UpdatedAt = SYSDATETIME()
        OUTPUT INSERTED.UsuarioId
        WHERE UsuarioId = @id AND InstitucionId = @institucionId
      `);

    if (!result.recordset.length) {
      await tx.rollback();
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }
    await tx.commit();

    invalidateInstitutionAccessCache(id, institucionId);

    return ok(res, { UsuarioId: id }, "Usuario reactivado correctamente");
  } catch (error) {
    console.error("Error al reactivar usuario:", error);
    return res.status(500).json({
      ok: false,
      message: "Error interno al reactivar usuario"
    });
  }
});

export default router;
