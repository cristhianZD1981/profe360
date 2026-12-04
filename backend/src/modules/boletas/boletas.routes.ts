import { Router } from "express";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { autorizarReporteGuia } from "../reportes/profe-guia-access";
import { applyInstitutionScope, requireAuth, requireRoles } from "../../middlewares/auth.middleware";
import { getPool, sql } from "../../config/database";
import { env } from "../../config/env";
import { ok, badRequest } from "../../utils/http";
import { sendEmail } from "../../services/email.service";
import { sendWhatsAppNotification } from "../../services/whatsapp.service";
import { getCostaRicaIsoDate } from "../../utils/date.utils";
import { buildWhatsAppWabaPayload, normalizeWhatsAppPhone, resolveWhatsAppPhonesForNotification } from "../../utils/whatsapp.utils";
import { getGuardianEmailCopiesByStudent, mergeEmailCopies } from "../../utils/guardian-email-copies";

const router = Router();
const MAIL_FROM_NOTIFICACIONES = "info@profe360cr.com";
const FORMULARIO_TRANSPORTE_2027_DATA_URI = `data:image/png;base64,${readFileSync(resolve(__dirname, "../../../assets/FormularioTE01-2027.png")).toString("base64")}`;

router.use(requireAuth);
router.use(applyInstitutionScope());
router.use(
  requireRoles(
    "SUPER_ADMIN",
    "ADMIN_INSTITUCIONAL",
    "ADMINISTRATIVO",
    "PROFESOR_GUIA",
    "PROFESOR"
  )
);

const ADMIN_CONDUCTA_ROLES = ["ADMIN_INSTITUCIONAL", "ADMINISTRATIVO"];

function escapeHtml(value: any) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatDate(value?: any) {
  if (!value) return "";
  const d = new Date(value);
  if (!Number.isNaN(d.getTime())) {
    return d.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

function formatDateDayMonthYear(value?: any) {
  const iso = formatDate(value);
  const parts = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return parts ? `${parts[3]}-${parts[2]}-${parts[1]}` : iso;
}

function formatDateSlash(value?: any) {
  const iso = formatDate(value);
  const parts = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return parts ? `${parts[3]}/${parts[2]}/${parts[1]}` : iso;
}

function formatGuardianType(value?: any) {
  const type = String(value || "Encargado").trim().toLocaleLowerCase("es");
  return type.replace(/(^|\s)\p{L}/gu, letter => letter.toLocaleUpperCase("es"));
}

function buildConsecutivoCodigo(prefijo?: string | null, siguienteNumero?: number | null, anioLectivo?: string | null) {
  const prefijoSeguro = String(prefijo || "").trim();
  const anioSeguro = String(anioLectivo || "").trim();
  const numero = String(Number(siguienteNumero || 0)).padStart(3, "0");
  return [prefijoSeguro, numero, anioSeguro].filter(Boolean).join("-");
}

function getInstitutionId(req: any, res: any) {
  const institucionId = req.auth?.institucionId ?? null;

  if (!institucionId) {
    badRequest(res, "El usuario no tiene institución asignada");
    return null;
  }

  return Number(institucionId);
}

async function sendBoletaConductaEmail(input: {
  to: string;
  cc?: string | string[];
  subject: string;
  html: string;
  text: string;
  attachments: Array<{
    filename: string;
    content: string;
    type?: string;
    disposition?: "attachment" | "inline";
  }>;
}) {
  try {
    return await sendEmail({
      from: MAIL_FROM_NOTIFICACIONES,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      html: input.html,
      text: input.text,
      attachments: input.attachments
    });
  } catch (primaryError: any) {
    const fallbackFrom = String(env.mail.fromEmail || "").trim();
    if (!fallbackFrom || fallbackFrom.toLowerCase() === MAIL_FROM_NOTIFICACIONES.toLowerCase()) {
      throw primaryError;
    }
    return await sendEmail({
      from: fallbackFrom,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      html: input.html,
      text: input.text,
      attachments: input.attachments
    });
  }
}

async function sendBoletaConductaWhatsApp(params: { telefono?: string | null; mensaje: string }) {
  const telefono = normalizeWhatsAppPhone(params.telefono);
  if (!telefono) return { enviado: false, modo: "omitido", motivo: "Sin telefono valido para WhatsApp" };

  const mode = String(process.env.WHATSAPP_MODE || "simulado").trim().toLowerCase();
  const provider = String(process.env.WHATSAPP_PROVIDER || "generic").trim().toLowerCase();
  const webhookUrl = String(process.env.WHATSAPP_WEBHOOK_URL || "").trim() ||
    (provider === "2chat-waba" ? "https://api.p.2chat.io/open/waba/send-message" :
      provider === "2chat" ? "https://api.p.2chat.io/open/whatsapp/send-message" : "");
  const webhookToken = String(process.env.WHATSAPP_WEBHOOK_TOKEN || "").trim();
  const webhookAuthHeader = String(process.env.WHATSAPP_WEBHOOK_AUTH_HEADER || "Authorization").trim() || "Authorization";
  const fromNumber = normalizeWhatsAppPhone(process.env.WHATSAPP_FROM_NUMBER || "");

  if (mode !== "webhook" || !webhookUrl) {
    console.log("WhatsApp boleta simulado:", { telefono, mensaje: params.mensaje });
    return { enviado: false, modo: "simulado", telefono, motivo: webhookUrl ? "WHATSAPP_MODE no es webhook" : "WHATSAPP_WEBHOOK_URL no configurado" };
  }

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let payload: Record<string, any> = {
      telefono,
      mensaje: String(params.mensaje || ""),
      canal: "whatsapp",
      origen: "profe360-boleta-conducta"
    };

    if (provider === "2chat") {
      if (!webhookToken) return { enviado: false, modo: "webhook", telefono, motivo: "WHATSAPP_WEBHOOK_TOKEN no configurado para 2Chat" };
      if (!fromNumber) return { enviado: false, modo: "webhook", telefono, motivo: "WHATSAPP_FROM_NUMBER no configurado para 2Chat" };
      headers["X-User-API-Key"] = webhookToken;
      payload = {
        from_number: fromNumber,
        to_number: telefono,
        text: String(params.mensaje || "")
      };
    } else if (provider === "2chat-waba") {
      if (!webhookToken) return { enviado: false, modo: "webhook", telefono, motivo: "WHATSAPP_WEBHOOK_TOKEN no configurado para 2Chat WABA" };
      if (!fromNumber) return { enviado: false, modo: "webhook", telefono, motivo: "WHATSAPP_FROM_NUMBER no configurado para 2Chat WABA" };
      const wabaPayload = buildWhatsAppWabaPayload({ fromNumber, toNumber: telefono, message: String(params.mensaje || "") });
      if (!wabaPayload) return { enviado: false, modo: "webhook", telefono, motivo: "WHATSAPP_WABA_TEMPLATE_UUID no configurado para mensajes WABA" };
      headers["X-User-API-Key"] = webhookToken;
      payload = wabaPayload;
    } else if (webhookToken) {
      headers[webhookAuthHeader] = webhookToken.toLowerCase().startsWith("bearer ")
        ? webhookToken
        : `Bearer ${webhookToken}`;
    }

    const response = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });

    const rawBody = await response.text();
    if (!response.ok) {
      const snippet = rawBody.slice(0, 200);
      console.error("Error enviando WhatsApp de boleta:", response.status, snippet);
      return { enviado: false, modo: "webhook", telefono, status: response.status, error: snippet || "Respuesta no OK del proveedor" };
    }

    return { enviado: true, modo: "webhook", telefono, status: response.status };
  } catch (error: any) {
    const readable = String(error?.message || error || "Error desconocido");
    console.error("Excepcion enviando WhatsApp de boleta:", readable);
    return { enviado: false, modo: "webhook", telefono, error: readable };
  }
}

function fullName(item: any) {
  return [item?.Nombre, item?.PrimerApellido, item?.SegundoApellido]
    .filter(Boolean)
    .join(" ")
    .trim();
}

function buildBoletaConductaWhatsAppText(params: {
  consecutivo: string;
  fecha: string;
  estudianteNombre: string;
  seccion: string;
  detalle: string;
  lugar: string;
  funcionario: string;
  colegio: string;
}) {
  return [
    "BOLETA DE REPORTE DE CONDUCTA",
    `Numero: ${params.consecutivo}`,
    `Fecha: ${params.fecha}`,
    `Colegio: ${params.colegio}`,
    `Estudiante: ${params.estudianteNombre}`,
    `Seccion: ${params.seccion}`,
    `Lugar del acontecimiento: ${params.lugar}`,
    `Persona funcionaria: ${params.funcionario}`,
    "Detalle de los hechos:",
    params.detalle
  ].filter(Boolean).join("\n");
}

function calcularEdadAlPrimeroFeb(fechaNacimiento?: any, anioLectivo?: string | null) {
  if (!fechaNacimiento) return "";

  const nacimiento = new Date(fechaNacimiento);
  if (Number.isNaN(nacimiento.getTime())) return "";

  const year = Number(
    String(anioLectivo || "").match(/\d{4}/)?.[0] || new Date().getFullYear()
  );
  const corte = new Date(`${year}-02-01T00:00:00`);

  let edad = corte.getFullYear() - nacimiento.getFullYear();
  const m = corte.getMonth() - nacimiento.getMonth();

  if (m < 0 || (m === 0 && corte.getDate() < nacimiento.getDate())) {
    edad--;
  }

  return String(edad);
}

function esMayorEdadHoy(fechaNacimiento?: any) {
  if (!fechaNacimiento) return false;
  const nacimiento = fechaNacimiento instanceof Date
    ? (Number.isNaN(fechaNacimiento.getTime()) ? "" : fechaNacimiento.toISOString().slice(0, 10))
    : String(fechaNacimiento).slice(0, 10);
  const hoy = getCostaRicaIsoDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nacimiento) || nacimiento > hoy) return false;
  const edad = Number(hoy.slice(0, 4)) - Number(nacimiento.slice(0, 4)) - (hoy.slice(5) < nacimiento.slice(5) ? 1 : 0);
  return edad >= 18;
}

function mapEncargado(encargado: any) {
  return {
    tipo: encargado?.TipoEncargado || "",
    nombre: fullName(encargado),
    nombres: encargado?.Nombre || "",
    primerApellido: encargado?.PrimerApellido || "",
    segundoApellido: encargado?.SegundoApellido || "",
    identificacion: encargado?.Identificacion || "",
    correo: encargado?.Correo || "",
    telefono: encargado?.Telefono || "",
    direccion: encargado?.DireccionExacta || "",
    parentesco: encargado?.Parentesco || "",
    principal: !!encargado?.EsPrincipal,
    notificaciones: !!encargado?.RecibeNotificaciones,
    aceptaWhatsApp: !!encargado?.AceptaWhatsApp,
    aceptaCorreo: !!encargado?.AceptaCorreo,
    viveConEstudiante: !!encargado?.ViveConEstudiante
  };
}

