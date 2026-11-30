import { useEffect, useId, useState } from "react";
import api from "../lib/http";
import "./PortalFamiliaPage.css";

type Row = Record<string, any>;
type ScheduleView = {
  encabezado: { grupo: string; nivel: string; anioLectivo: string; periodo: string };
  dias: Array<{ numero: number; nombre: string }>;
  filas: Row[];
  detalles: Row[];
};
type PortalData = {
  estudiante: {
    estudianteId: number;
    identificacion: string;
    nombre: string;
    correo: string;
    fotoUrl?: string | null;
    fechaNacimiento?: string | null;
    sexo?: string | null;
    telefono?: string | null;
    codigoCarnet?: string | null;
    nacionalidad?: string | null;
    nombreEncargado?: string | null;
  };
  anioLectivo: { nombre: string; fechaInicio: string; fechaFin: string } | null;
  contacto: { centro: string; telefono: string | null; whatsapp: string | null; correo: string | null };
  configuracion: Record<string, boolean>;
  horario: ScheduleView;
  calificaciones: Row[];
  boletas: Row[];
  ausencias: Row[];
  comunicaciones: Row[];
};

function unwrap(response: any) {
  return response?.data?.data ?? response?.data ?? {};
}

function displayDate(value: any) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat("es-CR", { dateStyle: "medium", timeZone: "America/Costa_Rica" }).format(date);
}

function Section({ title, children, count }: { title: string; children: React.ReactNode; count?: number }) {
  const [expanded, setExpanded] = useState(true);
  const contentId = useId();
  return <section className="pf-card">
    <button type="button" className="pf-section-heading" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded((current) => !current)}>
      <h2>{title}{typeof count === "number" ? <span className="pf-count">{count}</span> : null}</h2>
      <span className="pf-collapse-control">{expanded ? "Minimizar −" : "Maximizar +"}</span>
    </button>
    {expanded && <div className="pf-section-content" id={contentId}>{children}</div>}
  </section>;
}

function DataTable({ columns, rows, empty }: { columns: Array<{ key: string; label: string; render?: (row: Row) => React.ReactNode }>; rows: Row[]; empty: string }) {
  if (!rows?.length) return <p style={{ margin: 0 }}>{empty}</p>;
  return <div className="pf-table-wrap"><table className="pf-data-table">
    <thead><tr>{columns.map((column) => <th key={column.key} scope="col">{column.label}</th>)}</tr></thead>
    <tbody>{rows.map((row, index) => <tr key={`${row.origen || ""}-${String(row.id ?? row.estudianteId ?? index)}`}>
      {columns.map((column) => <td key={column.key}>{column.render ? column.render(row) : (row[column.key] ?? "—")}</td>)}
    </tr>)}</tbody>
  </table></div>;
}

function ScheduleTable({ schedule }: { schedule?: ScheduleView }) {
  const days = schedule?.dias || [];
  const rows = schedule?.filas || [];
  if (!rows.length) return <p style={{ margin: 0 }}>No hay horario registrado para el año lectivo activo.</p>;
  const subtitle = [schedule?.encabezado.anioLectivo, schedule?.encabezado.periodo].filter(Boolean).join(" / ");
  return <>
    <div className="pf-schedule-title">
      <strong>Sección {schedule?.encabezado.grupo || ""}{schedule?.encabezado.nivel ? ` · ${schedule.encabezado.nivel}` : ""}</strong>
      {subtitle && <span>{subtitle}</span>}
    </div>
    <div className="pf-schedule-scroll"><table className="pf-schedule-table">
      <thead><tr><th scope="col">Lección</th>{days.map((day) => <th key={day.numero} scope="col">{day.nombre}</th>)}</tr></thead>
      <tbody>{rows.map((row) => {
        const pause = /recreo|almuerzo/i.test(String(row.leccion || ""));
        const lunch = /almuerzo/i.test(String(row.leccion || ""));
        return <tr key={row.bloqueHorarioId}>
          <th scope="row">{row.leccion}<span className="pf-schedule-time">{row.horaInicio}–{row.horaFin}</span></th>
          {pause
            ? <td colSpan={days.length} className={`pf-schedule-break ${lunch ? "is-lunch" : ""}`}>{row.leccion} ({row.horaInicio}–{row.horaFin})</td>
            : days.map((day) => {
              const value = String(row[day.nombre] || "Libre");
              return <td key={day.numero}><div className={`pf-schedule-cell ${value.trim().toLowerCase() === "libre" ? "is-free" : ""}`}>{value}</div></td>;
            })}
        </tr>;
      })}</tbody>
    </table></div>
  </>;
}

