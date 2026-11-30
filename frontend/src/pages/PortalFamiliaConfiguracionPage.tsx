import { useEffect, useState } from "react";
import api from "../lib/http";
import "./PortalFamiliaConfiguracionPage.css";

type PortalConfig = {
  accesoHabilitado: boolean;
  mostrarDatosEstudiante: boolean;
  mostrarHorario: boolean;
  mostrarCalificaciones: boolean;
  mostrarPeriodo1: boolean;
  mostrarPeriodo2: boolean;
  mostrarRubricaExamen: boolean;
  mostrarRubricaTareas: boolean;
  mostrarRubricaCotidiano: boolean;
  mostrarRubricaOtros: boolean;
  mostrarBoletas: boolean;
  mostrarAusencias: boolean;
  mostrarMensajes: boolean;
};

const DEFAULT_CONFIG: PortalConfig = {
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

const sections: Array<{ key: keyof PortalConfig; label: string; description: string }> = [
  { key: "mostrarDatosEstudiante", label: "Datos del estudiante", description: "Información básica de solo lectura y acceso al carné." },
  { key: "mostrarHorario", label: "Horario del alumno", description: "Horario de clases vigente del año lectivo activo." },
  { key: "mostrarCalificaciones", label: "Calificaciones", description: "Notas registradas por período, materia y categoría de evaluación." },
  { key: "mostrarBoletas", label: "Boletas del año lectivo actual", description: "Boletas de conducta emitidas durante el año lectivo activo." },
  { key: "mostrarAusencias", label: "Historial de ausencias", description: "Ausencias e incidencias de asistencia del alumno." },
  { key: "mostrarMensajes", label: "Historial de mensajes y correos", description: "Envíos asociados al expediente del alumno y sus encargados vinculados." }
];

const rubrics: Array<{ key: keyof PortalConfig; label: string }> = [
  { key: "mostrarRubricaExamen", label: "Exámenes" },
  { key: "mostrarRubricaTareas", label: "Tareas y trabajos" },
  { key: "mostrarRubricaCotidiano", label: "Trabajo cotidiano" },
  { key: "mostrarRubricaOtros", label: "Otros rubros" }
];

function unwrap(response: any) {
  return response?.data?.data ?? response?.data ?? {};
}

export default function PortalFamiliaConfiguracionPage() {
  const [config, setConfig] = useState<PortalConfig>(DEFAULT_CONFIG);
  const [institutionName, setInstitutionName] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    let mounted = true;
    api.get("/portal-familia/configuracion")
      .then((response) => {
        const data = unwrap(response);
        if (!mounted) return;
        setConfig({ ...DEFAULT_CONFIG, ...(data.configuracion || {}) });
        setInstitutionName(data.institucion?.NombreComercial || data.institucion?.Nombre || "");
      })
      .catch((err) => {
        if (mounted) setError(err?.response?.data?.message || "No se pudo cargar la configuración del portal.");
      })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  function toggle(key: keyof PortalConfig) {
    setConfig((current) => ({ ...current, [key]: !current[key] }));
    setMessage("");
  }

  async function save() {
    if (config.mostrarCalificaciones && !config.mostrarPeriodo1 && !config.mostrarPeriodo2) {
      setError("Seleccioná el período 1, el período 2 o ambos para mostrar calificaciones.");
      setMessage("");
      return;
    }
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const response = await api.put("/portal-familia/configuracion", config);
      const data = unwrap(response);
      if (data.configuracion) setConfig({ ...DEFAULT_CONFIG, ...data.configuracion });
      setMessage(response.data?.message || "Configuración guardada correctamente.");
    } catch (err: any) {
      setError(err?.response?.data?.message || "No se pudo guardar la configuración.");
    } finally {
      setSaving(false);
    }
  }

  const accessTitle = `Estado: ${config.accesoHabilitado ? "Activo" : "Inactivo"}. ${config.accesoHabilitado ? "Las cuentas Padre de Familia pueden entrar a este portal." : "El acceso al portal está deshabilitado en este centro."}`;

  return <main className="portal-family-config-page">
    <header className="pfc-card">
      <div className="pfc-eyebrow">Configuración institucional</div>
      <h1 style={{ margin: "6px 0", fontSize: 24 }}>Portal de estudiante y familia</h1>
      <p style={{ margin: 0 }}>{institutionName ? `Centro educativo: ${institutionName}. ` : ""}Cada cuenta de estudiante consulta únicamente su propio expediente en este centro.</p>
    </header>

    {loading ? <div className="pfc-card">Cargando configuración…</div> : <>
      {error && <div role="alert" className="pfc-notice is-error">{error}</div>}
      {message && <div role="status" className="pfc-notice is-success">{message}</div>}

      <section className={`pfc-card pfc-access-card ${config.accesoHabilitado ? "is-enabled" : "is-disabled"}`}>
        <label className="pfc-access-row" title={accessTitle}>
          <input type="checkbox" checked={config.accesoHabilitado} onChange={() => toggle("accesoHabilitado")} title={accessTitle} aria-label={accessTitle} />
          <strong>Habilitar acceso al rol Padre de Familia</strong>
          <span className={`pfc-status ${config.accesoHabilitado ? "is-active" : ""}`}>{config.accesoHabilitado ? "Activo" : "Inactivo"}</span>
        </label>
        <p style={{ margin: "8px 0 0 30px" }}>Al desactivarlo, las cuentas con ese rol no podrán abrir el portal de este centro.</p>
      </section>

      <section className="pfc-card">
        <h2 style={{ margin: "0 0 4px", fontSize: 19 }}>Períodos de calificación visibles</h2>
        <p style={{ margin: "0 0 8px" }}>Elegí si el portal muestra las notas del período 1, del período 2 o de ambos.</p>
        <div className="pfc-period-grid">
          {([
            ["mostrarPeriodo1", "Período 1"],
            ["mostrarPeriodo2", "Período 2"]
          ] as Array<["mostrarPeriodo1" | "mostrarPeriodo2", string]>).map(([key, label]) => {
            const active = config[key];
            const tooltip = `Estado: ${active ? "Activo" : "Inactivo"}. ${active ? `${label} se mostrará en Calificaciones.` : `${label} permanecerá oculto.`}`;
            return <label key={key} className="pfc-period-card" title={tooltip}>
              <input type="checkbox" checked={active} onChange={() => toggle(key)} title={tooltip} aria-label={`${label}: ${active ? "Activo" : "Inactivo"}`} />
              <strong>{label}</strong>
              <span className={`pfc-status ${active ? "is-active" : ""}`}>{active ? "Activo" : "Inactivo"}</span>
            </label>;
          })}
        </div>
      </section>

      <section className="pfc-card">
        <h2 style={{ margin: "0 0 4px", fontSize: 19 }}>Información que podrá consultar</h2>
        <p style={{ margin: "0 0 6px" }}>Estos permisos se aplican únicamente a este centro educativo.</p>
        <div className="pfc-option-list">
          {sections.map((item) => {
            const active = config[item.key];
            const tooltip = `Estado: ${active ? "Activo" : "Inactivo"}. ${active ? "Esta sección se mostrará en el portal." : "Esta sección permanecerá oculta en el portal."}`;
            return <label key={item.key} className="pfc-option-row" title={tooltip}>
              <input type="checkbox" checked={active} onChange={() => toggle(item.key)} title={tooltip} aria-label={`${item.label}: ${active ? "Activo" : "Inactivo"}`} />
              <span className="pfc-option-copy"><strong>{item.label}</strong><small>{item.description}</small></span>
              <span className={`pfc-status ${active ? "is-active" : ""}`}>{active ? "Activo" : "Inactivo"}</span>
            </label>;
          })}
        </div>
      </section>

      <section className="pfc-card">
        <h2 style={{ margin: "0 0 4px", fontSize: 19 }}>Rubros de calificación visibles</h2>
        <p style={{ margin: "0 0 8px" }}>Marcá las categorías de notas que se mostrarán por período y materia.</p>
        <div className="pfc-rubric-grid">
          {rubrics.map((item) => {
            const configured = config[item.key];
            const effective = config.mostrarCalificaciones && configured;
            const blocked = !config.mostrarCalificaciones;
            const tooltip = blocked
              ? `Inactivo: habilitá primero Calificaciones. La selección de ${item.label.toLowerCase()} se conserva.`
              : `Estado: ${configured ? "Activo" : "Inactivo"}. ${configured ? "Este rubro se mostrará." : "Este rubro permanecerá oculto."}`;
            return <label key={item.key} className={`pfc-rubric-card ${blocked ? "is-disabled" : ""}`} title={tooltip}>
              <input type="checkbox" checked={configured} disabled={blocked} onChange={() => toggle(item.key)} title={tooltip} aria-label={`${item.label}: ${blocked ? "Inactivo porque Calificaciones está deshabilitado" : configured ? "Activo" : "Inactivo"}`} />
              <span className="pfc-rubric-name"><strong>{item.label}</strong><span className={`pfc-status ${effective ? "is-active" : ""}`}>{blocked ? "Bloqueado" : effective ? "Activo" : "Inactivo"}</span></span>
            </label>;
          })}
        </div>
      </section>

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button type="button" onClick={save} disabled={saving} className="pfc-save-button">
          {saving ? "Guardando…" : "Guardar configuración"}
        </button>
      </div>
    </>}
  </main>;
}