async function cargarBoletaMatricula(pool: any, matriculaId: number, institucionId: number) {
  const result = await pool.request()
    .input("matriculaId", sql.Int, matriculaId)
    .input("institucionId", sql.Int, institucionId)
    .query(`
      SELECT TOP 1 m.MatriculaId, m.EstudianteId, m.GrupoId, m.AnioLectivoId, m.Estado, m.FechaMatricula, m.Observacion,
        md.MatriculaDetalleId, md.TipoMatricula, md.NivelAcademico, md.Especialidad, md.SeccionTexto, md.RutaTransporte,
        md.EsRepitente, md.PermiteExcepcionProgresion, md.JustificacionExcepcion, md.CorreoEnvioBoleta,
        md.Observaciones AS ObservacionesDetalle, md.SolicitaBecaTransporte,
        st.NacionalidadEncargado AS TransporteNacionalidadEncargado,
        st.GeneroEncargado AS TransporteGeneroEncargado,
        st.ProvinciaCodigo AS TransporteProvinciaCodigo, st.Provincia AS TransporteProvincia,
        st.CantonCodigo AS TransporteCantonCodigo, st.Canton AS TransporteCanton,
        st.DistritoCodigo AS TransporteDistritoCodigo, st.Distrito AS TransporteDistrito,
        st.Poblado AS TransportePoblado, st.DistanciaKm AS TransporteDistanciaKm,
        st.TransportePublicoAdecuado AS TransportePublicoAdecuado,
        st.CentroEducativoMasCercano AS TransporteCentroMasCercano,
        st.EspecialidadTecnica AS TransporteEspecialidadTecnica,
        st.EspecialidadTecnicaNombre AS TransporteEspecialidadTecnicaNombre,
        st.MediosTransporteJson AS TransporteMediosJson, st.CostoDiario AS TransporteCostoDiario,
        e.TipoIdentificacion, e.Identificacion, e.Nombre, e.PrimerApellido, e.SegundoApellido, e.FechaNacimiento,
        e.AceptaWhatsAppEstudiante, COALESCE(md.SolicitaBecaTransporte, e.BecaTransporte, 0) AS BecaTransporte, e.Sexo, e.Correo, e.Telefono, e.FotoUrl, e.CodigoCarnet,
        e.QrContenido, e.Nacionalidad, e.Adecuacion, e.Discapacidad, e.Enfermedad, e.RutaTransporteHabitual, e.ObservacionMedica,
        i.Nombre AS InstitucionNombre, i.NombreComercial AS InstitucionNombreComercial, i.LogoUrl, i.MembreteUrl,
        i.NombreOficialBoleta, i.RegionalEducativa, i.CircuitoEducativo,
        COALESCE(NULLIF(g.Nombre, N''), NULLIF(md.SeccionTexto, N''), N'Grupo pendiente de asignar') AS GrupoNombre,
        g.Nivel AS GrupoNivel, COALESCE(g.NivelAcademico, md.NivelAcademico) AS GrupoNivelAcademico,
        COALESCE(g.Especialidad, md.Especialidad) AS GrupoEspecialidad, a.Nombre AS AnioNombre,
        NULLIF(LTRIM(RTRIM(CONCAT(ISNULL(u.Nombre, N''), N' ', ISNULL(u.PrimerApellido, N''), N' ', ISNULL(u.SegundoApellido, N'')))), N'') AS UsuarioMatriculaNombre
      FROM dbo.Matricula m
      INNER JOIN dbo.Estudiante e ON e.EstudianteId = m.EstudianteId
      INNER JOIN dbo.Institucion i ON i.InstitucionId = e.InstitucionId
      LEFT JOIN dbo.Grupo g ON g.GrupoId = m.GrupoId
      LEFT JOIN dbo.Usuario u ON u.UsuarioId = m.UsuarioRegistroId
      INNER JOIN dbo.AnioLectivo a ON a.AnioLectivoId = m.AnioLectivoId
      LEFT JOIN dbo.MatriculaDetalle md ON md.MatriculaId = m.MatriculaId
      LEFT JOIN dbo.MatriculaSolicitudTransporte st ON st.MatriculaId = m.MatriculaId
      WHERE m.MatriculaId = @matriculaId AND e.InstitucionId = @institucionId
    `);
  const row = result.recordset[0];
  if (!row) return null;

  const encargadosResult = await pool.request()
    .input("estudianteId", sql.Int, row.EstudianteId)
    .query(`
      SELECT ee.EstudianteEncargadoId, ee.Parentesco, ee.EsPrincipal, ee.RecibeNotificaciones,
        ee.ViveConEstudiante, ee.AceptaWhatsApp, ee.AceptaCorreo,
        e.EncargadoId, e.TipoEncargado, e.Identificacion, e.Nombre, e.PrimerApellido, e.SegundoApellido,
        e.Correo, e.Telefono, e.DireccionExacta
      FROM dbo.EstudianteEncargado ee
      INNER JOIN dbo.Encargado e ON e.EncargadoId = ee.EncargadoId
      WHERE ee.EstudianteId = @estudianteId AND ee.Activo = 1
      ORDER BY ee.EstudianteEncargadoId ASC
    `);

  const institucion = {
    Nombre: row.InstitucionNombre, NombreComercial: row.InstitucionNombreComercial, LogoUrl: row.LogoUrl,
    MembreteUrl: row.MembreteUrl, NombreOficialBoleta: row.NombreOficialBoleta,
    RegionalEducativa: row.RegionalEducativa, CircuitoEducativo: row.CircuitoEducativo
  };
  const estudiante = {
    EstudianteId: row.EstudianteId, TipoIdentificacion: row.TipoIdentificacion, Identificacion: row.Identificacion, Nombre: row.Nombre,
    PrimerApellido: row.PrimerApellido, SegundoApellido: row.SegundoApellido, FechaNacimiento: row.FechaNacimiento,
    AceptaWhatsAppEstudiante: row.AceptaWhatsAppEstudiante, BecaTransporte: !!row.BecaTransporte,
    Sexo: row.Sexo, Correo: row.Correo, Telefono: row.Telefono, FotoUrl: row.FotoUrl,
    CodigoCarnet: row.CodigoCarnet, QrContenido: row.QrContenido, Nacionalidad: row.Nacionalidad,
    Adecuacion: row.Adecuacion, Discapacidad: row.Discapacidad, Enfermedad: row.Enfermedad,
    RutaTransporteHabitual: row.RutaTransporteHabitual, ObservacionMedica: row.ObservacionMedica
  };
  const matricula = {
    MatriculaId: row.MatriculaId, Estado: row.Estado, FechaMatricula: row.FechaMatricula,
    Observacion: row.Observacion, TipoMatricula: row.TipoMatricula, NivelAcademico: row.NivelAcademico,
    Especialidad: row.Especialidad, SeccionTexto: row.SeccionTexto, RutaTransporte: row.RutaTransporte,
    EsRepitente: row.EsRepitente, PermiteExcepcionProgresion: row.PermiteExcepcionProgresion,
    JustificacionExcepcion: row.JustificacionExcepcion, CorreoEnvioBoleta: row.CorreoEnvioBoleta,
    ObservacionesDetalle: row.ObservacionesDetalle, GrupoNombre: row.GrupoNombre, GrupoNivel: row.GrupoNivel,
    GrupoNivelAcademico: row.GrupoNivelAcademico, GrupoEspecialidad: row.GrupoEspecialidad, AnioNombre: row.AnioNombre,
    UsuarioMatriculaNombre: row.UsuarioMatriculaNombre,
    TransporteNacionalidadEncargado: row.TransporteNacionalidadEncargado,
    TransporteGeneroEncargado: row.TransporteGeneroEncargado,
    TransporteProvinciaCodigo: row.TransporteProvinciaCodigo, TransporteProvincia: row.TransporteProvincia,
    TransporteCantonCodigo: row.TransporteCantonCodigo, TransporteCanton: row.TransporteCanton,
    TransporteDistritoCodigo: row.TransporteDistritoCodigo, TransporteDistrito: row.TransporteDistrito,
    TransportePoblado: row.TransportePoblado, TransporteDistanciaKm: row.TransporteDistanciaKm,
    TransportePublicoAdecuado: row.TransportePublicoAdecuado,
    TransporteCentroMasCercano: row.TransporteCentroMasCercano,
    TransporteEspecialidadTecnica: row.TransporteEspecialidadTecnica,
    TransporteEspecialidadTecnicaNombre: row.TransporteEspecialidadTecnicaNombre,
    TransporteMediosJson: row.TransporteMediosJson, TransporteCostoDiario: row.TransporteCostoDiario
  };
  const encargados = encargadosResult.recordset.map(mapEncargado);
  return { institucion, estudiante, matricula, encargados, html: buildBoletaHtml({ institucion, estudiante, matricula, encargados }) };
}

function getAuthUserId(req: any) {
  return Number((req.auth as any)?.usuarioId || (req.auth as any)?.userId || (req.auth as any)?.id || 0) || null;
}

function resolveNotificationCc(req: any, ...candidates: any[]) {
  const seen = new Set<string>();
  return [req.auth?.correo, req.auth?.Correo, req.auth?.email, ...candidates]
    .flatMap((value) => Array.isArray(value) ? value : [value])
    .map((value) => String(value || "").trim())
    .filter((value) => {
      if (!value) return false;
      const key = value.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function formatDateCR(value?: any) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yy = String(d.getFullYear());
  return `${dd}/${mm}/${yy}`;
}

async function ensureBoletaConductaTables(pool: any) {
  await pool.request().query(`
    IF OBJECT_ID('dbo.BoletaConductaConfig', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.BoletaConductaConfig (
        InstitucionId INT NOT NULL PRIMARY KEY,
        SiguienteNumero INT NOT NULL CONSTRAINT DF_BoletaConductaConfig_SiguienteNumero DEFAULT(1),
        Prefijo NVARCHAR(80) NULL,
        AnioLectivo NVARCHAR(10) NULL,
        UpdatedAt DATETIME2 NULL
      );
    END;

    IF COL_LENGTH('dbo.BoletaConductaConfig', 'Prefijo') IS NULL
      ALTER TABLE dbo.BoletaConductaConfig ADD Prefijo NVARCHAR(80) NULL;

    IF COL_LENGTH('dbo.BoletaConductaConfig', 'AnioLectivo') IS NULL
      ALTER TABLE dbo.BoletaConductaConfig ADD AnioLectivo NVARCHAR(10) NULL;

    IF OBJECT_ID('dbo.BoletaConducta', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.BoletaConducta (
        BoletaConductaId INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        InstitucionId INT NOT NULL,
        Consecutivo INT NOT NULL,
        CodigoBoleta NVARCHAR(120) NULL,
        Fecha DATE NOT NULL,
        EstudianteId INT NOT NULL,
        GrupoId INT NULL,
        MatriculaId INT NULL,
        Seccion NVARCHAR(100) NULL,
        DetalleHechos NVARCHAR(MAX) NOT NULL,
        LugarAcontecimiento NVARCHAR(300) NULL,
        UsuarioReportaId INT NULL,
        NombreFuncionario NVARCHAR(200) NULL,
        CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_BoletaConducta_CreatedAt DEFAULT(SYSDATETIME())
      );
      CREATE UNIQUE INDEX UX_BoletaConducta_InstitucionConsecutivo
        ON dbo.BoletaConducta (InstitucionId, Consecutivo);
      CREATE INDEX IX_BoletaConducta_Estudiante
        ON dbo.BoletaConducta (InstitucionId, EstudianteId, CreatedAt DESC);
    END;

    IF COL_LENGTH('dbo.BoletaConducta', 'CodigoBoleta') IS NULL
      ALTER TABLE dbo.BoletaConducta ADD CodigoBoleta NVARCHAR(120) NULL;

    IF OBJECT_ID('dbo.BoletaConductaEnvio', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.BoletaConductaEnvio (
        BoletaConductaEnvioId INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        BoletaConductaId INT NOT NULL,
        InstitucionId INT NOT NULL,
        EstudianteId INT NOT NULL,
        CorreoDestino NVARCHAR(320) NULL,
        CorreoCC NVARCHAR(320) NULL,
        Asunto NVARCHAR(300) NULL,
        CorreoEnviado BIT NOT NULL CONSTRAINT DF_BoletaConductaEnvio_CorreoEnviado DEFAULT(0),
        WhatsAppEnviado BIT NOT NULL CONSTRAINT DF_BoletaConductaEnvio_WhatsAppEnviado DEFAULT(0),
        Enviado BIT NOT NULL CONSTRAINT DF_BoletaConductaEnvio_Enviado DEFAULT(0),
        Error NVARCHAR(MAX) NULL,
        CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_BoletaConductaEnvio_CreatedAt DEFAULT(SYSDATETIME())
      );
      CREATE INDEX IX_BoletaConductaEnvio_Boleta
        ON dbo.BoletaConductaEnvio (BoletaConductaId, CreatedAt DESC);
    END;

    IF COL_LENGTH('dbo.BoletaConductaEnvio', 'CorreoEnviado') IS NULL
    BEGIN
      ALTER TABLE dbo.BoletaConductaEnvio
      ADD CorreoEnviado BIT NOT NULL CONSTRAINT DF_BoletaConductaEnvio_CorreoEnviado_Alt DEFAULT(0);
    END;

    IF COL_LENGTH('dbo.BoletaConductaEnvio', 'WhatsAppEnviado') IS NULL
    BEGIN
      ALTER TABLE dbo.BoletaConductaEnvio
      ADD WhatsAppEnviado BIT NOT NULL CONSTRAINT DF_BoletaConductaEnvio_WhatsAppEnviado_Alt DEFAULT(0);
    END;
  `);
}

function buildBoletaConductaHtml(params: {
  institucion: any;
  boleta: any;
  estudianteNombre: string;
}) {
  const { institucion, boleta, estudianteNombre } = params;
  const nombreInstitucionCabecera =
    institucion?.NombreOficialBoleta ||
    institucion?.NombreComercial ||
    institucion?.Nombre ||
    "";
  const consecutivo = String(boleta?.CodigoBoleta || "").trim() || String(Number(boleta?.Consecutivo || 0)).padStart(3, "0");
  const fechaTexto = formatDateCR(boleta?.Fecha || new Date());
  const lugarCompleto = [String(boleta?.LugarAcontecimiento || "").trim(), String(nombreInstitucionCabecera || "").trim()].filter(Boolean).join(" - ");

  return `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Boleta de Reporte de Conducta N. ${escapeHtml(consecutivo)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; background: #f3f4f6; color: #111827; }
    .page { width: 900px; margin: 18px auto; background: #fff; padding: 10px 14px 18px 14px; border: 1px solid #cfcfcf; }
    .top-header { display: grid; grid-template-columns: 420px 1fr 82px; align-items: center; gap: 0; padding: 4px 0 4px 0; border-bottom: 1px solid #444; min-height: 78px; }
    .top-left { display: flex; align-items: center; justify-content: flex-start; min-height: 72px; overflow: hidden; }
    .top-left img { width: 100%; max-height: 72px; object-fit: contain; display: block; }
    .top-center { min-height: 72px; display: flex; flex-direction: column; justify-content: center; padding: 0 8px; text-align: left; line-height: 1.15; }
    .top-center .line { font-size: 11px; font-weight: 700; margin-bottom: 1px; }
    .top-right { display: flex; align-items: center; justify-content: center; min-height: 72px; padding-left: 4px; }
    .top-right img { width: 68px; height: 68px; object-fit: contain; display: block; }
    .titulo { text-align: center; font-size: 30px; font-weight: 800; margin: 8px 0 10px 0; letter-spacing: 0.5px; }
    .row { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; font-size: 18px; }
    .grow-line { border-bottom: 1px solid #111; min-height: 22px; flex: 1; }
    .texto { font-size: 18px; line-height: 1.4; margin: 10px 0; }
    .detalle-box { border: 1px solid #111; min-height: 130px; padding: 8px; margin-bottom: 10px; white-space: pre-wrap; font-size: 17px; }
    .firmas { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 14px; }
    .firma-box { border: 1px solid #111; min-height: 84px; display: flex; align-items: center; justify-content: center; padding: 6px; font-size: 14px; text-align: center; white-space: pre-wrap; }
    .firma-label { border: 1px solid #111; border-top: 0; text-align: center; font-weight: 700; font-size: 14px; padding: 6px 4px; background: #e8f2ff; }
    @media print { body { background: #fff; } .page { margin: 0; width: 100%; border: 0; } }
  </style>
</head>
<body>
  <div class="page">
    <div class="top-header">
      <div class="top-left">
        ${institucion?.MembreteUrl ? `<img src="${escapeHtml(institucion.MembreteUrl)}" alt="Membrete institucional" />` : ""}
      </div>
      <div class="top-center">
        <div class="line">${escapeHtml(institucion?.RegionalEducativa || "")}</div>
        <div class="line">${institucion?.CircuitoEducativo ? `Supervisión de Centros Educativos, ${escapeHtml(institucion.CircuitoEducativo)}` : ""}</div>
        <div class="line">${escapeHtml(nombreInstitucionCabecera)}</div>
      </div>
      <div class="top-right">${institucion?.LogoUrl ? `<img src="${escapeHtml(institucion.LogoUrl)}" alt="Escudo institucional" />` : ""}</div>
    </div>

    <div class="titulo">BOLETA DE REPORTE DE CONDUCTA</div>

    <div class="row"><strong>Fecha:</strong> <div class="grow-line">${escapeHtml(fechaTexto)}</div> <strong>N°</strong> <div class="grow-line" style="max-width:140px;">${escapeHtml(consecutivo)}</div></div>
    <div class="texto">Por medio de la presente, se notifica a la persona estudiante:</div>
    <div class="row"><div class="grow-line">${escapeHtml(estudianteNombre)}</div></div>
    <div class="texto">Sección:</div>
    <div class="row"><div class="grow-line">${escapeHtml(boleta?.Seccion || "")}</div></div>
    <div class="texto">que ha presentado conductas contrarias a lo establecido en la Normativa Interna de la Institución y el Reglamento de Evaluación de los Aprendizajes y Conducta.</div>
    <div class="texto"><strong>DETALLE DE LOS HECHOS:</strong></div>
    <div class="detalle-box">${escapeHtml(boleta?.DetalleHechos || "")}</div>
    <div class="row"><strong>Lugar del acontecimiento:</strong><div class="grow-line">${escapeHtml(lugarCompleto)}</div></div>

    <div class="firmas">
      <div>
        <div class="firma-box">${escapeHtml(boleta?.NombreFuncionario || "")}</div>
        <div class="firma-label">NOMBRE DE LA PERSONA FUNCIONARIA</div>
        <div class="firma-box"></div>
        <div class="firma-label">FIRMA</div>
      </div>
      <div>
        <div class="firma-box"></div>
        <div class="firma-label">FIRMA DE LA PERSONA ESTUDIANTE</div>
      </div>
      <div>
        <div class="firma-box"></div>
        <div class="firma-label">FIRMA DE LA PERSONA ENCARGADA LEGAL</div>
        <div class="firma-box">___ / ___ / ______</div>
        <div class="firma-label">FECHA DE RECIBIDO</div>
      </div>
    </div>
  </div>
</body>
</html>
`;
}

function escapePdfText(value: string) {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function toPdfSafeText(value: string) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E\n\r\t]/g, " ");
}