function getWhatsAppHref(value?: string | null) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  return `https://wa.me/${digits.length <= 8 ? `506${digits}` : digits}`;
}

export default function PortalFamiliaPage() {
  const [data, setData] = useState<PortalData | null>(null);
  const [loading, setLoading] = useState(true);
  const [photoUploading, setPhotoUploading] = useState(false);
  const [photoMessage, setPhotoMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let mounted = true;
    api.get("/portal-familia/mi-portal")
      .then((response) => { if (mounted) setData(unwrap(response)); })
      .catch((err) => { if (mounted) setError(err?.response?.data?.message || "No se pudo cargar la información del alumno."); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  if (loading) return <main className="portal-family-page"><section className="pf-card">Cargando la información del alumno…</section></main>;
  if (error) return <main className="portal-family-page"><section role="alert" className="pf-card" style={{ color: "#991b1b", borderColor: "#fecaca", background: "#fef2f2" }}><strong>No se pudo abrir el portal</strong><p style={{ marginBottom: 0 }}>{error}</p></section></main>;
  if (!data) return null;

  const cfg = data.configuracion || {};
  const studentName = data.estudiante.nombre || "Estudiante";
  const grades = data.calificaciones || [];
  const whatsappHref = getWhatsAppHref(data.contacto?.whatsapp);

  async function uploadStudentPhoto(file?: File) {
    if (!file) return;
    setPhotoMessage("");
    setPhotoUploading(true);
    try {
      const form = new FormData();
      form.append("archivo", file);
      const response = await api.post("/portal-familia/foto", form);
      const result = unwrap(response);
      setData((current) => current ? { ...current, estudiante: { ...current.estudiante, fotoUrl: result.fotoUrl } } : current);
      setPhotoMessage("La foto del estudiante quedó guardada.");
    } catch (err: any) {
      setPhotoMessage(err?.response?.data?.message || "No se pudo guardar la foto.");
    } finally {
      setPhotoUploading(false);
    }
  }

  return <main className="portal-family-page">
    <header className="pf-header">
      <div style={{ fontSize: 12, fontWeight: 800, textTransform: "uppercase", letterSpacing: ".08em" }}>Portal del estudiante</div>
      <h1>{data.contacto?.centro || "Centro educativo"}</h1>
      <div className="pf-header-meta">
        <span>Año lectivo: {data.anioLectivo?.nombre || "Sin año lectivo registrado"}</span>
      </div>
    </header>

    {cfg.mostrarDatosEstudiante && <Section title="Datos del estudiante">
      <div className="pf-student-profile">
        <div className="pf-carnet-photo">{data.estudiante.fotoUrl ? <img src={data.estudiante.fotoUrl} alt={`Foto de ${studentName}`} /> : "Foto no registrada"}</div>
        <div className="pf-student-details">
          {[
            ["Nombre completo", studentName],
            ["Identificación", data.estudiante.identificacion],
            ["Carné", data.estudiante.codigoCarnet],
            ["Correo", data.estudiante.correo],
            ["Teléfono", data.estudiante.telefono],
            ["Fecha de nacimiento", displayDate(data.estudiante.fechaNacimiento)],
            ["Sexo", data.estudiante.sexo],
            ["Nacionalidad", data.estudiante.nacionalidad],
            ["Padre, madre o encargado", data.estudiante.nombreEncargado]
          ].map(([label, value]) => <div className="pf-student-field" key={label}>
            <span>{label}</span><strong>{value || "—"}</strong>
          </div>)}
          <div className="pf-student-actions">
            <a className="pf-carnet-action" href={`/estudiantes/${data.estudiante.estudianteId}/carnet`} target="_blank" rel="noopener noreferrer">Ver carné ↗</a>
            {!data.estudiante.fotoUrl && <label className={`pf-photo-upload ${photoUploading ? "is-loading" : ""}`}>
              <span>{photoUploading ? "Subiendo foto…" : "Agregar foto"}</span>
              <input type="file" accept="image/jpeg,image/png,image/webp" disabled={photoUploading} onChange={(event) => {
                void uploadStudentPhoto(event.target.files?.[0]);
                event.currentTarget.value = "";
              }} />
            </label>}
          </div>
          {photoMessage && <p className="pf-photo-message" role="status">{photoMessage}</p>}
        </div>
      </div>
    </Section>}

    {cfg.mostrarHorario && <Section title="Horario del alumno" count={data.horario?.detalles?.length || 0}>
      <ScheduleTable schedule={data.horario} />
    </Section>}

    {cfg.mostrarCalificaciones && <Section title="Calificaciones" count={grades.length}>
      <p style={{ marginTop: -5 }}>Notas visibles según los períodos y categorías habilitados por el centro educativo.</p>
      <DataTable rows={grades} empty="Todavía no hay calificaciones visibles para los períodos habilitados." columns={[
        { key: "periodo", label: "Período" },
        { key: "materia", label: "Materia" },
        { key: "rubro", label: "Rubro" },
        { key: "calificacion", label: "Nota", render: (row) => row.calificacion == null ? "—" : `${Number(row.calificacion).toLocaleString("es-CR", { maximumFractionDigits: 2 })}%` }
      ]} />
    </Section>}

    {cfg.mostrarBoletas && <Section title="Boletas del año lectivo actual" count={data.boletas?.length || 0}>
      <DataTable rows={data.boletas || []} empty="No hay boletas registradas para el año lectivo activo." columns={[
        { key: "fecha", label: "Fecha", render: (row) => displayDate(row.fecha) },
        { key: "codigo", label: "Número", render: (row) => row.codigo || `Boleta ${row.id}` },
        { key: "seccion", label: "Sección" },
        { key: "detalle", label: "Detalle" },
        { key: "funcionario", label: "Funcionario" }
      ]} />
    </Section>}

    {cfg.mostrarAusencias && <Section title="Historial de ausencias" count={data.ausencias?.length || 0}>
      <DataTable rows={data.ausencias || []} empty="No hay ausencias o incidencias de asistencia registradas." columns={[
        { key: "fecha", label: "Fecha", render: (row) => displayDate(row.fecha) },
        { key: "estado", label: "Estado" },
        { key: "materia", label: "Materia" },
        { key: "grupo", label: "Grupo" },
        { key: "periodo", label: "Período" },
        { key: "anio", label: "Año lectivo" },
        { key: "observacion", label: "Observación" }
      ]} />
    </Section>}

    {cfg.mostrarMensajes && <Section title="Historial de mensajes y correos enviados" count={data.comunicaciones?.length || 0}>
      <DataTable rows={data.comunicaciones || []} empty="No hay envíos registrados relacionados con el alumno." columns={[
        { key: "fecha", label: "Fecha", render: (row) => displayDate(row.fecha) },
        { key: "asunto", label: "Mensaje o reporte" },
        { key: "detalle", label: "Detalle del mensaje" },
        { key: "materia", label: "Materia" },
        { key: "profesor", label: "Profesor" },
        { key: "lecciones", label: "Lecciones" },
        { key: "canal", label: "Medio (correo / WhatsApp)" }
      ]} />
    </Section>}

    <footer className="pf-contact-card">
      <strong>¿Necesitás ayuda o tenés una consulta? Contactá a la Dirección del centro educativo:</strong>
      <div className="pf-contact-items">
        {data.contacto?.telefono ? <a href={`tel:${data.contacto.telefono}`}>Teléfono: {data.contacto.telefono}</a> : <span>Teléfono: no registrado</span>}
        {whatsappHref ? <a href={whatsappHref} target="_blank" rel="noopener noreferrer">WhatsApp: {data.contacto.whatsapp}</a> : <span>WhatsApp: no registrado</span>}
        {data.contacto?.correo ? <a href={`mailto:${data.contacto.correo}`}>Correo: {data.contacto.correo}</a> : <span>Correo: no registrado</span>}
      </div>
    </footer>
  </main>;
}
