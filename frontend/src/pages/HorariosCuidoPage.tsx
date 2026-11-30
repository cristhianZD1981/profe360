import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import api from "../lib/http";

type Periodo = { PeriodoId: number; Nombre: string; NumeroOrden: number };
type Bloque = { BloqueHorarioId: number; Nombre: string; HoraInicio: string; HoraFin: string; OrdenVisual: number };
type GrupoMateria = {
  GrupoMateriaId: number;
  GrupoId: number;
  MateriaId: number;
  PeriodoId: number | null;
  GrupoNombre: string;
  GrupoNivel: string | null;
  MateriaNombre: string;
};
type Draft = {
  periodoId: string;
  prueba: string;
  fecha: string;
  bloqueIds: string[];
  materiaId: string;
  grado: string;
  todosLosGrupos: boolean;
  grupoIds: string[];
};
type Linea = {
  periodoId: number;
  prueba: string;
  fecha: string;
  bloqueIds: number[];
  materiaId: number;
  grupoIds: number[];
  periodoNombre: string;
  materiaNombre: string;
  grupoNombres: string[];
  bloqueNombres: string[];
};
type HorarioGuardado = {
  HorarioCuidoGeneracionId: number;
  AnioLectivoId: number;
  AnioNombre: string;
  PeriodoResumen: string;
  PruebaResumen: string;
  LeccionesResumen: string;
  FechaPruebaResumen: string;
  TotalLineas: number;
  NombreArchivo: string;
  CreatedAt: string;
  CreadoPor: string;
  PuedeEditar: boolean;
};

function todayCostaRica() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Costa_Rica", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const value = (type: string) => parts.find((part) => part.type === type)?.value || "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function initialDraft(periodoId = ""): Draft {
  return {
    periodoId,
    prueba: "I",
    fecha: todayCostaRica(),
    bloqueIds: [],
    materiaId: "",
    grado: "",
    todosLosGrupos: false,
    grupoIds: []
  };
}

function fold(value: unknown) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function blockIdsForLine(line: Linea, blocks: Bloque[]) {
  const validIds = new Set(blocks.map((block) => Number(block.BloqueHorarioId)));
  if (!line.bloqueNombres?.length) return [...new Set(line.bloqueIds.map(Number).filter((id) => validIds.has(id)))];

  const resolved: number[] = [];
  for (const name of line.bloqueNombres) {
    const normalizedName = fold(name);
    const matchingId = line.bloqueIds.find((id) => {
      const block = blocks.find((candidate) => Number(candidate.BloqueHorarioId) === Number(id));
      return block && fold(block.Nombre) === normalizedName;
    });
    if (matchingId !== undefined && validIds.has(Number(matchingId))) {
      resolved.push(Number(matchingId));
      continue;
    }
    const matches = blocks.filter((block) => fold(block.Nombre) === normalizedName);
    if (matches.length !== 1) return [];
    resolved.push(Number(matches[0].BloqueHorarioId));
  }
  return [...new Set(resolved)];
}

const gradeNames: Record<string, number> = {
  primero: 1, primeroa: 1, segundo: 2, segunda: 2, tercero: 3, tercera: 3,
  cuarto: 4, cuarta: 4, quinto: 5, quinta: 5, sexto: 6, sexta: 6,
  septimo: 7, septima: 7, setimo: 7, setima: 7, octavo: 8, octava: 8,
  noveno: 9, novena: 9, decimo: 10, decima: 10, undecimo: 11, undecima: 11,
  duodecimo: 12, duodecima: 12
};

function gradeKey(item: GrupoMateria) {
  const level = fold(item.GrupoNivel);
  const numericLevel = level.match(/\d+/)?.[0];
  if (numericLevel) return numericLevel;
  const namedLevel = Object.entries(gradeNames).find(([name]) => level.startsWith(name));
  if (namedLevel) return String(namedLevel[1]);
  const section = String(item.GrupoNombre || "").match(/^(\d+)/);
  return section?.[1] || level || "sin-grado";
}

function sortSections(a: GrupoMateria, b: GrupoMateria) {
  return String(a.GrupoNombre).localeCompare(String(b.GrupoNombre), "es", { numeric: true });
}

function formatClockTime(value: unknown) {
  if (value instanceof Date) {
    return `${String(value.getUTCHours()).padStart(2, "0")}:${String(value.getUTCMinutes()).padStart(2, "0")}`;
  }
  const raw = String(value || "").trim();
  const match = raw.match(/(?:T|^)(\d{2}:\d{2})/);
  return match?.[1] || raw.slice(0, 5);
}