function buildBoletaConductaPdfBuffer(input: {
  consecutivo: string;
  fecha: string;
  estudiante: string;
  seccion: string;
  detalle: string;
  lugar: string;
  funcionario: string;
  colegio: string;
  regional?: string;
  circuito?: string;
}) {
  const lines: string[] = [];
  const pageW = 595;
  const pageH = 842;

  function t(text: string, x: number, y: number, size = 11) {
    const safe = escapePdfText(toPdfSafeText(text));
    lines.push("BT");
    lines.push(`/F1 ${size} Tf`);
    lines.push(`${x} ${y} Td`);
    lines.push(`(${safe}) Tj`);
    lines.push("ET");
  }

  function box(x: number, y: number, w: number, h: number) {
    lines.push(`${x} ${y} ${w} ${h} re S`);
  }

  function hline(x1: number, x2: number, y: number) {
    lines.push(`${x1} ${y} m ${x2} ${y} l S`);
  }

  lines.push("0.75 w");
  box(18, 18, pageW - 36, pageH - 36);
  t("MINISTERIO DE EDUCACION PUBLICA", 30, 800, 10);
  t(toPdfSafeText(input.regional || ""), 300, 800, 10);
  t(toPdfSafeText(input.circuito || ""), 300, 786, 10);
  t(toPdfSafeText(input.colegio || ""), 300, 772, 10);
  t("BOLETA DE REPORTE DE CONDUCTA", 150, 744, 17);

  t("Fecha:", 30, 716, 12);
  hline(70, 250, 712);
  t(toPdfSafeText(input.fecha), 74, 716, 11);
  t("N°", 380, 716, 12);
  hline(402, 540, 712);
  t(toPdfSafeText(input.consecutivo), 408, 716, 12);

  t("Por medio de la presente, se notifica a la persona estudiante:", 30, 688, 12);
  hline(30, 560, 674);
  t(toPdfSafeText(input.estudiante), 34, 678, 11);
  t("Seccion:", 30, 654, 12);
  hline(84, 560, 650);
  t(toPdfSafeText(input.seccion), 88, 654, 11);
  t("que ha presentado conductas contrarias a lo establecido en la Normativa Interna de la Institucion", 30, 634, 11);
  t("y el Reglamento de Evaluacion de los Aprendizajes y Conducta.", 30, 620, 11);

  t("DETALLE DE LOS HECHOS:", 30, 596, 13);
  box(30, 474, 530, 112);
  const detalleLines = toPdfSafeText(input.detalle || "").split(/\r?\n/).flatMap((l) => {
    const chunks: string[] = [];
    let s = l;
    while (s.length > 90) {
      chunks.push(s.slice(0, 90));
      s = s.slice(90);
    }
    chunks.push(s);
    return chunks;
  }).slice(0, 6);
  detalleLines.forEach((l, idx) => t(l, 36, 568 - idx * 16, 11));

  t("Lugar del acontecimiento:", 30, 452, 12);
  hline(170, 560, 448);
  t(toPdfSafeText(`${input.lugar} - ${input.colegio}`), 174, 452, 11);

  box(30, 360, 165, 70);
  box(215, 360, 165, 70);
  box(400, 360, 160, 70);
  box(30, 338, 165, 22);
  box(215, 338, 165, 22);
  box(400, 338, 160, 22);
  t(toPdfSafeText(input.funcionario), 36, 390, 11);
  t("NOMBRE DE LA PERSONA", 44, 352, 10);
  t("FUNCIONARIA", 74, 342, 10);
  t("FIRMA DE LA PERSONA ESTUDIANTE", 224, 346, 10);
  t("FIRMA DE LA PERSONA ENCARGADA LEGAL", 405, 346, 9);

  box(30, 260, 165, 70);
  box(400, 260, 160, 70);
  box(30, 238, 165, 22);
  box(400, 238, 160, 22);
  t("FIRMA", 95, 246, 11);
  t("__ / __ / ____", 446, 286, 12);
  t("FECHA DE RECIBIDO", 430, 246, 10);

  const content = lines.join("\n");
  const objects: string[] = [];
  objects.push("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj");
  objects.push("2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj");
  objects.push("3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj");
  objects.push("4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj");
  objects.push(`5 0 obj << /Length ${Buffer.byteLength(content, "utf8")} >> stream\n${content}\nendstream endobj`);

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += `${obj}\n`;
  }
  const xrefStart = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(pdf, "utf8");
}

function buildBoletaHtml(params: {
  institucion: any;
  matricula: any;
  estudiante: any;
  encargados: any[];
}) {
  const { institucion, matricula, estudiante, encargados } = params;

  const bloqueMadreOEncargada = encargados[0] || null;
  const bloquePadreOEncargado = encargados[1] || null;

  const anioBoleta =
    String(matricula?.AnioNombre || "").match(/\d{4}/)?.[0] ||
    new Date().getFullYear().toString();

  const edadAlPrimeroFeb = calcularEdadAlPrimeroFeb(
    estudiante?.FechaNacimiento,
    matricula?.AnioNombre
  );

  const nombreInstitucionCabecera =
    institucion?.NombreOficialBoleta ||
    institucion?.NombreComercial ||
    institucion?.Nombre ||
    "";
  const encargadoPrincipal = encargados.find((item) => item.principal) || null;
  const autorizacionEncargado = !!encargadoPrincipal?.aceptaWhatsApp;
  const estudianteMayorEdad = esMayorEdadHoy(estudiante?.FechaNacimiento);
  const autorizacionEstudiante = estudianteMayorEdad && (estudiante?.AceptaWhatsAppEstudiante === true || estudiante?.AceptaWhatsAppEstudiante === 1);
  const incluirAutorizacionWhatsApp = autorizacionEncargado || autorizacionEstudiante;
  const nombreEstudiante = fullName(estudiante);
  const nombreFirmante = encargadoPrincipal?.nombre || "";
  const cedulaFirmante = encargadoPrincipal?.identificacion || "";
  const telefonoAutorizado = estudianteMayorEdad
    ? [autorizacionEncargado ? encargadoPrincipal?.telefono : "", autorizacionEstudiante ? estudiante?.Telefono : ""].filter(Boolean).join(" / ")
    : (autorizacionEncargado ? (encargadoPrincipal?.telefono || "") : "");
  const fechaAutorizacion = formatDateCR(new Date(`${getCostaRicaIsoDate()}T12:00:00`));
  const checkbox = (checked: boolean) => checked ? "&#9745;" : "&#9744;";
  const authorizationLogo = institucion?.LogoUrl
    ? `<img class="institution-logo" src="${escapeHtml(institucion.LogoUrl)}" alt="Logo del colegio" />`
    : "";
  const autorizacionWhatsAppHtml = incluirAutorizacionWhatsApp ? `
    <section class="page authorization-page">
      <header class="authorization-header">
        ${authorizationLogo}
        <div class="authorization-heading">
          <h1>AUTORIZACIÓN PARA EL ENVÍO DE COMUNICADOS INSTITUCIONALES POR WHATSAPP</h1>
          <div class="school-name">${escapeHtml(nombreInstitucionCabecera)}</div>
        </div>
      </header>
      <p>La presente autorización tiene como finalidad permitir a la institución educativa utilizar la aplicación WhatsApp como medio oficial complementario de comunicación para el envío de información relacionada con el proceso educativo, administrativo y formativo del estudiante.</p>
      <p>Yo, <strong>${escapeHtml(nombreFirmante)}</strong>, portador(a) de la cédula de identidad número <strong>${escapeHtml(cedulaFirmante)}</strong>, en calidad de:</p>
      <div class="identity-checks"><span>${checkbox(autorizacionEncargado)} Encargado(a) legal del estudiante</span><span>${checkbox(autorizacionEstudiante)} Estudiante mayor de edad</span></div>
      <p>Autorizo a la institución educativa a utilizar el siguiente número telefónico para el envío de comunicados oficiales mediante WhatsApp:</p>
      <table class="student-data"><tr><td><strong>Número telefónico autorizado</strong><br/>${escapeHtml(telefonoAutorizado)}</td><td><strong>Teléfono del encargado principal</strong><br/>${escapeHtml(encargadoPrincipal?.telefono || "")}</td></tr><tr><td><strong>Nombre de la persona estudiante</strong><br/>${escapeHtml(nombreEstudiante)}</td><td><strong>Sección / nivel</strong><br/>${escapeHtml(matricula?.SeccionTexto || matricula?.GrupoNombre || "")}</td></tr></table>
      ${estudianteMayorEdad ? `<p><strong>Consentimiento de persona mayor de edad:</strong> los mensajes se envían únicamente a los destinatarios que marcaron su aceptación: la persona estudiante, el encargado principal o ambos.</p>` : ""}
      <p>Declaro que he sido informado(a) y acepto las siguientes condiciones:</p>
      <ol class="terms">
        <li>El uso de WhatsApp será exclusivamente para fines informativos, educativos y administrativos relacionados con la institución educativa.</li>
        <li>Los comunicados podrán incluir avisos académicos, administrativos, recordatorios, convocatorias, actividades institucionales, citaciones, suspensión de lecciones, información disciplinaria general y cualquier otra información relacionada con el proceso educativo.</li>
        <li>La institución educativa procurará el uso responsable, adecuado y confidencial de los datos suministrados, conforme a la normativa vigente aplicable.</li>
        <li>El número telefónico autorizado será utilizado únicamente para comunicaciones institucionales y no será compartido con terceros ajenos al centro educativo, salvo obligación legal.</li>
        <li>Esta autorización podrá ser revocada en cualquier momento mediante solicitud escrita presentada ante la institución educativa.</li>
        <li>El envío de mensajes mediante WhatsApp no implica la obligación de responder consultas fuera del horario laboral establecido por la institución.</li>
        <li>La institución educativa no se hace responsable por problemas técnicos, fallas del servicio de telefonía móvil, cambios de número telefónico no reportados oportunamente o limitaciones propias de la aplicación.</li>
        <li>Es responsabilidad del firmante mantener actualizado el número telefónico autorizado para recibir los comunicados institucionales.</li>
      </ol>
      <p>En señal de conformidad, firmo la presente autorización.</p>
      <div class="signature-area">
        <div class="signature-line"></div><strong>Firma</strong>
        <p><strong>Nombre completo del encargado:</strong> ${escapeHtml(encargadoPrincipal?.nombre || "")}</p>
        <p><strong>Número de cédula:</strong> ${escapeHtml(encargadoPrincipal?.identificacion || "")}</p>
        <p><strong>Fecha de autorización:</strong> ${escapeHtml(fechaAutorizacion)}</p>
      </div>
    </section>` : "";
  const formularioTransporteField = (value: any, rect: [number, number, number, number]) => {
    const texto = String(value ?? "").trim();
    if (!texto) return "";
    const [x1, y1, x2, y2] = rect;
    const left = (x1 / 612) * 100;
    const top = ((792 - y2) / 792) * 100;
    const width = ((x2 - x1) / 612) * 100;
    const height = ((y2 - y1) / 792) * 100;
    return `<div class="transport-data-field" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%">${escapeHtml(texto)}</div>`;
  };
  const formularioTransporteCheck = (checked: boolean, rect: [number, number, number, number]) => {
    if (!checked) return "";
    const [x1, y1, x2, y2] = rect;
    const left = (x1 / 612) * 100;
    const top = ((792 - y2) / 792) * 100;
    const width = ((x2 - x1) / 612) * 100;
    const height = ((y2 - y1) / 792) * 100;
    return `<div class="transport-data-check" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%">X</div>`;
  };
  const sexoEstudiante = String(estudiante?.Sexo || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase();
  const esMasculino = ["M", "MASCULINO", "HOMBRE"].includes(sexoEstudiante);
  const esFemenino = ["F", "FEMENINO", "MUJER"].includes(sexoEstudiante);
  const especialidadTransporte = String(matricula?.Especialidad || matricula?.GrupoEspecialidad || "").trim();
  const especialidadTecnica = matricula?.TransporteEspecialidadTecnica == null
    ? !!especialidadTransporte
    : matricula.TransporteEspecialidadTecnica === true || matricula.TransporteEspecialidadTecnica === 1;
  const encargadoSolicitud = encargados.find((item) => item.principal) || encargados[0] || null;
  const gradoSolicitud = matricula?.NivelAcademico || matricula?.GrupoNivel || matricula?.GrupoNivelAcademico || "";
  const fechaRegistroMatricula = formatDateSlash(matricula?.FechaMatricula);
  const formularioTransporteContenido = [
    formularioTransporteField(fechaRegistroMatricula, [32, 689, 124, 705]),
    formularioTransporteField(estudiante?.PrimerApellido, [42, 635, 177.2, 651]),
    formularioTransporteField(estudiante?.SegundoApellido, [184.2, 635, 319.4, 651]),
    formularioTransporteField(estudiante?.Nombre, [326.4, 635, 495.4, 651]),
    formularioTransporteField(gradoSolicitud, [502.4, 635, 570, 651]),
    formularioTransporteField(estudiante?.Identificacion, [42, 611, 163.68, 627]),
    formularioTransporteField(estudiante?.Nacionalidad, [170.68, 611, 272.08, 627]),
    formularioTransporteField(formatDateSlash(estudiante?.FechaNacimiento), [279.08, 611, 380.48, 627]),
    formularioTransporteCheck(esMasculino, [393.48, 614, 403.48, 624]),
    formularioTransporteCheck(esFemenino, [461.48, 614, 471.48, 624]),
    formularioTransporteField(encargadoSolicitud?.primerApellido, [42, 560, 160.9898, 576]),
    formularioTransporteField(encargadoSolicitud?.segundoApellido, [167.9898, 560, 286.9796, 576]),
    formularioTransporteField(encargadoSolicitud?.nombres, [293.9796, 560, 459.5306, 576]),
    formularioTransporteField(encargadoSolicitud?.telefono, [466.5306, 560, 570, 576]),
    formularioTransporteField(encargadoSolicitud?.identificacion, [42, 536, 153.54, 552]),
    formularioTransporteField(matricula?.TransporteNacionalidadEncargado, [170.68, 536, 272.08, 552]),
    formularioTransporteField(encargadoSolicitud?.correo, [408.8, 536, 563, 552]),
    formularioTransporteCheck(matricula?.TransporteGeneroEncargado === "Masculino", [262, 539, 272, 549]),
    formularioTransporteCheck(matricula?.TransporteGeneroEncargado === "Femenino", [330, 539, 340, 549]),
    formularioTransporteField(matricula?.TransporteProvincia, [42, 486, 168, 502]),
    formularioTransporteField(matricula?.TransporteCanton, [175, 486, 302, 502]),
    formularioTransporteField(matricula?.TransporteDistrito, [309, 486, 435, 502]),
    formularioTransporteField(matricula?.TransportePoblado || encargadoSolicitud?.direccion, [442, 486, 568, 502]),
    formularioTransporteField(matricula?.TransporteDistanciaKm, [42, 437, 104, 453]),
    formularioTransporteCheck(matricula?.TransportePublicoAdecuado === true, [236, 418, 246, 428]),
    formularioTransporteCheck(matricula?.TransportePublicoAdecuado === false || matricula?.TransportePublicoAdecuado == null, [274, 418, 284, 428]),
    formularioTransporteCheck(matricula?.TransporteCentroMasCercano === true, [480, 418, 490, 428]),
    formularioTransporteCheck(matricula?.TransporteCentroMasCercano === false, [518, 418, 528, 428]),
    formularioTransporteCheck(especialidadTecnica, [231, 372, 241, 382]),
    formularioTransporteCheck(!especialidadTecnica, [275, 372, 285, 382]),
    formularioTransporteField(especialidadTecnica ? especialidadTransporte || matricula?.TransporteEspecialidadTecnicaNombre : "", [331, 369, 567, 384]),
    formularioTransporteField(fechaRegistroMatricula, [94, 162, 176, 176]),
    formularioTransporteField(matricula?.UsuarioMatriculaNombre, [184, 162, 334, 176]),
  ].join("");
  const becaTransporteHtml = estudiante?.BecaTransporte ? `
    <section class="page transport-scholarship-page" aria-label="Formulario de solicitud de transporte estudiantil">
      <div class="transport-form-sheet">
        <img class="transport-form-background" src="${FORMULARIO_TRANSPORTE_2027_DATA_URI}" alt="Formulario TE-01-2027: solicitud de beneficio de transporte estudiantil" />
        <div class="transport-form-overlays">${formularioTransporteContenido}</div>
      </div>
    </section>` : "";

  return `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Boleta Matrícula ${escapeHtml(anioBoleta)}</title>
  <style>
    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 0;
      font-family: Arial, Helvetica, sans-serif;
      background: #f3f4f6;
      color: #111827;
    }

    .page {
      width: 900px;
      margin: 18px auto;
      background: #fff;
      padding: 0 10px 14px 10px;
      border: 1px solid #cfcfcf;
    }

    .top-header {
      display: flex;
      align-items: center;
      width: 100%;
      padding: 4px 0 2px 0;
      border-bottom: 1px solid #444;
      min-height: 0;
    }

    .top-left {
      display: flex;
      align-items: center;
      justify-content: center;
      flex: 1 1 auto;
      width: auto;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }

    .top-left img {
      width: 100%;
      height: auto;
      max-height: none;
      object-fit: contain;
      display: block;
    }

    .top-center {
      min-height: 102px;
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: 0 8px;
      text-align: left;
      line-height: 1.15;
    }

    .top-center .line-1,
    .top-center .line-2,
    .top-center .line-3,
    .top-center .line-4 {
      font-size: 11px;
      font-weight: 700;
    }

    .top-center .line-1 {
      margin-bottom: 1px;
    }

    .top-center .line-2,
    .top-center .line-3,
    .top-center .line-4 {
      margin-bottom: 1px;
    }

    .top-right {
      display: flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 128px;
      width: 128px;
      min-height: 0;
      padding-left: 4px;
    }

    .top-right img {
      width: 112px;
      height: 102px;
      object-fit: contain;
      display: block;
    }

    .titulo {
      text-align: center;
      font-size: 20px;
      font-weight: 700;
      margin: 8px 0 8px 0;
      border-top: 1px solid #444;
      border-bottom: 1px solid #444;
      padding: 4px 0;
      letter-spacing: 0.3px;
    }

    .box {
      border: 1px solid #444;
      margin-bottom: 7px;
      padding: 3px;
    }

    .box-title {
      text-align: center;
      font-weight: 700;
      font-size: 13px;
      border: 1px solid #444;
      border-radius: 6px;
      padding: 2px 6px;
      margin-bottom: 4px;
      background: #f5f5f5;
    }

    table.form-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      font-size: 12px;
    }

    .form-table td {
      border: 1px solid #777;
      padding: 3px 5px;
      vertical-align: top;
      word-wrap: break-word;
    }

    .label {
      font-weight: 700;
      text-transform: uppercase;
      font-size: 10.5px;
      line-height: 1.1;
    }

    .value {
      margin-top: 2px;
      min-height: 14px;
      font-size: 12px;
      line-height: 1.15;
    }

    .firma-wrap {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 22px;
      margin-top: 28px;
      margin-bottom: 12px;
    }

    .firma-box {
      height: 70px;
      position: relative;
    }

    .firma-linea {
      border-bottom: 1px solid #444;
      height: 45px;
      margin-bottom: 4px;
    }

    .firma-label {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
    }

    .observaciones-grid {
      display: grid;
      grid-template-columns: 2fr 1fr;
      gap: 12px;
      align-items: start;
    }

    .observaciones-box {
      border: 1px solid #777;
      min-height: 56px;
      padding: 6px;
      background: #fafafa;
      font-size: 12px;
    }

    .authorization-page, .transport-scholarship-page {
      width: 900px;
      min-height: 1120px;
      margin: 18px auto;
      padding: 34px 48px;
      background: #fff;
      border: 1px solid #cfcfcf;
      color: #111827;
      font-family: Arial, Helvetica, sans-serif;
      line-height: 1.45;
    }

    .authorization-page h1, .transport-scholarship-page h1 {
      color: #111827;
      text-align: center;
      font-size: 17px;
      line-height: 1.25;
      margin: 0;
    }

    .authorization-header {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 22px;
      margin-bottom: 18px;
    }

    .authorization-page .institution-logo {
      flex: 0 0 168px;
      width: 168px;
      height: 140px;
      object-fit: contain;
      margin: 0;
    }

    .authorization-heading {
      flex: 1 1 auto;
      min-width: 0;
      text-align: center;
    }

    .authorization-page .school-name {
      text-align: center;
      font-size: 13px;
      font-weight: 700;
      margin: 8px 0 0;
    }

    .authorization-page p { margin: 10px 0; font-size: 11.5px; text-align: justify; }
    .authorization-page .identity-checks { display:flex; flex-wrap:wrap; gap:8px 24px; margin:12px 0; font-size:12px; }
    .authorization-page .student-data { width:100%; border-collapse:collapse; margin:16px 0; font-size:11.5px; }
    .authorization-page .student-data td { border:1px solid #8b8b8b; padding:8px; vertical-align:top; }
    .authorization-page .print-line { display:inline-block; min-width:180px; border-bottom:1px solid #333; min-height:18px; }
    .authorization-page .terms { padding-left:22px; margin:8px 0 14px; }
    .authorization-page .terms li { margin:0 0 8px; font-size:10.5px; text-align: justify; }
    .authorization-page .signature-area { margin-top:30px; font-size:11.5px; }
    .authorization-page .signature-line { width:55%; border-bottom:1px solid #333; height:34px; margin:20px 0 4px; }
    .matricula-user-registration { margin-top:2px; font-size:7px; line-height:1.05; }
    .matricula-user-signature { width:62%; height:5px; border-bottom:1px solid #444; margin:2px 0 0 auto; }
    .matricula-user-signature-label { display:block; text-align:right; font-size:6px; line-height:1; }
    .transport-scholarship-page h1 { margin:170px 80px 0; font-size:20px; }
    .transport-scholarship-page {
      position: relative;
      width: 900px;
      height: 1165px;
      min-height: 0;
      padding: 0;
      overflow: hidden;
    }
    .transport-form-sheet { position: relative; width: 100%; height: 100%; }
    .transport-form-background, .transport-form-overlays {
      position: absolute;
      inset: 0;
      display: block;
      width: 100%;
      height: 100%;
    }
    .transport-form-background { object-fit: fill; }
    .transport-form-overlays { pointer-events: none; }
    .transport-data-field, .transport-data-check {
      position: absolute;
      display: flex;
      align-items: center;
      color: #17202a;
      font-family: Arial, Helvetica, sans-serif;
      font-size: 7pt;
      line-height: 1;
      overflow: hidden;
    }
    .transport-data-field { padding: 0 2px; white-space: nowrap; }
    .transport-data-check { justify-content: center; font-size: 8pt; font-weight: 700; }

    .footer {
      margin-top: 6px;
      font-size: 9px;
      text-align: center;
      color: #111827;
      border-top: 1px solid #444;
      padding-top: 4px;
    }

    @media print {
      @page { size: letter portrait; margin: 5mm; }
      body { margin: 0; background: #fff; }
      body > .matricula-page {
        box-sizing: border-box; width: 111.12%; min-height: 0; height: 11.7in;
        margin: 0; padding: 0 0 2mm; overflow: hidden; zoom: .9; border: 0; box-shadow: none;
      }
      body > .matricula-page .top-header { display: flex; align-items: center; width: 100%; min-height: 0; padding: 0 0 2px; }
      body > .matricula-page .top-left { display: flex; flex: 1 1 auto; width: auto; min-width: 0; min-height: 0; overflow: hidden; }
      body > .matricula-page .top-left img { display: block; width: 100%; height: auto; max-height: none; object-fit: contain; }
      body > .matricula-page .top-right { position: static; display: flex !important; visibility: visible; flex: 0 0 155px; align-items: center; justify-content: center; width: 155px; min-height: 0; padding-left: 4px; }
      body > .matricula-page .top-right img { display: block !important; visibility: visible; width: 145px; height: 110px; object-fit: contain; }
      body > .matricula-page .titulo { font-size: 18px; margin: 6px 0; padding: 3px 0; }
      body > .matricula-page .box { margin-bottom: 6px; padding: 3px; }
      body > .matricula-page .box-title { font-size: 11px; padding: 2px 5px; margin-bottom: 3px; }
      body > .matricula-page .form-table { font-size: 11px; }
      body > .matricula-page .form-table td { padding: 3px 4px; }
      body > .matricula-page .label { font-size: 9.5px; }
      body > .matricula-page .value { min-height: 14px; margin-top: 2px; font-size: 11px; line-height: 1.12; }
      body > .matricula-page .firma-wrap { gap: 16px; margin-top: 14px; margin-bottom: 8px; }
      body > .matricula-page .firma-box { height: 58px; }
      body > .matricula-page .firma-linea { height: 36px; }
      body > .matricula-page .firma-label { font-size: 9px; }
      body > .matricula-page .observaciones-grid { gap: 10px; }
      body > .matricula-page .observaciones-box { min-height: 50px; padding: 4px; font-size: 10px; }
      body > .matricula-page .footer { font-size: 8px; margin-top: 4px; padding-top: 3px; }
      .authorization-page, .transport-scholarship-page {
        box-sizing:border-box; width:100%; min-height:0; margin:0 auto;
        border:0; box-shadow:none; break-inside:avoid; page-break-inside:avoid;
      }
      body > .authorization-page, body > .transport-scholarship-page { break-before:page; page-break-before:always; }
      body > .authorization-page:first-child { break-before:auto; page-break-before:auto; }
      body > .authorization-page {
        width:7.5in; max-width:100%; height:10.25in; margin:0 auto;
        padding:0.22in 0.25in; overflow:hidden;
        display:flex; flex-direction:column; justify-content:space-between; gap:0.03in;
        font-size:9.6pt; line-height:1.22;
      }
      .authorization-header { gap:0.2in; margin:0 0 0.04in; }
      .authorization-page .institution-logo { flex-basis:2in; width:2in; height:1.5in; }
      .authorization-page h1 { font-size:14pt; line-height:1.16; }
      .authorization-page .school-name { font-size:11pt; margin-top:0.08in; }
      .authorization-page p { margin:0; font-size:9.6pt; line-height:1.22; text-align:justify; }
      .authorization-page .identity-checks { gap:0.06in 0.2in; margin:0; font-size:9.6pt; }
      .authorization-page .student-data { margin:0; font-size:9.6pt; }
      .authorization-page .student-data td { padding:0.06in 0.08in; }
      .authorization-page .terms { padding-left:0.24in; margin:0; }
      .authorization-page .terms li { margin:0 0 0.03in; font-size:9.2pt; line-height:1.2; text-align:justify; }
      .authorization-page .signature-area { margin-top:0; font-size:9.6pt; line-height:1.2; }
      .authorization-page .signature-area p { margin:0.03in 0; }
      .authorization-page .signature-line { width:48%; height:0.25in; margin:0.08in 0 0.03in; }
      body > .transport-scholarship-page {
        position:relative; width:100%; height:10.25in; margin:0 auto;
        min-height:0; padding:0; overflow:hidden;
        display:flex; align-items:center; justify-content:center;
        break-inside:avoid; page-break-inside:avoid;
      }
      .transport-form-sheet { width:7.5in; max-width:100%; height:auto; aspect-ratio:900 / 1165; flex:none; }
      .transport-form-background, .transport-form-overlays { -webkit-print-color-adjust:exact; print-color-adjust:exact; }
      .transport-data-field { font-size:7.5pt; }

      .page {
        width: auto;
        margin: 0;
        border: 0;
        box-shadow: none;
      }
    }
  </style>
</head>
<body>
  <div class="page matricula-page">

    <div class="top-header">
      <div class="top-left">
        ${
          institucion?.MembreteUrl
            ? `<img src="${escapeHtml(institucion.MembreteUrl)}" alt="Membrete institucional" />`
            : ``
        }
      </div>

      <div class="top-right">
        ${
          institucion?.LogoUrl
            ? `<img src="${escapeHtml(institucion.LogoUrl)}" alt="Escudo del colegio" />`
            : ``
        }
      </div>
    </div>

    <div class="titulo">BOLETA MATRÍCULA ${escapeHtml(anioBoleta)}</div>

    <div class="box">
      <table class="form-table">
        <tr>
          <td style="width: 20%;">
            <div class="label">TIPO DE MATRÍCULA:</div>
          </td>
          <td style="width: 30%;">
            <div class="value">${escapeHtml(matricula?.TipoMatricula || "")}</div>
          </td>
          <td style="width: 20%;">
            <div class="label">NIVEL:</div>
          </td>
          <td style="width: 30%;">
            <div class="value">${escapeHtml(matricula?.NivelAcademico || matricula?.GrupoNivelAcademico || "")}</div>
          </td>
        </tr>
        <tr>
          <td><div class="label">ESPECIALIDAD:</div></td>
          <td><div class="value">${escapeHtml(matricula?.Especialidad || matricula?.GrupoEspecialidad || "")}</div></td>
          <td><div class="label">SECCIÓN:</div></td>
          <td><div class="value">${escapeHtml(matricula?.SeccionTexto || matricula?.GrupoNombre || "")}</div></td>
        </tr>
        <tr>
          <td><div class="label">RUTA DE TRANSPORTE:</div></td>
          <td colspan="3"><div class="value">${escapeHtml(matricula?.RutaTransporte || estudiante?.RutaTransporteHabitual || "")}</div></td>
        </tr>
      </table>
    </div>

    <div class="box">
      <div class="box-title">DATOS DEL ESTUDIANTE</div>
      <table class="form-table">
        <tr>
          <td><div class="label">PRIMER APELLIDO:</div><div class="value">${escapeHtml(estudiante?.PrimerApellido || "")}</div></td>
          <td><div class="label">SEGUNDO APELLIDO:</div><div class="value">${escapeHtml(estudiante?.SegundoApellido || "")}</div></td>
          <td><div class="label">NOMBRE:</div><div class="value">${escapeHtml(estudiante?.Nombre || "")}</div></td>
          <td><div class="label">TIPO DE IDENTIFICACIÓN:</div><div class="value">${escapeHtml(estudiante?.TipoIdentificacion || "")}</div></td>
          <td><div class="label">NÚMERO DE IDENTIFICACIÓN:</div><div class="value">${escapeHtml(estudiante?.Identificacion || "")}</div></td>
        </tr>
        <tr>
          <td><div class="label">NACIONALIDAD:</div><div class="value">${escapeHtml(estudiante?.Nacionalidad || "")}</div></td>
          <td><div class="label">ADECUACIÓN:</div><div class="value">${escapeHtml(estudiante?.Adecuacion || "")}</div></td>
          <td><div class="label">FECHA NACIMIENTO:</div><div class="value">${escapeHtml(formatDateDayMonthYear(estudiante?.FechaNacimiento))}</div></td>
          <td><div class="label">¿ES REPITENTE?</div><div class="value">${matricula?.EsRepitente ? "Sí" : "No"}</div></td>
          <td><div class="label">RUTA DE TRANSPORTE:</div><div class="value">${escapeHtml(matricula?.RutaTransporte || estudiante?.RutaTransporteHabitual || "")}</div></td>
        </tr>
        <tr>
          <td><div class="label">DISCAPACIDAD:</div><div class="value">${escapeHtml(estudiante?.Discapacidad || "")}</div></td>
          <td><div class="label">ENFERMEDAD:</div><div class="value">${escapeHtml(estudiante?.Enfermedad || "")}</div></td>
          <td><div class="label">N° TELÉFONO:</div><div class="value">${escapeHtml(estudiante?.Telefono || "")}</div></td>
          <td><div class="label">EDAD AL 01 DE FEBRERO DE ${escapeHtml(anioBoleta)}:</div><div class="value">${escapeHtml(edadAlPrimeroFeb)}</div></td>
          <td><div class="label">CORREO:</div><div class="value">${escapeHtml(estudiante?.Correo || "")}</div></td>
        </tr>
      </table>
    </div>

    <div class="box">
      <div class="box-title">DATOS DEL ENCARGADO 1</div>
      <table class="form-table">
        <tr>
          <td style="width: 55%;"><div class="label">NOMBRE:</div><div class="value">${escapeHtml(bloqueMadreOEncargada?.nombre || "")}</div></td>
          <td style="width: 22%;"><div class="label">N° TELÉFONO:</div><div class="value">${escapeHtml(bloqueMadreOEncargada?.telefono || "")}</div></td>
          <td style="width: 23%;"><div class="label">N° DE CÉDULA:</div><div class="value">${escapeHtml(bloqueMadreOEncargada?.identificacion || "")}</div></td>
        </tr>
        <tr>
          <td><div class="label">DIRECCIÓN EXACTA:</div><div class="value">${escapeHtml(bloqueMadreOEncargada?.direccion || "")}</div></td>
          <td><div class="label">ENCARGADO 1:</div><div class="value">${escapeHtml(formatGuardianType(bloqueMadreOEncargada?.tipo))}</div></td>
          <td><div class="label">VIVE CON ESTUDIANTE:</div><div class="value">${bloqueMadreOEncargada?.viveConEstudiante ? "Sí" : "No"}</div></td>
        </tr>
      </table>
    </div>

    <div class="box">
      <div class="box-title">DATOS DEL ENCARGADO 2</div>
      <table class="form-table">
        <tr>
          <td style="width: 55%;"><div class="label">NOMBRE:</div><div class="value">${escapeHtml(bloquePadreOEncargado?.nombre || "")}</div></td>
          <td style="width: 22%;"><div class="label">N° TELÉFONO:</div><div class="value">${escapeHtml(bloquePadreOEncargado?.telefono || "")}</div></td>
          <td style="width: 23%;"><div class="label">N° DE CÉDULA:</div><div class="value">${escapeHtml(bloquePadreOEncargado?.identificacion || "")}</div></td>
        </tr>
        <tr>
          <td><div class="label">DIRECCIÓN:</div><div class="value">${escapeHtml(bloquePadreOEncargado?.direccion || "")}</div></td>
          <td><div class="label">ENCARGADO 2:</div><div class="value">${escapeHtml(formatGuardianType(bloquePadreOEncargado?.tipo))}</div></td>
          <td><div class="label">VIVE CON ESTUDIANTE:</div><div class="value">${bloquePadreOEncargado?.viveConEstudiante ? "Sí" : "No"}</div></td>
        </tr>
      </table>
    </div>

    <div class="box">
      <div class="box-title">DECLARACIÓN Y FIRMAS</div>
      <table class="form-table">
        <tr>
          <td style="text-align:center; font-weight:700;">
            Declaro que la información proporcionada es verídica y completa.
          </td>
        </tr>
      </table>

      <div class="firma-wrap">
        <div class="firma-box">
          <div class="firma-linea"></div>
          <div class="firma-label">FIRMA DE LA ENCARGADA:</div>
        </div>
        <div class="firma-box">
          <div class="firma-linea"></div>
          <div class="firma-label">FIRMA DEL ENCARGADO:</div>
        </div>
      </div>

      <div class="observaciones-grid">
        <div>
          <div class="label" style="margin-bottom:4px;">OBSERVACIONES ADICIONALES:</div>
          <div class="observaciones-box">${escapeHtml(matricula?.ObservacionesDetalle || matricula?.Observacion || "")}</div>
        </div>

        <div>
          <div class="label" style="margin-bottom:4px;">FECHA DE MATRÍCULA:</div>
          <div class="observaciones-box">
            <div>${escapeHtml(formatDate(matricula?.FechaMatricula))}</div>
            <div class="matricula-user-registration"><strong>Registró:</strong> ${escapeHtml(matricula?.UsuarioMatriculaNombre || "No registrado")}</div>
            <div class="matricula-user-signature"></div>
            <small class="matricula-user-signature-label">Firma de quien realizó la matrícula</small>
          </div>
        </div>
      </div>
    </div>

    <div class="footer">
      ${escapeHtml(institucion?.Nombre || "")}
      ${institucion?.RegionalEducativa ? " | " + escapeHtml(institucion.RegionalEducativa) : ""}
      ${institucion?.CircuitoEducativo ? " | " + escapeHtml(institucion.CircuitoEducativo) : ""}
    </div>
  </div>
  ${autorizacionWhatsAppHtml}
  ${becaTransporteHtml}
</body>
</html>
  `;
}

router.get("/matricula/:matriculaId", async (req, res) => {
  try {
    const esProfesor = req.auth?.roles?.some(role => ["PROFESOR", "PROFESOR_GUIA"].includes(role)) ?? false;
    const soloWhatsApp = String(req.query.solo || "").toLowerCase() === "whatsapp";
    if (esProfesor && !soloWhatsApp) {
      return res.status(403).json({ ok: false, message: "El perfil docente solo puede imprimir la autorización de WhatsApp" });
    }
    const institucionId = getInstitutionId(req, res);
    if (institucionId === null) return;

    const matriculaId = Number(req.params.matriculaId);
    if (!Number.isInteger(matriculaId) || matriculaId <= 0) {
      return badRequest(res, "MatriculaId inválido");
    }

    const pool = await getPool();

    const result = await pool
      .request()
      .input("matriculaId", sql.Int, matriculaId)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT TOP 1
          m.MatriculaId,
          m.EstudianteId,
          m.GrupoId,
          m.AnioLectivoId,
          m.Estado,
          m.FechaMatricula,
          m.Observacion,
          md.MatriculaDetalleId,
          md.TipoMatricula,
          md.NivelAcademico,
          md.Especialidad,
          md.SeccionTexto,
          md.RutaTransporte,
          md.EsRepitente,
          md.PermiteExcepcionProgresion,
          md.JustificacionExcepcion,
          md.CorreoEnvioBoleta,
          md.Observaciones AS ObservacionesDetalle,
          md.SolicitaBecaTransporte,
          st.NacionalidadEncargado AS TransporteNacionalidadEncargado,
          st.GeneroEncargado AS TransporteGeneroEncargado,
          st.ProvinciaCodigo AS TransporteProvinciaCodigo,
          st.Provincia AS TransporteProvincia,
          st.CantonCodigo AS TransporteCantonCodigo,
          st.Canton AS TransporteCanton,
          st.DistritoCodigo AS TransporteDistritoCodigo,
          st.Distrito AS TransporteDistrito,
          st.Poblado AS TransportePoblado,
          st.DistanciaKm AS TransporteDistanciaKm,
          st.TransportePublicoAdecuado AS TransportePublicoAdecuado,
          st.CentroEducativoMasCercano AS TransporteCentroMasCercano,
          st.EspecialidadTecnica AS TransporteEspecialidadTecnica,
          st.EspecialidadTecnicaNombre AS TransporteEspecialidadTecnicaNombre,
          st.MediosTransporteJson AS TransporteMediosJson,
          st.CostoDiario AS TransporteCostoDiario,
          e.TipoIdentificacion,
          e.Identificacion,
          e.Nombre,
          e.PrimerApellido,
          e.SegundoApellido,
          e.FechaNacimiento,
          e.AceptaWhatsAppEstudiante,
          COALESCE(md.SolicitaBecaTransporte, e.BecaTransporte, 0) AS BecaTransporte,
          e.Sexo,
          e.Correo,
          e.Telefono,
          e.FotoUrl,
          e.CodigoCarnet,
          e.QrContenido,
          e.Nacionalidad,
          e.Adecuacion,
          e.Discapacidad,
          e.Enfermedad,
          e.RutaTransporteHabitual,
          e.ObservacionMedica,
          i.Nombre AS InstitucionNombre,
          i.NombreComercial AS InstitucionNombreComercial,
          i.LogoUrl,
          i.MembreteUrl,
          i.NombreOficialBoleta,
          i.RegionalEducativa,
          i.CircuitoEducativo,
          COALESCE(NULLIF(g.Nombre, N''), NULLIF(md.SeccionTexto, N''), N'Grupo pendiente de asignar') AS GrupoNombre,
          g.Nivel AS GrupoNivel,
          COALESCE(g.NivelAcademico, md.NivelAcademico) AS GrupoNivelAcademico,
          COALESCE(g.Especialidad, md.Especialidad) AS GrupoEspecialidad,
          a.Nombre AS AnioNombre,
          NULLIF(LTRIM(RTRIM(CONCAT(ISNULL(u.Nombre, N''), N' ', ISNULL(u.PrimerApellido, N''), N' ', ISNULL(u.SegundoApellido, N'')))), N'') AS UsuarioMatriculaNombre
        FROM dbo.Matricula m
        INNER JOIN dbo.Estudiante e
          ON e.EstudianteId = m.EstudianteId
        INNER JOIN dbo.Institucion i
          ON i.InstitucionId = e.InstitucionId
        LEFT JOIN dbo.Grupo g
          ON g.GrupoId = m.GrupoId
        LEFT JOIN dbo.Usuario u
          ON u.UsuarioId = m.UsuarioRegistroId
        INNER JOIN dbo.AnioLectivo a
          ON a.AnioLectivoId = m.AnioLectivoId
        LEFT JOIN dbo.MatriculaDetalle md
          ON md.MatriculaId = m.MatriculaId
        LEFT JOIN dbo.MatriculaSolicitudTransporte st
          ON st.MatriculaId = m.MatriculaId
        WHERE m.MatriculaId = @matriculaId
          AND e.InstitucionId = @institucionId
      `);

    if (!result.recordset.length) {
      return res.status(404).json({
        ok: false,
        message: "No se encontró la matrícula indicada"
      });
    }

    const row = result.recordset[0];

    const encargadosResult = await pool
      .request()
      .input("estudianteId", sql.Int, row.EstudianteId)
      .query(`
        SELECT
          ee.EstudianteEncargadoId,
          ee.Parentesco,
          ee.EsPrincipal,
          ee.RecibeNotificaciones,
          ee.ViveConEstudiante,
          e.EncargadoId,
          e.TipoEncargado,
          e.Identificacion,
          e.Nombre,
          e.PrimerApellido,
          e.SegundoApellido,
          e.Correo,
          e.Telefono,
          ee.AceptaWhatsApp,
          ee.AceptaCorreo,
          e.DireccionExacta
        FROM dbo.EstudianteEncargado ee
        INNER JOIN dbo.Encargado e
          ON e.EncargadoId = ee.EncargadoId
        WHERE ee.EstudianteId = @estudianteId
          AND ee.Activo = 1
        ORDER BY ee.EstudianteEncargadoId ASC
      `);

    const institucion = {
      Nombre: row.InstitucionNombre,
      NombreComercial: row.InstitucionNombreComercial,
      LogoUrl: row.LogoUrl,
      MembreteUrl: row.MembreteUrl,
      NombreOficialBoleta: row.NombreOficialBoleta,
      RegionalEducativa: row.RegionalEducativa,
      CircuitoEducativo: row.CircuitoEducativo
    };

    const estudiante = {
      EstudianteId: row.EstudianteId,
      TipoIdentificacion: row.TipoIdentificacion,
      Identificacion: row.Identificacion,
      Nombre: row.Nombre,
      PrimerApellido: row.PrimerApellido,
      SegundoApellido: row.SegundoApellido,
      FechaNacimiento: row.FechaNacimiento,
      AceptaWhatsAppEstudiante: row.AceptaWhatsAppEstudiante,
      BecaTransporte: !!row.BecaTransporte,
      Sexo: row.Sexo,
      Correo: row.Correo,
      Telefono: row.Telefono,
      FotoUrl: row.FotoUrl,
      CodigoCarnet: row.CodigoCarnet,
      QrContenido: row.QrContenido,
      Nacionalidad: row.Nacionalidad,
      Adecuacion: row.Adecuacion,
      Discapacidad: row.Discapacidad,
      Enfermedad: row.Enfermedad,
      RutaTransporteHabitual: row.RutaTransporteHabitual,
      ObservacionMedica: row.ObservacionMedica
    };

    const matricula = {
      MatriculaId: row.MatriculaId,
      Estado: row.Estado,
      FechaMatricula: row.FechaMatricula,
      Observacion: row.Observacion,
      TipoMatricula: row.TipoMatricula,
      NivelAcademico: row.NivelAcademico,
      Especialidad: row.Especialidad,
      SeccionTexto: row.SeccionTexto,
      RutaTransporte: row.RutaTransporte,
      EsRepitente: row.EsRepitente,
      PermiteExcepcionProgresion: row.PermiteExcepcionProgresion,
      JustificacionExcepcion: row.JustificacionExcepcion,
      CorreoEnvioBoleta: row.CorreoEnvioBoleta,
      ObservacionesDetalle: row.ObservacionesDetalle,
      GrupoNombre: row.GrupoNombre,
      GrupoNivel: row.GrupoNivel,
      GrupoNivelAcademico: row.GrupoNivelAcademico,
      GrupoEspecialidad: row.GrupoEspecialidad,
      AnioNombre: row.AnioNombre,
      UsuarioMatriculaNombre: row.UsuarioMatriculaNombre,
      TransporteNacionalidadEncargado: row.TransporteNacionalidadEncargado,
      TransporteGeneroEncargado: row.TransporteGeneroEncargado,
      TransporteProvinciaCodigo: row.TransporteProvinciaCodigo,
      TransporteProvincia: row.TransporteProvincia,
      TransporteCantonCodigo: row.TransporteCantonCodigo,
      TransporteCanton: row.TransporteCanton,
      TransporteDistritoCodigo: row.TransporteDistritoCodigo,
      TransporteDistrito: row.TransporteDistrito,
      TransportePoblado: row.TransportePoblado,
      TransporteDistanciaKm: row.TransporteDistanciaKm,
      TransportePublicoAdecuado: row.TransportePublicoAdecuado,
      TransporteCentroMasCercano: row.TransporteCentroMasCercano,
      TransporteEspecialidadTecnica: row.TransporteEspecialidadTecnica,
      TransporteEspecialidadTecnicaNombre: row.TransporteEspecialidadTecnicaNombre,
      TransporteMediosJson: row.TransporteMediosJson,
      TransporteCostoDiario: row.TransporteCostoDiario
    };

    const encargados = encargadosResult.recordset.map(mapEncargado);
    let html = buildBoletaHtml({
      institucion,
      matricula,
      estudiante,
      encargados
    });

    if (soloWhatsApp) {
      const authorizationPages = html.match(/<section class="page authorization-page">[\s\S]*?<\/section>/g) || [];
      if (!authorizationPages.length) {
        return res.status(409).json({ ok: false, message: "El expediente no tiene autorizaciones de WhatsApp activas para imprimir" });
      }
      html = html.replace(/<body[^>]*>[\s\S]*?<\/body>/i, `<body>${authorizationPages.join("\n")}</body>`);
    }

    return ok(
      res,
      {
        institucion,
        estudiante,
        matricula,
        encargados,
        html
      },
      "Boleta generada correctamente"
    );
  } catch (error) {
    console.error("Error generando boleta de matrícula:", error);
    return res.status(500).json({
      ok: false,
      message: "No se pudo generar la boleta de matrícula"
    });
  }
});

router.post("/matricula/:matriculaId/enviar-correo", requireRoles("SUPER_ADMIN", "ADMIN_INSTITUCIONAL", "ADMINISTRATIVO"), async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (institucionId === null) return;
    const matriculaId = Number(req.params.matriculaId);
    if (!Number.isInteger(matriculaId) || matriculaId <= 0) return badRequest(res, "Matrícula inválida");

    const boleta = await cargarBoletaMatricula(await getPool(), matriculaId, institucionId);
    if (!boleta) return res.status(404).json({ ok: false, message: "No se encontró la matrícula indicada" });
    const destinatarios: string[] = [...new Set<string>(boleta.encargados
      .filter((encargado: any) => encargado.aceptaCorreo && /^\S+@\S+\.\S+$/.test(String(encargado.correo || "").trim()))
      .map((encargado: any) => String(encargado.correo).trim().toLowerCase()))];
    if (!destinatarios.length) {
      return res.status(403).json({ ok: false, message: "Al menos un encargado debe tener un correo válido y aceptar recibir correos para enviar la boleta." });
    }

    const estudianteNombre = fullName(boleta.estudiante);
    const asunto = `Boleta de matrícula ${boleta.matricula.AnioNombre || ""} · ${estudianteNombre}`;
    const resultado = await sendEmail({
      to: destinatarios,
      subject: asunto,
      text: `Adjuntamos la boleta de matrícula de ${estudianteNombre} para el año lectivo ${boleta.matricula.AnioNombre || ""}.`,
      html: boleta.html
    });
    if (!resultado.enviado) {
      return res.status(503).json({ ok: false, message: resultado.motivo || "El servicio de correo no está configurado." });
    }
    return ok(res, { enviado: true, destinatarios }, "Boleta enviada por correo correctamente");
  } catch (error) {
    console.error("Error enviando boleta de matrícula por correo:", error);
    return res.status(500).json({ ok: false, message: "No se pudo enviar la boleta de matrícula por correo" });
  }
});

router.post("/matricula/:matriculaId/enviar-bienvenida", requireRoles("SUPER_ADMIN", "ADMIN_INSTITUCIONAL", "ADMINISTRATIVO"), async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (institucionId === null) return;
    const matriculaId = Number(req.params.matriculaId);
    if (!Number.isInteger(matriculaId) || matriculaId <= 0) return badRequest(res, "Matrícula inválida");

    const pool = await getPool();
    const boleta = await cargarBoletaMatricula(pool, matriculaId, institucionId);
    if (!boleta) return res.status(404).json({ ok: false, message: "No se encontró la matrícula indicada" });
    const encargado = boleta.encargados.find((item: any) => item.principal);
    if (!encargado) return res.status(403).json({ ok: false, message: "El estudiante no tiene un encargado principal registrado" });

    const correo = String(encargado.correo || "").trim().toLowerCase();
    const telefono = normalizeWhatsAppPhone(encargado.telefono);
    const enviarCorreo = Boolean(encargado.aceptaCorreo && /^\S+@\S+\.\S+$/.test(correo));
    const enviarWhatsApp = Boolean(encargado.aceptaWhatsApp && telefono);
    if (!enviarCorreo && !enviarWhatsApp) {
      return res.status(403).json({ ok: false, message: "El encargado principal debe tener correo o teléfono válido y aceptar recibir mensajes por ese canal." });
    }

    const nombreColegio = String(boleta.institucion.NombreOficialBoleta || boleta.institucion.NombreComercial || boleta.institucion.Nombre || "el colegio").trim();
    const estudianteNombre = fullName(boleta.estudiante);
    const bienvenida = `Bienvenido a la plataforma digital del colegio ${nombreColegio}, a través de la plataforma de Profe360.`;
    const seccion = String(boleta.matricula.SeccionTexto || boleta.matricula.GrupoNombre || "").trim();
    const fecha = getCostaRicaIsoDate();
    const templateParams = ["Bienvenida", estudianteNombre, seccion, "Plataforma Profe360", fecha, bienvenida, "Colegio", nombreColegio];

    const resultados: { correo?: any; whatsapp?: any } = {};
    if (enviarCorreo) {
      try {
        resultados.correo = await sendEmail({
          to: correo,
          subject: `Bienvenida a ${nombreColegio} · Profe360`,
          text: `Hola ${encargado.nombre || ""},\n\n${bienvenida}\n\nEstudiante: ${estudianteNombre}\nSección: ${seccion}\n\nEste mensaje fue enviado desde Profe360.`,
          html: `<div style="font-family:Arial,Helvetica,sans-serif;color:#172b3a;line-height:1.6"><p>Hola ${escapeHtml(encargado.nombre || "")},</p><p>${escapeHtml(bienvenida)}</p><p><strong>Estudiante:</strong> ${escapeHtml(estudianteNombre)}<br><strong>Sección:</strong> ${escapeHtml(seccion)}</p><p>Este mensaje fue enviado desde Profe360.</p></div>`,
          idempotencyKey: `bienvenida-${matriculaId}-${randomUUID()}`
        });
      } catch (error: any) {
        resultados.correo = { enviado: false, motivo: String(error?.message || "No se pudo enviar el correo") };
      }
    }
    if (enviarWhatsApp) {
      try {
        resultados.whatsapp = await sendWhatsAppNotification({
          institucionId,
          estudianteId: Number(boleta.estudiante.EstudianteId),
          solicitadoPorUsuarioId: getAuthUserId(req),
          tipoMensaje: "BIENVENIDA",
          plantillaTipoMensaje: "COMUNICADO",
          telefono,
          mensaje: bienvenida,
          templateParams
        });
      } catch (error: any) {
        resultados.whatsapp = { enviado: false, motivo: String(error?.message || "No se pudo enviar WhatsApp") };
      }
    }

    const correoEnviado = Boolean(resultados.correo?.enviado);
    const whatsappEnviado = Boolean(resultados.whatsapp?.enviado);
    await pool.request()
      .input("modulo", sql.NVarChar(40), "MENSAJE_BIENVENIDA")
      .input("registroClave", sql.NVarChar(200), `${matriculaId}:${randomUUID()}`)
      .input("institucionId", sql.Int, institucionId)
      .input("estudianteId", sql.Int, Number(boleta.estudiante.EstudianteId))
      .input("fecha", sql.Date, fecha)
      .input("correoEnviado", sql.Bit, correoEnviado)
      .input("waEnviado", sql.Bit, whatsappEnviado)
      .query(`
        IF OBJECT_ID('dbo.ReporteEnvioBitacora', 'U') IS NULL
        BEGIN
          CREATE TABLE dbo.ReporteEnvioBitacora (
            ReporteEnvioBitacoraId BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
            Modulo NVARCHAR(40) NOT NULL, RegistroClave NVARCHAR(200) NOT NULL,
            GrupoId INT NULL, MateriaId INT NULL, PeriodoId INT NULL, AnioLectivoId INT NULL,
            EstudianteId INT NULL, Fecha DATE NULL,
            CorreoEnviado BIT NOT NULL CONSTRAINT DF_ReporteEnvioBitacora_Correo DEFAULT(0),
            WaEnviado BIT NOT NULL CONSTRAINT DF_ReporteEnvioBitacora_Wa DEFAULT(0),
            UltimoEnvioAt DATETIME2 NULL,
            UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_ReporteEnvioBitacora_UpdatedAt DEFAULT(SYSDATETIME()),
            CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_ReporteEnvioBitacora_CreatedAt DEFAULT(SYSDATETIME())
          );
          CREATE UNIQUE INDEX UX_ReporteEnvioBitacora_ModuloClave ON dbo.ReporteEnvioBitacora(Modulo, RegistroClave);
          CREATE INDEX IX_ReporteEnvioBitacora_Filtros ON dbo.ReporteEnvioBitacora(GrupoId, MateriaId, PeriodoId, AnioLectivoId, EstudianteId, Fecha);
        END;
        INSERT INTO dbo.ReporteEnvioBitacora (Modulo, RegistroClave, EstudianteId, Fecha, CorreoEnviado, WaEnviado, UltimoEnvioAt)
        VALUES (@modulo, @registroClave, @estudianteId, @fecha, @correoEnviado, @waEnviado,
          CASE WHEN @correoEnviado=1 OR @waEnviado=1 THEN SYSDATETIME() ELSE NULL END);
      `);

    if (!correoEnviado && !whatsappEnviado) {
      const motivos = [resultados.correo?.motivo, resultados.whatsapp?.motivo].filter(Boolean).join("; ");
      return res.status(503).json({ ok: false, data: { resultados }, message: motivos || "No se pudo confirmar el envío de bienvenida." });
    }
    return ok(res, { resultados, correoEnviado, whatsappEnviado }, "Mensaje de Bienvenida procesado");
  } catch (error) {
    console.error("Error enviando mensaje de bienvenida:", error);
    return res.status(500).json({ ok: false, message: "No se pudo procesar el mensaje de bienvenida" });
  }
});

router.get("/conducta/faltas", async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const pool = await getPool();
    await ensureBoletaConductaTables(pool);
    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT FaltaConductaId, TipoFalta, Falta, Articulo
        FROM dbo.CatalogoFaltaConducta
        WHERE InstitucionId = @institucionId AND Activo = 1
        ORDER BY OrdenVisual, FaltaConductaId
      `);
    return ok(res, result.recordset);
  } catch (error) {
    console.error("Error cargando las faltas de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudieron cargar las faltas de conducta" });
  }
});