function filenameFromDisposition(header: string | undefined, fallback: string) {
  if (!header) return fallback;
  const match = header.match(/filename\*?=(?:UTF-8''|\")?([^\";]+)/i);
  return match?.[1] ? decodeURIComponent(match[1].replace(/"/g, "")) : fallback;
}

function formatCreatedAt(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("es-CR", { timeZone: "America/Costa_Rica" });
}

export default function HorariosCuidoPage() {
  const navigate = useNavigate();
  const [anio, setAnio] = useState<{ AnioLectivoId: number; Nombre: string } | null>(null);
  const [periodos, setPeriodos] = useState<Periodo[]>([]);
  const [bloques, setBloques] = useState<Bloque[]>([]);
  const [gruposMaterias, setGruposMaterias] = useState<GrupoMateria[]>([]);
  const [draft, setDraft] = useState<Draft>(() => initialDraft(new URLSearchParams(window.location.search).get("periodoId") || ""));
  const [lineas, setLineas] = useState<Linea[]>([]);
  const [historial, setHistorial] = useState<HorarioGuardado[]>([]);
  const [historialLoading, setHistorialLoading] = useState(false);
  const [historialError, setHistorialError] = useState("");
  const [openingId, setOpeningId] = useState<number | null>(null);
  const [editingGenerationId, setEditingGenerationId] = useState<number | null>(null);
  const [editingLineIndex, setEditingLineIndex] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function loadHistory() {
    setHistorialLoading(true);
    setHistorialError("");
    try {
      const response = await api.get("/horarios-cuidados/historial");
      setHistorial(response.data?.data || []);
    } catch (historyError: any) {
      setHistorial([]);
      setHistorialError(historyError?.response?.data?.message || "No se pudo cargar el historial. Verificá que se haya aplicado el script SQL de Horarios de Cuido.");
    } finally {
      setHistorialLoading(false);
    }
  }

  async function loadBootstrap() {
    setLoading(true);
    setError("");
    try {
      const response = await api.get("/horarios-cuidados/bootstrap");
      const data = response.data?.data || {};
      const fetchedPeriods: Periodo[] = data.periodos || [];
      const queryPeriod = new URLSearchParams(window.location.search).get("periodoId") || "";
      setAnio(data.anio || null);
      setPeriodos(fetchedPeriods);
      setBloques(data.bloques || []);
      setGruposMaterias(data.gruposMaterias || []);
      setDraft((current) => ({
        ...current,
        periodoId: fetchedPeriods.some((period) => String(period.PeriodoId) === (current.periodoId || queryPeriod))
          ? (current.periodoId || queryPeriod)
          : String(fetchedPeriods[0]?.PeriodoId || "")
      }));
      await loadHistory();
    } catch (loadError: any) {
      setError(loadError?.response?.data?.message || "No se pudieron cargar los datos académicos del centro.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadBootstrap(); }, []);

  const mappingsForPeriod = useMemo(() => gruposMaterias.filter((item) =>
    item.PeriodoId == null || Number(item.PeriodoId) === Number(draft.periodoId)
  ), [gruposMaterias, draft.periodoId]);

  const materias = useMemo(() => {
    const unique = new Map<number, string>();
    mappingsForPeriod.forEach((item) => unique.set(Number(item.MateriaId), item.MateriaNombre));
    return [...unique.entries()].map(([MateriaId, Nombre]) => ({ MateriaId, Nombre }))
      .sort((a, b) => a.Nombre.localeCompare(b.Nombre, "es"));
  }, [mappingsForPeriod]);

  const gradoOptions = useMemo(() => {
    const source = draft.materiaId
      ? mappingsForPeriod.filter((item) => Number(item.MateriaId) === Number(draft.materiaId))
      : [];
    const unique = new Map<string, string>();
    source.forEach((item) => {
      const key = gradeKey(item);
      if (!unique.has(key)) unique.set(key, String(item.GrupoNivel || key));
    });
    return [...unique.entries()].map(([value, label]) => ({ value, label }))
      .sort((a, b) => Number(a.value) - Number(b.value) || a.label.localeCompare(b.label, "es"));
  }, [mappingsForPeriod, draft.materiaId]);

  const gruposDisponibles = useMemo(() => {
    if (!draft.materiaId || !draft.grado) return [];
    const unique = new Map<number, GrupoMateria>();
    mappingsForPeriod
      .filter((item) => Number(item.MateriaId) === Number(draft.materiaId) && gradeKey(item) === draft.grado)
      .sort(sortSections)
      .forEach((item) => unique.set(Number(item.GrupoId), item));
    return [...unique.values()];
  }, [mappingsForPeriod, draft.materiaId, draft.grado]);

  const selectedDraftGroupIds = draft.todosLosGrupos ? gruposDisponibles.map((item) => Number(item.GrupoId)) : draft.grupoIds.map(Number);
  const canAddLine = Boolean(
    periodos.some((period) => String(period.PeriodoId) === draft.periodoId) &&
    ["I", "II"].includes(draft.prueba) &&
    /^\d{4}-\d{2}-\d{2}$/.test(draft.fecha) &&
    draft.bloqueIds.length > 0 && draft.bloqueIds.every((id) => bloques.some((item) => String(item.BloqueHorarioId) === id)) &&
    materias.some((subject) => String(subject.MateriaId) === draft.materiaId) &&
    draft.grado && selectedDraftGroupIds.length > 0 &&
    selectedDraftGroupIds.every((id) => gruposDisponibles.some((item) => Number(item.GrupoId) === id))
  );

  function patchDraft(patch: Partial<Draft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function setBlockSelected(id: number, selected: boolean) {
    setDraft((current) => ({
      ...current,
      bloqueIds: bloques
        .filter((block) => {
          const blockId = Number(block.BloqueHorarioId);
          if (blockId === id) return selected;
          return current.bloqueIds.includes(String(blockId));
        })
        .map((block) => String(block.BloqueHorarioId))
    }));
  }

  function toggleGroup(id: number) {
    const value = String(id);
    setDraft((current) => ({
      ...current,
      grupoIds: current.grupoIds.includes(value) ? current.grupoIds.filter((item) => item !== value) : [...current.grupoIds, value]
    }));
  }

  function addLine() {
    setError("");
    setMessage("");
    const selectedGroupIds = draft.todosLosGrupos ? gruposDisponibles.map((item) => Number(item.GrupoId)) : draft.grupoIds.map(Number);
    if (!draft.periodoId || !["I", "II"].includes(draft.prueba) || !draft.fecha || !draft.bloqueIds.length || !draft.materiaId || !draft.grado || !selectedGroupIds.length) {
      setError("Completá período, prueba, fecha, lecciones, materia, grado y al menos una sesión.");
      return;
    }
    const selectedGroups = gruposDisponibles.filter((item) => selectedGroupIds.includes(Number(item.GrupoId)));
    const selectedMateria = materias.find((item) => Number(item.MateriaId) === Number(draft.materiaId));
    const selectedPeriod = periodos.find((item) => Number(item.PeriodoId) === Number(draft.periodoId));
    const selectedBlocks = bloques
      .filter((item) => draft.bloqueIds.includes(String(item.BloqueHorarioId)))
      .sort((a, b) => Number(a.OrdenVisual) - Number(b.OrdenVisual));
    if (selectedGroups.length !== selectedGroupIds.length || !selectedMateria || !selectedPeriod || selectedBlocks.length !== draft.bloqueIds.length) {
      setError("La selección cambió o ya no está disponible. Actualizá los catálogos e intentá de nuevo.");
      return;
    }
    const selectedBlockIds = selectedBlocks.map((item) => Number(item.BloqueHorarioId));
    const overlappingLine = lineas.find((line, index) => index !== editingLineIndex &&
      line.fecha === draft.fecha &&
      line.grupoIds.some((groupId) => selectedGroupIds.includes(groupId)) &&
      line.bloqueIds.some((blockId) => selectedBlockIds.includes(blockId))
    );
    if (overlappingLine) {
      const overlappingGroup = selectedGroups.find((group) => overlappingLine.grupoIds.includes(Number(group.GrupoId)))?.GrupoNombre || "la sesión seleccionada";
      const overlappingBlock = selectedBlocks.find((block) => overlappingLine.bloqueIds.includes(Number(block.BloqueHorarioId)))?.Nombre || "la lección seleccionada";
      setError(`${overlappingGroup} ya tiene otro examen el ${draft.fecha} en la lección ${overlappingBlock}. Elegí otro día o lección.`);
      return;
    }
    const replacingLine = editingLineIndex !== null;
    const newLine: Linea = {
      periodoId: Number(draft.periodoId),
      prueba: draft.prueba,
      fecha: draft.fecha,
      bloqueIds: selectedBlockIds,
      materiaId: Number(draft.materiaId),
      grupoIds: selectedGroups.map((item) => Number(item.GrupoId)),
      periodoNombre: selectedPeriod.Nombre,
      materiaNombre: selectedMateria.Nombre,
      grupoNombres: selectedGroups.map((item) => item.GrupoNombre),
      bloqueNombres: selectedBlocks.map((item) => item.Nombre)
    };
    setLineas((current) => editingLineIndex === null
      ? [...current, newLine]
      : current.map((line, index) => index === editingLineIndex ? newLine : line));
    setEditingLineIndex(null);
    patchDraft({ materiaId: "", grado: "", todosLosGrupos: false, grupoIds: [] });
    setMessage(replacingLine ? "Línea actualizada. Las lecciones seleccionadas se mantienen." : "Línea agregada. Las lecciones se mantienen seleccionadas para la siguiente línea.");
  }

  async function generateFile() {
    setError("");
    setMessage("");
    if (!anio || !lineas.length) {
      setError("Agregá al menos una línea antes de realizar la asignación.");
      return;
    }
    for (let firstIndex = 0; firstIndex < lineas.length; firstIndex += 1) {
      const first = lineas[firstIndex];
      const firstBlockIds = blockIdsForLine(first, bloques);
      const firstExpectedBlocks = first.bloqueNombres?.length || first.bloqueIds.length;
      if (!firstBlockIds.length || firstBlockIds.length !== firstExpectedBlocks) {
        setError(`No se pudieron resolver todas las lecciones de la línea ${firstIndex + 1}. Revisá la línea antes de generar el Excel.`);
        return;
      }
      for (let secondIndex = firstIndex + 1; secondIndex < lineas.length; secondIndex += 1) {
        const second = lineas[secondIndex];
        const secondBlockIds = blockIdsForLine(second, bloques);
        const secondExpectedBlocks = second.bloqueNombres?.length || second.bloqueIds.length;
        if (!secondBlockIds.length || secondBlockIds.length !== secondExpectedBlocks) {
          setError(`No se pudieron resolver todas las lecciones de la línea ${secondIndex + 1}. Revisá la línea antes de generar el Excel.`);
          return;
        }
        const sharedGroupIndex = first.grupoIds.findIndex((groupId) => second.grupoIds.includes(groupId));
        const sharedBlockIndex = firstBlockIds.findIndex((blockId) => secondBlockIds.includes(blockId));
        if (first.fecha === second.fecha && sharedGroupIndex >= 0 && sharedBlockIndex >= 0) {
          const overlapName = bloques.find((block) => Number(block.BloqueHorarioId) === firstBlockIds[sharedBlockIndex])?.Nombre;
          setError(`${first.grupoNombres[sharedGroupIndex] || "La sesión"} tiene más de un examen el ${first.fecha} en la lección ${overlapName || "seleccionada"}. Cambiá el día o la lección antes de generar.`);
          return;
        }
      }
    }
    setGenerating(true);
    try {
      const response = await api.post("/horarios-cuidados/generar", {
        anioLectivoId: anio.AnioLectivoId,
        ...(editingGenerationId ? { generacionId: editingGenerationId } : {}),
        lineas: lineas.map(({ periodoId, prueba, fecha, materiaId, grupoIds }, index) => ({
          periodoId, prueba, fecha, bloqueIds: blockIdsForLine(lineas[index], bloques), materiaId, grupoIds
        }))
      }, { responseType: "blob" });
      const blob = new Blob([response.data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      const firstLine = lineas[0];
      const periodName = periodos.find((item) => Number(item.PeriodoId) === firstLine.periodoId)?.Nombre || "Periodo";
      const safePart = (value: string) => fold(value).replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
      const fallbackFilename = `${firstLine.prueba}_Prueba_${safePart(periodName)}_${todayCostaRica()}.xlsx`;
      anchor.download = filenameFromDisposition(response.headers?.["content-disposition"], fallbackFilename);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      await loadHistory();
      if (editingGenerationId) {
        setLineas([]);
        setEditingGenerationId(null);
        setEditingLineIndex(null);
        setMessage("Horario actualizado y Excel regenerado.");
      } else {
        setMessage("Asignación generada y descargada en una hoja de Excel.");
      }
    } catch (generateError: any) {
      const responseData = generateError?.response?.data;
      let serverMessage = "No se pudo generar la asignación.";
      if (responseData instanceof Blob) {
        try {
          const parsed = JSON.parse(await responseData.text());
          serverMessage = parsed?.message || serverMessage;
        } catch { /* Keep the general message for non-JSON error bodies. */ }
      } else {
        serverMessage = responseData?.message || serverMessage;
      }
      setError(serverMessage);
    } finally {
      setGenerating(false);
    }
  }

  async function openSavedExcel(item: HorarioGuardado) {
    setOpeningId(item.HorarioCuidoGeneracionId);
    setError("");
    setMessage("");
    try {
      const response = await api.get(`/horarios-cuidados/historial/${item.HorarioCuidoGeneracionId}/excel`, { responseType: "blob" });
      const blob = new Blob([response.data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = item.NombreArchivo || "horario-de-cuido.xlsx";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setMessage("Se descargó la copia guardada del horario.");
    } catch (openError: any) {
      const data = openError?.response?.data;
      let message = "No se pudo abrir el Excel guardado.";
      if (data instanceof Blob) {
        try { message = JSON.parse(await data.text())?.message || message; } catch { /* Use the default message. */ }
      } else {
        message = data?.message || message;
      }
      setError(message);
    } finally {
      setOpeningId(null);
    }
  }

  async function editGeneration(item: HorarioGuardado) {
    setError("");
    setMessage("");
    setEditingLineIndex(null);
    try {
      const response = await api.get(`/horarios-cuidados/historial/${item.HorarioCuidoGeneracionId}/configuracion`);
      const storedLines = response.data?.data?.lineas;
      if (!Array.isArray(storedLines)) {
        setEditingGenerationId(item.HorarioCuidoGeneracionId);
        setLineas([]);
        setMessage("No se pudo reconstruir la configuración desde el Excel guardado. Volvé a agregar todas las líneas antes de regenerar; se actualizará este mismo registro.");
        document.getElementById("horarios-cuidados-preparadas")?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      const restored: Linea[] = [];
      for (const stored of storedLines) {
        const periodId = Number(stored.periodoId);
        const subjectId = Number(stored.materiaId);
        const groupIds = (stored.grupoIds || []).map(Number);
        const blockIds = (stored.bloqueIds || []).map(Number);
        const mappings = gruposMaterias.filter((item) => Number(item.MateriaId) === subjectId && groupIds.includes(Number(item.GrupoId)) && (item.PeriodoId == null || Number(item.PeriodoId) === periodId));
        const selectedGroups = groupIds.map((groupId: number) => mappings.find((item) => Number(item.GrupoId) === groupId)).filter(Boolean) as GrupoMateria[];
        const subject = gruposMaterias.find((item) => Number(item.MateriaId) === subjectId)?.MateriaNombre;
        const period = periodos.find((item) => Number(item.PeriodoId) === periodId);
        const selectedBlocks = blockIds.map((blockId: number) => bloques.find((item) => Number(item.BloqueHorarioId) === blockId)).filter(Boolean) as Bloque[];
        if (!period || !subject || selectedGroups.length !== groupIds.length || selectedBlocks.length !== blockIds.length) {
          throw new Error("Una línea guardada ya no coincide con los catálogos actuales. Actualizá los datos y revisá esa línea.");
        }
        const proofs = ["I", "II"].filter((proof) => (stored.pruebas || [stored.prueba]).includes(proof));
        const restoredLine = {
          periodoId: periodId,
          fecha: String(stored.fecha || ""),
          bloqueIds: blockIds,
          materiaId: subjectId,
          grupoIds: groupIds,
          periodoNombre: period.Nombre,
          materiaNombre: subject,
          grupoNombres: selectedGroups.map((group) => group.GrupoNombre),
          bloqueNombres: selectedBlocks.sort((a, b) => Number(a.OrdenVisual) - Number(b.OrdenVisual)).map((block) => block.Nombre)
        };
        for (const proof of proofs) restored.push({ ...restoredLine, prueba: proof });
      }
      setEditingGenerationId(item.HorarioCuidoGeneracionId);
      setLineas(restored);
      setMessage(`Editando el horario ${item.AnioNombre}. Ajustá sus líneas y regenerá la asignación para descargar el Excel actualizado.`);
      document.getElementById("horarios-cuidados-preparadas")?.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (editError: any) {
      setError(editError?.response?.data?.message || editError?.message || "No se pudo cargar la configuración del horario.");
    }
  }

  async function deleteGeneration(item: HorarioGuardado) {
    if (!window.confirm(`¿Eliminar el horario de ${item.AnioNombre} (${item.PruebaResumen})? Esta acción no se puede deshacer.`)) return;
    setDeletingId(item.HorarioCuidoGeneracionId);
    setError("");
    setMessage("");
    try {
      await api.delete(`/horarios-cuidados/historial/${item.HorarioCuidoGeneracionId}`);
      setHistorial((current) => current.filter((row) => row.HorarioCuidoGeneracionId !== item.HorarioCuidoGeneracionId));
      if (editingGenerationId === item.HorarioCuidoGeneracionId) {
        setEditingGenerationId(null);
        setEditingLineIndex(null);
        setLineas([]);
      }
      setMessage("Horario eliminado.");
    } catch (deleteError: any) {
      setError(deleteError?.response?.data?.message || "No se pudo eliminar el horario.");
    } finally {
      setDeletingId(null);
    }
  }

  function editLine(index: number) {
    const line = lineas[index];
    const firstGroup = gruposMaterias.find((item) => Number(item.GrupoId) === line.grupoIds[0] && Number(item.MateriaId) === line.materiaId && (item.PeriodoId == null || Number(item.PeriodoId) === line.periodoId));
    setDraft({
      periodoId: String(line.periodoId),
      prueba: line.prueba,
      fecha: line.fecha,
      bloqueIds: blockIdsForLine(line, bloques).map(String),
      materiaId: String(line.materiaId),
      grado: firstGroup ? gradeKey(firstGroup) : "",
      todosLosGrupos: false,
      grupoIds: line.grupoIds.map(String)
    });
    setEditingLineIndex(index);
    setError("");
    setMessage(`Editando la línea ${index + 1}. Guardá los cambios con el botón de abajo.`);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function cancelGenerationEdit() {
    setEditingGenerationId(null);
    setEditingLineIndex(null);
    setLineas([]);
    setMessage("Se canceló la edición del horario guardado.");
  }

  function removeLine(index: number) {
    setLineas((current) => current.filter((_, currentIndex) => currentIndex !== index));
    if (editingLineIndex === index) setEditingLineIndex(null);
    setMessage("");
  }

  if (loading) return <main className="page horarios-cuidados-page"><div className="card">Cargando datos académicos…</div></main>;

  return (
    <main className="page horarios-cuidados-page">
      <div className="horarios-cuidados-heading">
        <div>
          <p className="eyebrow">Comité de Evaluación</p>
          <h1>Horarios de Cuido</h1>
          <p>Configurá las pruebas y generá los aplicadores con base en los horarios y asignaciones docentes de {anio?.Nombre || "este año lectivo"}.</p>
        </div>
        <div className="horarios-cuidados-heading-actions">
          <span className="horarios-cuidados-year">Año lectivo {anio?.Nombre || "sin año activo"}</span>
          <button type="button" className="secondary-btn" onClick={() => navigate(-1)}>Volver</button>
        </div>
      </div>

      {error ? <div className="horarios-cuidados-alert error" role="alert">{error}</div> : null}
      {message ? <div className="horarios-cuidados-alert success" role="status">{message}</div> : null}

      <section className="card horarios-cuidados-card">
        <div className="horarios-cuidados-section-title">
          <div><span className="horarios-cuidados-step">1</span><div><h2>Configurá una línea de cuido de examen</h2><p>Cada línea agrega una asignatura y una o varias secciones al horario.</p></div></div>
        </div>

        <div className="horarios-cuidados-form-grid">
          <label>Período
            <select value={draft.periodoId} onChange={(event) => patchDraft({ periodoId: event.target.value, materiaId: "", grado: "", grupoIds: [], todosLosGrupos: false })}>
              <option value="">Seleccioná un período</option>
              {periodos.map((period) => <option key={period.PeriodoId} value={period.PeriodoId}>{period.Nombre}</option>)}
            </select>
          </label>
          <label>Número de prueba
            <select value={draft.prueba} onChange={(event) => patchDraft({ prueba: event.target.value })}>
              <option value="I">I Primera</option>
              <option value="II">II Segunda</option>
            </select>
          </label>
          <label>Fecha de la prueba
            <input type="date" value={draft.fecha} onChange={(event) => patchDraft({ fecha: event.target.value })} />
          </label>
        </div>

        <fieldset className="horarios-cuidados-picklist">
          <legend>Lecciones del examen</legend>
          {bloques.length ? <div className="horarios-cuidados-checks">
            {bloques.map((block) => <label className="horarios-cuidados-check" key={block.BloqueHorarioId}>
              <input type="checkbox" checked={draft.bloqueIds.includes(String(block.BloqueHorarioId))} onChange={(event) => setBlockSelected(Number(block.BloqueHorarioId), event.currentTarget.checked)} />
              <span>{block.Nombre}<small>{formatClockTime(block.HoraInicio)}–{formatClockTime(block.HoraFin)}</small></span>
            </label>)}
          </div> : <p className="horarios-cuidados-muted">El centro aún no tiene lecciones configuradas.</p>}
          {draft.bloqueIds.length ? <p className="horarios-cuidados-muted" aria-live="polite">Lecciones seleccionadas: {bloques.filter((block) => draft.bloqueIds.includes(String(block.BloqueHorarioId))).map((block) => block.Nombre).join(", ")}</p> : null}
        </fieldset>

        <div className="horarios-cuidados-form-grid horarios-cuidados-subject-grid">
          <label>Materia
            <select value={draft.materiaId} onChange={(event) => patchDraft({ materiaId: event.target.value, grado: "", grupoIds: [], todosLosGrupos: false })}>
              <option value="">Seleccioná una materia</option>
              {materias.map((materia) => <option key={materia.MateriaId} value={materia.MateriaId}>{materia.Nombre}</option>)}
            </select>
          </label>
          <label>Grado
            <select value={draft.grado} onChange={(event) => patchDraft({ grado: event.target.value, grupoIds: [], todosLosGrupos: false })} disabled={!draft.materiaId}>
              <option value="">Seleccioná un grado</option>
              {gradoOptions.map((grade) => <option key={grade.value} value={grade.value}>{grade.label}</option>)}
            </select>
          </label>
        </div>

        <fieldset className="horarios-cuidados-picklist">
          <legend>Sesiones</legend>
          {!draft.materiaId || !draft.grado ? <p className="horarios-cuidados-muted">Seleccioná primero una materia y un grado.</p> : gruposDisponibles.length ? <>
            <label className="horarios-cuidados-check all-groups">
              <input type="checkbox" checked={draft.todosLosGrupos} onChange={(event) => patchDraft({ todosLosGrupos: event.target.checked, grupoIds: [] })} />
              <span>Todas las sesiones disponibles</span>
            </label>
            <div className="horarios-cuidados-checks session-list">
              {gruposDisponibles.map((group) => <label className="horarios-cuidados-check" key={group.GrupoId}>
                <input type="checkbox" disabled={draft.todosLosGrupos} checked={draft.todosLosGrupos || draft.grupoIds.includes(String(group.GrupoId))} onChange={() => toggleGroup(Number(group.GrupoId))} />
                <span>{group.GrupoNombre}</span>
              </label>)}
            </div>
          </> : <p className="horarios-cuidados-muted">No hay sesiones para esta materia y grado en el período seleccionado.</p>}
        </fieldset>

        <div className="horarios-cuidados-actions">
          {!canAddLine ? <span className="horarios-cuidados-add-hint">Completá todos los campos requeridos y seleccioná al menos una sesión para agregar la línea.</span> : null}
          <button
            type="button"
            className="primary-btn"
            onClick={addLine}
            disabled={!canAddLine}
            aria-disabled={!canAddLine}
            title={!canAddLine ? "Completá período, prueba, fecha, lecciones, materia, grado y al menos una sesión." : undefined}
          >{editingLineIndex === null ? "Agregar línea" : "Guardar cambios de línea"}</button>
          {editingLineIndex !== null ? <button type="button" className="secondary-btn" onClick={() => setEditingLineIndex(null)}>Cancelar edición de línea</button> : null}
        </div>
      </section>

      <section className="card horarios-cuidados-card" id="horarios-cuidados-preparadas">
        <div className="horarios-cuidados-section-title">
          <div><span className="horarios-cuidados-step">2</span><div><h2>Asignaciones preparadas</h2><p>Revisá todas las combinaciones antes de generar el archivo.</p></div></div>
          <span className="horarios-cuidados-count">{lineas.length} {lineas.length === 1 ? "línea" : "líneas"}</span>
        </div>

        {editingGenerationId ? <div className="horarios-cuidados-edit-banner"><span>Estás editando un horario guardado. Al regenerarlo, se reemplazará el Excel de ese registro.</span><button type="button" className="secondary-btn" onClick={cancelGenerationEdit}>Cancelar edición</button></div> : null}
        {lineas.length ? <div className="table-wrap">
          <table className="horarios-cuidados-table">
            <thead><tr><th>Período / prueba</th><th>Fecha</th><th>Lecciones</th><th>Materia</th><th>Sesiones</th><th>Acción</th></tr></thead>
            <tbody>{lineas.map((line, index) => <tr key={`${line.periodoId}-${line.fecha}-${line.materiaId}-${index}`}>
              <td><strong>{line.periodoNombre}</strong><small>{line.prueba} {line.prueba === "I" ? "Primera" : "Segunda"}</small></td>
              <td>{line.fecha}</td>
              <td>{line.bloqueNombres.join(", ")}</td>
              <td>{line.materiaNombre}</td>
              <td>{line.grupoNombres.join(", ")}</td>
              <td><div className="horarios-cuidados-line-actions"><button type="button" className="horarios-cuidados-open" onClick={() => editLine(index)}>Editar</button><button type="button" className="horarios-cuidados-remove" onClick={() => removeLine(index)}>Quitar</button></div></td>
            </tr>)}</tbody>
          </table>
        </div> : <div className="horarios-cuidados-empty">Todavía no agregaste líneas. Configurá la primera asignatura arriba.</div>}

        <div className="horarios-cuidados-generate">
          <div><strong>Una sola hoja de Excel</strong><span>Las aulas se numeran por fecha y bloque, en orden natural de sección. Si no hay docente disponible, se indicará en el archivo.</span></div>
          <button
            type="button"
            className="primary-btn"
            onClick={() => void generateFile()}
            disabled={generating || lineas.length === 0}
            aria-disabled={generating || lineas.length === 0}
            title={lineas.length === 0 ? "Agregá al menos una línea para habilitar la asignación." : undefined}
          >
            {generating ? "Generando asignación…" : editingGenerationId ? "Actualizar asignación y descargar Excel" : "Realizar la asignación y descargar Excel"}
          </button>
        </div>
      </section>

      <section className="card horarios-cuidados-card">
        <div className="horarios-cuidados-section-title">
          <div><span className="horarios-cuidados-step">3</span><div><h2>Horarios creados</h2><p>Podés volver a descargar el Excel exactamente como se generó.</p></div></div>
          <button type="button" className="secondary-btn" onClick={() => void loadHistory()} disabled={historialLoading}>
            {historialLoading ? "Actualizando…" : "Actualizar historial"}
          </button>
        </div>
        {historialError ? <div className="horarios-cuidados-alert error" role="alert">{historialError}</div> : null}
        {historialLoading && !historial.length ? <div className="horarios-cuidados-empty">Cargando horarios guardados…</div> : null}
        {!historialLoading && !historialError && !historial.length ? <div className="horarios-cuidados-empty">Todavía no hay horarios de cuido guardados para este centro.</div> : null}
        {historial.length ? <div className="table-wrap">
          <table className="horarios-cuidados-table horarios-cuidados-history-table">
            <thead><tr><th>Año lectivo</th><th>Período</th><th>Prueba(s) / lecciones</th><th>Fecha(s) de examen</th><th>Líneas</th><th>Generado por</th><th>Fecha de generación</th><th>Acciones</th></tr></thead>
            <tbody>{historial.map((item) => <tr key={item.HorarioCuidoGeneracionId}>
              <td>{item.AnioNombre}</td>
              <td>{item.PeriodoResumen}</td>
              <td><strong>{item.PruebaResumen}</strong>{item.LeccionesResumen ? <small>Lecciones: {item.LeccionesResumen}</small> : null}</td>
              <td>{item.FechaPruebaResumen}</td>
              <td>{item.TotalLineas}</td>
              <td>{item.CreadoPor}</td>
              <td>{formatCreatedAt(item.CreatedAt)}</td>
              <td><div className="horarios-cuidados-history-actions">
                <button type="button" className="horarios-cuidados-open" onClick={() => void openSavedExcel(item)} disabled={openingId !== null || deletingId !== null}>
                  {openingId === item.HorarioCuidoGeneracionId ? "Abriendo…" : "Abrir Excel"}
                </button>
                {item.PuedeEditar ? <button type="button" className="horarios-cuidados-open" onClick={() => void editGeneration(item)} disabled={openingId !== null || deletingId !== null || generating}>Editar</button> : <small>Solo consulta</small>}
                {item.PuedeEditar ? <button type="button" className="horarios-cuidados-remove" onClick={() => void deleteGeneration(item)} disabled={deletingId !== null || openingId !== null || generating}>{deletingId === item.HorarioCuidoGeneracionId ? "Eliminando…" : "Eliminar"}</button> : null}
              </div></td>
            </tr>)}</tbody>
          </table>
        </div> : null}
      </section>
    </main>
  );
}