router.get("/conducta/admin/faltas", requireRoles(...ADMIN_CONDUCTA_ROLES), async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const pool = await getPool();
    await ensureBoletaConductaTables(pool);
    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT f.FaltaConductaId, f.TipoFalta, f.Falta, f.Articulo, f.Activo, f.OrdenVisual,
          COUNT(b.BoletaConductaId) AS CantidadRegistros
        FROM dbo.CatalogoFaltaConducta f
        LEFT JOIN dbo.BoletaConducta b
          ON b.FaltaConductaId = f.FaltaConductaId AND b.InstitucionId = f.InstitucionId
        WHERE f.InstitucionId = @institucionId
        GROUP BY f.FaltaConductaId, f.TipoFalta, f.Falta, f.Articulo, f.Activo, f.OrdenVisual
        ORDER BY f.OrdenVisual, f.FaltaConductaId
      `);
    return ok(res, result.recordset);
  } catch (error) {
    console.error("Error cargando el mantenimiento de faltas de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudo cargar el mantenimiento de faltas de conducta" });
  }
});

router.post("/conducta/admin/faltas", requireRoles(...ADMIN_CONDUCTA_ROLES), async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const tipoFalta = String(req.body?.tipoFalta || "").trim();
    const falta = String(req.body?.falta || "").trim();
    const articulo = String(req.body?.articulo || "").trim();
    const ordenVisual = Number(req.body?.ordenVisual || 0);
    if (!tipoFalta || !falta || !articulo || !Number.isInteger(ordenVisual) || ordenVisual < 0) {
      return badRequest(res, "Tipo de falta, falta, artículo y orden son obligatorios");
    }
    const pool = await getPool();
    const duplicate = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("falta", sql.NVarChar(1200), falta)
      .query("SELECT TOP 1 FaltaConductaId FROM dbo.CatalogoFaltaConducta WHERE InstitucionId = @institucionId AND Falta = @falta");
    if (duplicate.recordset.length) return res.status(409).json({ ok: false, message: "Ya existe una falta con esa descripción" });
    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("tipoFalta", sql.NVarChar(120), tipoFalta)
      .input("falta", sql.NVarChar(1200), falta)
      .input("articulo", sql.NVarChar(250), articulo)
      .input("ordenVisual", sql.Int, ordenVisual)
      .query(`
        INSERT INTO dbo.CatalogoFaltaConducta (InstitucionId, TipoFalta, Falta, Articulo, OrdenVisual, Activo, CreatedAt)
        OUTPUT INSERTED.FaltaConductaId
        VALUES (@institucionId, @tipoFalta, @falta, @articulo, @ordenVisual, 1, SYSDATETIME())
      `);
    return res.status(201).json({ ok: true, data: { FaltaConductaId: result.recordset[0]?.FaltaConductaId }, message: "Falta agregada correctamente" });
  } catch (error) {
    console.error("Error agregando falta de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudo agregar la falta" });
  }
});

router.put("/conducta/admin/faltas/:id", requireRoles(...ADMIN_CONDUCTA_ROLES), async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const id = Number(req.params.id);
    const tipoFalta = String(req.body?.tipoFalta || "").trim();
    const falta = String(req.body?.falta || "").trim();
    const articulo = String(req.body?.articulo || "").trim();
    const ordenVisual = Number(req.body?.ordenVisual || 0);
    const activo = req.body?.activo === true;
    if (!Number.isInteger(id) || id <= 0 || !tipoFalta || !falta || !articulo || !Number.isInteger(ordenVisual) || ordenVisual < 0) {
      return badRequest(res, "Datos de la falta inválidos");
    }
    const pool = await getPool();
    const duplicate = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .input("falta", sql.NVarChar(1200), falta)
      .query("SELECT TOP 1 FaltaConductaId FROM dbo.CatalogoFaltaConducta WHERE InstitucionId = @institucionId AND FaltaConductaId <> @id AND Falta = @falta");
    if (duplicate.recordset.length) return res.status(409).json({ ok: false, message: "Ya existe otra falta con esa descripción" });
    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .input("tipoFalta", sql.NVarChar(120), tipoFalta)
      .input("falta", sql.NVarChar(1200), falta)
      .input("articulo", sql.NVarChar(250), articulo)
      .input("ordenVisual", sql.Int, ordenVisual)
      .input("activo", sql.Bit, activo)
      .query(`
        UPDATE dbo.CatalogoFaltaConducta
        SET TipoFalta = @tipoFalta, Falta = @falta, Articulo = @articulo,
            OrdenVisual = @ordenVisual, Activo = @activo, UpdatedAt = SYSDATETIME()
        OUTPUT INSERTED.FaltaConductaId
        WHERE FaltaConductaId = @id AND InstitucionId = @institucionId
      `);
    if (!result.recordset.length) return res.status(404).json({ ok: false, message: "Falta no encontrada" });
    return ok(res, { FaltaConductaId: id }, "Falta actualizada correctamente");
  } catch (error) {
    console.error("Error actualizando falta de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudo actualizar la falta" });
  }
});

router.delete("/conducta/admin/faltas/:id", requireRoles(...ADMIN_CONDUCTA_ROLES), async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return badRequest(res, "Falta inválida");
    const pool = await getPool();
    const linked = await pool.request()
      .input("id", sql.Int, id)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        SELECT COUNT(*) AS Total FROM dbo.BoletaConducta
        WHERE FaltaConductaId = @id AND InstitucionId = @institucionId
      `);
    if (Number(linked.recordset[0]?.Total || 0) > 0) {
      return res.status(409).json({ ok: false, message: "La falta tiene boletas asociadas; solo se puede inactivar" });
    }
    await pool.request().input("id", sql.Int, id).input("institucionId", sql.Int, institucionId)
      .query("DELETE FROM dbo.CatalogoFaltaConducta WHERE FaltaConductaId = @id AND InstitucionId = @institucionId");
    return ok(res, { FaltaConductaId: id }, "Falta eliminada correctamente");
  } catch (error) {
    console.error("Error eliminando falta de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudo eliminar la falta" });
  }
});

router.get("/conducta/contexto/:estudianteId", async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const estudianteId = Number(req.params.estudianteId);
    if (!Number.isFinite(estudianteId)) return badRequest(res, "Estudiante inválido");

    const pool = await getPool();
    await ensureBoletaConductaTables(pool);

    const rowResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("estudianteId", sql.Int, estudianteId)
      .query(`
        SELECT TOP 1
          e.EstudianteId,
          e.Nombre,
          e.PrimerApellido,
          e.SegundoApellido,
          i.Nombre AS InstitucionNombre,
          i.NombreComercial AS InstitucionNombreComercial,
          i.NombreOficialBoleta,
          i.RegionalEducativa,
          i.CircuitoEducativo,
          i.LogoUrl,
          i.MembreteUrl,
          m.MatriculaId,
          m.GrupoId,
          g.Nombre AS Seccion
        FROM dbo.Estudiante e
        INNER JOIN dbo.Institucion i ON i.InstitucionId = e.InstitucionId
        LEFT JOIN dbo.Matricula m ON m.EstudianteId = e.EstudianteId
        LEFT JOIN dbo.Grupo g ON g.GrupoId = m.GrupoId
        WHERE e.InstitucionId = @institucionId
          AND e.EstudianteId = @estudianteId
        ORDER BY CASE WHEN m.Estado = N'Activa' THEN 0 ELSE 1 END, m.CreatedAt DESC, m.MatriculaId DESC
      `);
    const row = rowResult.recordset[0];
    if (!row) return res.status(404).json({ ok: false, message: "No se encontró el estudiante" });

    const currentYear = String(new Date().getFullYear());
    const configResult = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("currentYear", sql.NVarChar(10), currentYear)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.BoletaConductaConfig WHERE InstitucionId = @institucionId)
        BEGIN
          INSERT INTO dbo.BoletaConductaConfig (InstitucionId, SiguienteNumero, Prefijo, AnioLectivo)
          VALUES (@institucionId, 1, N'BOLETA', @currentYear)
        END
        SELECT TOP 1
          SiguienteNumero,
          ISNULL(NULLIF(LTRIM(RTRIM(Prefijo)), N''), N'BOLETA') AS Prefijo,
          ISNULL(NULLIF(LTRIM(RTRIM(AnioLectivo)), N''), @currentYear) AS AnioLectivo
        FROM dbo.BoletaConductaConfig
        WHERE InstitucionId = @institucionId
      `);
    const siguienteNumero = Number(configResult.recordset[0]?.SiguienteNumero || 1);
    const prefijo = String(configResult.recordset[0]?.Prefijo || "BOLETA");
    const anioLectivo = String(configResult.recordset[0]?.AnioLectivo || currentYear);
    const codigoBoleta = buildConsecutivoCodigo(prefijo, siguienteNumero, anioLectivo);
    const usuarioNombreResult = await pool.request()
      .input("usuarioId", sql.Int, getAuthUserId(req))
      .query(`
        SELECT TOP 1 Nombre, PrimerApellido, SegundoApellido
        FROM dbo.Usuario
        WHERE UsuarioId = @usuarioId
      `);

    return ok(res, {
      fecha: getCostaRicaIsoDate(),
      estudianteId: Number(row.EstudianteId),
      estudianteNombre: fullName(row),
      seccion: String(row.Seccion || ""),
      matriculaId: row.MatriculaId ? Number(row.MatriculaId) : null,
      grupoId: row.GrupoId ? Number(row.GrupoId) : null,
      siguienteNumero,
      prefijo,
      anioLectivo,
      codigoBoleta,
      institucion: {
        Nombre: row.InstitucionNombre,
        NombreComercial: row.InstitucionNombreComercial,
        NombreOficialBoleta: row.NombreOficialBoleta,
        RegionalEducativa: row.RegionalEducativa,
        CircuitoEducativo: row.CircuitoEducativo,
        LogoUrl: row.LogoUrl,
        MembreteUrl: row.MembreteUrl
      },
      funcionarioNombre: fullName(usuarioNombreResult.recordset[0] || req.auth || {})
    });
  } catch (error) {
    console.error("Error cargando contexto de boleta de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudo cargar el contexto de la boleta" });
  }
});

router.post("/conducta", async (req, res) => {
  const pool = await getPool();
  const transaction = new sql.Transaction(pool);
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    await ensureBoletaConductaTables(pool);

    const estudianteId = Number(req.body.estudianteId || 0);
    const faltaConductaId = Number(req.body.faltaConductaId || 0) || null;
    const segunNormativaInterna = req.body.segunNormativaInterna === true;
    let detalleHechos = String(req.body.detalleHechos || "").trim();
    const lugarAcontecimiento = String(req.body.lugarAcontecimiento || "").trim();
    if (!Number.isFinite(estudianteId) || estudianteId <= 0) return badRequest(res, "Estudiante inválido");
    if (faltaConductaId) {
      const selectedFalta = await pool.request()
        .input("faltaConductaId", sql.Int, faltaConductaId)
        .input("institucionId", sql.Int, institucionId)
        .query(`SELECT Falta FROM dbo.CatalogoFaltaConducta WHERE FaltaConductaId = @faltaConductaId AND InstitucionId = @institucionId AND Activo = 1`);
      if (!selectedFalta.recordset.length) return badRequest(res, "La falta seleccionada no está disponible");
      detalleHechos = String(selectedFalta.recordset[0].Falta || "").trim();
    } else if (segunNormativaInterna) {
      if (!detalleHechos) return badRequest(res, "Debés escribir el detalle según la normativa interna");
    } else if (!detalleHechos) {
      return badRequest(res, "Debés seleccionar una falta o indicar el detalle de los hechos");
    }
    if (!lugarAcontecimiento) return badRequest(res, "Debés indicar el lugar del acontecimiento");

    await transaction.begin();

    const studentResult = await new sql.Request(transaction)
      .input("institucionId", sql.Int, institucionId)
      .input("estudianteId", sql.Int, estudianteId)
      .query(`
        SELECT TOP 1
          e.EstudianteId,
          e.Nombre,
          e.PrimerApellido,
          e.SegundoApellido,
          i.Nombre AS InstitucionNombre,
          i.NombreComercial AS InstitucionNombreComercial,
          i.NombreOficialBoleta,
          i.RegionalEducativa,
          i.CircuitoEducativo,
          i.LogoUrl,
          i.MembreteUrl,
          m.MatriculaId,
          m.GrupoId,
          g.Nombre AS Seccion
        FROM dbo.Estudiante e
        INNER JOIN dbo.Institucion i ON i.InstitucionId = e.InstitucionId
        LEFT JOIN dbo.Matricula m ON m.EstudianteId = e.EstudianteId
        LEFT JOIN dbo.Grupo g ON g.GrupoId = m.GrupoId
        WHERE e.InstitucionId = @institucionId
          AND e.EstudianteId = @estudianteId
        ORDER BY CASE WHEN m.Estado = N'Activa' THEN 0 ELSE 1 END, m.CreatedAt DESC, m.MatriculaId DESC
      `);
    const row = studentResult.recordset[0];
    if (!row) {
      await transaction.rollback();
      return res.status(404).json({ ok: false, message: "No se encontró el estudiante" });
    }

    const currentYear = String(new Date().getFullYear());
    const nextResult = await new sql.Request(transaction)
      .input("institucionId", sql.Int, institucionId)
      .input("currentYear", sql.NVarChar(10), currentYear)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.BoletaConductaConfig WHERE InstitucionId = @institucionId)
        BEGIN
          INSERT INTO dbo.BoletaConductaConfig (InstitucionId, SiguienteNumero, Prefijo, AnioLectivo)
          VALUES (@institucionId, 1, N'BOLETA', @currentYear)
        END
        SELECT TOP 1
          SiguienteNumero,
          ISNULL(NULLIF(LTRIM(RTRIM(Prefijo)), N''), N'BOLETA') AS Prefijo,
          ISNULL(NULLIF(LTRIM(RTRIM(AnioLectivo)), N''), @currentYear) AS AnioLectivo
        FROM dbo.BoletaConductaConfig
        WHERE InstitucionId = @institucionId
      `);
    const consecutivo = Number(nextResult.recordset[0]?.SiguienteNumero || 1);
    const prefijo = String(nextResult.recordset[0]?.Prefijo || "BOLETA");
    const anioLectivo = String(nextResult.recordset[0]?.AnioLectivo || currentYear);
    const codigoBoleta = buildConsecutivoCodigo(prefijo, consecutivo, anioLectivo);

    const usuarioNombreResult = await new sql.Request(transaction)
      .input("usuarioId", sql.Int, getAuthUserId(req))
      .query(`
        SELECT TOP 1 Nombre, PrimerApellido, SegundoApellido
        FROM dbo.Usuario
        WHERE UsuarioId = @usuarioId
      `);
    const funcionarioNombre = fullName(usuarioNombreResult.recordset[0] || req.auth || {});
    const insertResult = await new sql.Request(transaction)
      .input("institucionId", sql.Int, institucionId)
      .input("consecutivo", sql.Int, consecutivo)
      .input("codigoBoleta", sql.NVarChar(120), codigoBoleta)
      .input("fecha", sql.Date, getCostaRicaIsoDate())
      .input("estudianteId", sql.Int, estudianteId)
      .input("grupoId", sql.Int, row.GrupoId ? Number(row.GrupoId) : null)
      .input("matriculaId", sql.Int, row.MatriculaId ? Number(row.MatriculaId) : null)
      .input("seccion", sql.NVarChar(100), String(row.Seccion || ""))
      .input("faltaConductaId", sql.Int, faltaConductaId)
      .input("detalleHechos", sql.NVarChar(sql.MAX), detalleHechos)
      .input("lugarAcontecimiento", sql.NVarChar(300), lugarAcontecimiento)
      .input("usuarioReportaId", sql.Int, getAuthUserId(req))
      .input("nombreFuncionario", sql.NVarChar(200), funcionarioNombre || null)
      .query(`
        INSERT INTO dbo.BoletaConducta
          (InstitucionId, Consecutivo, CodigoBoleta, Fecha, EstudianteId, GrupoId, MatriculaId, Seccion, FaltaConductaId, DetalleHechos, LugarAcontecimiento, UsuarioReportaId, NombreFuncionario, CreatedAt)
        OUTPUT INSERTED.BoletaConductaId
        VALUES
          (@institucionId, @consecutivo, @codigoBoleta, @fecha, @estudianteId, @grupoId, @matriculaId, @seccion, @faltaConductaId, @detalleHechos, @lugarAcontecimiento, @usuarioReportaId, @nombreFuncionario, SYSDATETIME())
      `);
    const boletaConductaId = Number(insertResult.recordset[0]?.BoletaConductaId || 0);

    await new sql.Request(transaction)
      .input("institucionId", sql.Int, institucionId)
      .query(`
        UPDATE dbo.BoletaConductaConfig
        SET SiguienteNumero = SiguienteNumero + 1,
            UpdatedAt = SYSDATETIME()
        WHERE InstitucionId = @institucionId
      `);

    await transaction.commit();
    return ok(res, { boletaConductaId, codigoBoleta, consecutivo }, "Boleta de conducta generada correctamente");
  } catch (error) {
    try { if ((transaction as any)._aborted === false) await transaction.rollback(); } catch {}
    console.error("Error generando boleta de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudo generar la boleta de conducta" });
  }
});

router.get("/conducta/:boletaConductaId", async (req, res) => {
  try {
    const guiaScope = req.query.guiaGrupoId !== undefined ? await autorizarReporteGuia(req, res) : null;
    if (req.query.guiaGrupoId !== undefined && !guiaScope) return;
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const boletaConductaId = Number(req.params.boletaConductaId);
    if (!Number.isFinite(boletaConductaId)) return badRequest(res, "Boleta inválida");

    const pool = await getPool();
    if (!guiaScope) await ensureBoletaConductaTables(pool);

    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("boletaConductaId", sql.Int, boletaConductaId)
      .query(`
        SELECT TOP 1
          b.*,
          e.Nombre,
          e.PrimerApellido,
          e.SegundoApellido,
          i.Nombre AS InstitucionNombre,
          i.NombreComercial AS InstitucionNombreComercial,
          i.NombreOficialBoleta,
          i.RegionalEducativa,
          i.CircuitoEducativo,
          i.LogoUrl,
          i.MembreteUrl
        FROM dbo.BoletaConducta b
        INNER JOIN dbo.Estudiante e ON e.EstudianteId = b.EstudianteId
        INNER JOIN dbo.Institucion i ON i.InstitucionId = b.InstitucionId
        WHERE b.BoletaConductaId = @boletaConductaId
          AND b.InstitucionId = @institucionId
      `);
    const row = result.recordset[0];
    if (guiaScope && row && (Number(row.GrupoId) !== guiaScope.grupoId ||
      new Date(row.Fecha).toISOString().slice(0, 10) < guiaScope.Desde ||
      new Date(row.Fecha).toISOString().slice(0, 10) > guiaScope.Hasta)) {
      return res.status(403).json({ ok: false, message: "La boleta no pertenece al grupo y período guía asignados" });
    }
    if (!row) return res.status(404).json({ ok: false, message: "No se encontró la boleta de conducta" });

    const institucion = {
      Nombre: row.InstitucionNombre,
      NombreComercial: row.InstitucionNombreComercial,
      NombreOficialBoleta: row.NombreOficialBoleta,
      RegionalEducativa: row.RegionalEducativa,
      CircuitoEducativo: row.CircuitoEducativo,
      LogoUrl: row.LogoUrl,
      MembreteUrl: row.MembreteUrl
    };
    const html = buildBoletaConductaHtml({
      institucion,
      boleta: row,
      estudianteNombre: fullName(row)
    });

    return ok(res, {
      boleta: row,
      institucion,
      estudianteNombre: fullName(row),
      html
    }, "Boleta de conducta generada correctamente");
  } catch (error) {
    console.error("Error consultando boleta de conducta:", error);
    return res.status(500).json({ ok: false, message: "No se pudo cargar la boleta de conducta" });
  }
});

router.post("/conducta/:boletaConductaId/enviar-correo", async (req, res) => {
  try {
    const institucionId = getInstitutionId(req, res);
    if (!institucionId) return;
    const boletaConductaId = Number(req.params.boletaConductaId);
    if (!Number.isFinite(boletaConductaId)) return badRequest(res, "Boleta inválida");

    const pool = await getPool();
    await ensureBoletaConductaTables(pool);

    const result = await pool.request()
      .input("institucionId", sql.Int, institucionId)
      .input("boletaConductaId", sql.Int, boletaConductaId)
      .query(`
        SELECT TOP 1
          b.*,
          e.Nombre,
          e.PrimerApellido,
          e.SegundoApellido,
          e.Identificacion,
          e.Correo AS EstudianteCorreo,
          e.FechaNacimiento,
          e.Telefono AS TelefonoEstudiante,
          e.AutorizaWhatsAppEncargado,
          e.AceptaWhatsAppEstudiante,
          u.Correo AS ProfesorCorreo,
          guia.ProfesorGuiaCorreo,
          enc.Telefonos AS EncargadosTelefonos,
          i.Nombre AS InstitucionNombre,
          i.NombreComercial AS InstitucionNombreComercial,
          i.NombreOficialBoleta,
          i.RegionalEducativa,
          i.CircuitoEducativo,
          i.LogoUrl,
          i.MembreteUrl
        FROM dbo.BoletaConducta b
        INNER JOIN dbo.Estudiante e ON e.EstudianteId = b.EstudianteId
        INNER JOIN dbo.Institucion i ON i.InstitucionId = b.InstitucionId
        LEFT JOIN dbo.Usuario u ON u.UsuarioId = b.UsuarioReportaId
        OUTER APPLY (
          SELECT TOP 1
            ug.Correo AS ProfesorGuiaCorreo
          FROM dbo.AsignacionDocente adg
          INNER JOIN dbo.Usuario ug
            ON ug.UsuarioId = adg.UsuarioId
           AND ug.Activo = 1
          WHERE adg.InstitucionId = b.InstitucionId
            AND adg.GrupoId = b.GrupoId
            AND adg.Activo = 1
            AND UPPER(LTRIM(RTRIM(ISNULL(adg.TipoAsignacion, N'')))) = N'PROFESOR_GUIA'
            AND NULLIF(LTRIM(RTRIM(ISNULL(ug.Correo, N''))), N'') IS NOT NULL
          ORDER BY adg.AnioLectivoId DESC, ISNULL(adg.PeriodoId, 0) DESC, adg.AsignacionDocenteId DESC
        ) guia
        OUTER APPLY (
          SELECT
            STUFF((
              SELECT DISTINCT '|' + LTRIM(RTRIM(ISNULL(en2.Telefono, '')))
              FROM dbo.EstudianteEncargado ee2
              INNER JOIN dbo.Encargado en2 ON en2.EncargadoId = ee2.EncargadoId
              WHERE ee2.EstudianteId = e.EstudianteId
                AND ISNULL(ee2.Activo, 1) = 1
                AND ISNULL(ee2.EsPrincipal, 0) = 1
                AND ISNULL(en2.Activo, 1) = 1
                AND ISNULL(ee2.RecibeNotificaciones, 1) = 1
                AND LTRIM(RTRIM(ISNULL(en2.Telefono, ''))) <> ''
              FOR XML PATH(''), TYPE
            ).value('.', 'nvarchar(max)'), 1, 1, '') AS Telefonos
        ) enc
        WHERE b.BoletaConductaId = @boletaConductaId
          AND b.InstitucionId = @institucionId
      `);
    const row = result.recordset[0];
    if (!row) return res.status(404).json({ ok: false, message: "No se encontró la boleta de conducta" });

    const correoEstudiante = String(row.EstudianteCorreo || `${String(row.Identificacion || "").trim()}@mep.go.cr`).trim();
    if (!correoEstudiante) return badRequest(res, "El estudiante no tiene correo registrado");
    const correosEncargados = await getGuardianEmailCopiesByStudent(pool, [Number(row.EstudianteId)]);
    const correosCopia = mergeEmailCopies(
      correoEstudiante,
      resolveNotificationCc(req, row.ProfesorCorreo, row.ProfesorGuiaCorreo),
      correosEncargados.get(Number(row.EstudianteId)) || []
    ) || [];
    const correosCopiaTexto = correosCopia.join(", ") || null;
    const estudianteNombre = fullName(row);
    const fechaIso = String(row.Fecha || "").slice(0, 10);
    const fechaCR = formatDateCR(row.Fecha);
    const consecutivo = String(row.CodigoBoleta || "").trim() || String(Number(row.Consecutivo || 0)).padStart(3, "0");
    const nombreColegio = String(row.NombreOficialBoleta || row.InstitucionNombreComercial || row.InstitucionNombre || "");
    const mensajeWhatsApp = buildBoletaConductaWhatsAppText({
      consecutivo,
      fecha: fechaCR,
      estudianteNombre,
      seccion: String(row.Seccion || ""),
      detalle: String(row.DetalleHechos || ""),
      lugar: String(row.LugarAcontecimiento || ""),
      funcionario: String(row.NombreFuncionario || ""),
      colegio: nombreColegio
    });

    const asunto = `BOLETA DE REPORTE DE CONDUCTA ${consecutivo} ${fechaIso}`;
    const cuerpo = `Se adjunta BOLETA DE REPORTE DE CONDUCTA consecutivo ${consecutivo} para el estudiante ${estudianteNombre} del día ${fechaCR}.`;
    const pdfBuffer = buildBoletaConductaPdfBuffer({
      consecutivo,
      fecha: fechaCR,
      estudiante: estudianteNombre,
      seccion: String(row.Seccion || ""),
      detalle: String(row.DetalleHechos || ""),
      lugar: String(row.LugarAcontecimiento || ""),
      funcionario: String(row.NombreFuncionario || ""),
      colegio: nombreColegio,
      regional: String(row.RegionalEducativa || ""),
      circuito: String(row.CircuitoEducativo || "")
    });
    const filename = `boleta_conducta_${consecutivo}_${fechaIso}.pdf`;

    let enviado = false;
    let whatsappEnviado = false;
    let errorMsg: string | null = null;
    try {
      const correo = await sendBoletaConductaEmail({
        to: correoEstudiante,
        cc: correosCopia.length ? correosCopia : undefined,
        subject: asunto,
        text: cuerpo,
        html: `<p>${escapeHtml(cuerpo)}</p>`,
        attachments: [
          {
            filename,
            content: pdfBuffer.toString("base64"),
            type: "application/pdf",
            disposition: "attachment"
          }
        ]
      });
      enviado = correo?.enviado === true;
      if (!enviado) {
        errorMsg = String(correo?.motivo || "No se pudo enviar correo");
      }
    } catch (error: any) {
      enviado = false;
      errorMsg = String(error?.message || "No se pudo enviar correo");
    }

    const telefonosWhatsApp = resolveWhatsAppPhonesForNotification({
      fechaNacimiento: row.FechaNacimiento || null,
      telefonoEstudiante: row.TelefonoEstudiante || null,
      telefonosEncargados: String(row.EncargadosTelefonos || "")
        .split("|")
        .map((item: string) => String(item || "").trim())
        .filter((item: string) => item.length > 0),
      autorizaWhatsAppEncargado: !!row.AutorizaWhatsAppEncargado,
      aceptaWhatsAppEstudiante: row.AceptaWhatsAppEstudiante
    });
    const erroresWhatsApp: string[] = [];
    for (const telefono of telefonosWhatsApp) {
      const respuesta = await sendWhatsAppNotification({
        institucionId,
        grupoId: Number(row.GrupoId || 0) || undefined,
        estudianteId: Number(row.EstudianteId || 0) || undefined,
        solicitadoPorUsuarioId: getAuthUserId(req),
        profesorUsuarioId: Number(row.UsuarioReportaId || getAuthUserId(req)) || undefined,
        tipoMensaje: "BOLETA",
        telefono,
        mensaje: mensajeWhatsApp,
        templateParams: [
          consecutivo,
          fechaCR,
          nombreColegio,
          estudianteNombre,
          String(row.Seccion || ""),
          String(row.LugarAcontecimiento || ""),
          String(row.NombreFuncionario || ""),
          String(row.DetalleHechos || "")
        ]
      });
      if (respuesta?.enviado === true) {
        whatsappEnviado = true;
        continue;
      }
      const detalle = String(respuesta?.motivo || respuesta?.error || "No se pudo enviar WhatsApp");
      erroresWhatsApp.push(`${telefono}: ${detalle}`);
    }
    if (!enviado && !whatsappEnviado && !errorMsg && erroresWhatsApp.length > 0) {
      errorMsg = erroresWhatsApp.join(" | ");
    } else if (errorMsg && erroresWhatsApp.length > 0) {
      errorMsg = `${errorMsg} | WhatsApp: ${erroresWhatsApp.join(" | ")}`;
    }
    const envioExitoso = enviado || whatsappEnviado;

    await pool.request()
      .input("boletaConductaId", sql.Int, boletaConductaId)
      .input("institucionId", sql.Int, institucionId)
      .input("estudianteId", sql.Int, Number(row.EstudianteId || 0))
      .input("correoDestino", sql.NVarChar(320), correoEstudiante)
      .input("correoCC", sql.NVarChar(320), correosCopiaTexto)
      .input("asunto", sql.NVarChar(300), asunto)
      .input("correoEnviado", sql.Bit, enviado ? 1 : 0)
      .input("whatsAppEnviado", sql.Bit, whatsappEnviado ? 1 : 0)
      .input("enviado", sql.Bit, envioExitoso ? 1 : 0)
      .input("error", sql.NVarChar(sql.MAX), errorMsg)
      .query(`
        INSERT INTO dbo.BoletaConductaEnvio
          (BoletaConductaId, InstitucionId, EstudianteId, CorreoDestino, CorreoCC, Asunto, CorreoEnviado, WhatsAppEnviado, Enviado, Error, CreatedAt)
        VALUES
          (@boletaConductaId, @institucionId, @estudianteId, @correoDestino, @correoCC, @asunto, @correoEnviado, @whatsAppEnviado, @enviado, @error, SYSDATETIME())
      `);

    if (!envioExitoso) {
      return res.status(500).json({ ok: false, message: errorMsg || "No se pudo enviar la boleta" });
    }
    return ok(res, {
      enviado: true,
      correoEnviado: enviado,
      whatsappEnviado
    }, "Boleta enviada correctamente");
  } catch (error) {
    console.error("Error enviando boleta de conducta por correo:", error);
    return res.status(500).json({ ok: false, message: "No se pudo enviar la boleta por correo" });
  }
});

export default router;
