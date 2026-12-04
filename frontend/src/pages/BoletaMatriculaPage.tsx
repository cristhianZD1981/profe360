import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import api from "../lib/http";

export default function BoletaMatriculaPage() {
  const { matriculaId } = useParams();
  const [searchParams] = useSearchParams();
  const soloWhatsApp = searchParams.get("solo") === "whatsapp";
  const [loading, setLoading] = useState(true);
  const [html, setHtml] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  async function loadBoleta() {
    setLoading(true);
    setErrorMessage("");

    try {
      const response = await api.get(`/boletas/matricula/${matriculaId}`, { params: soloWhatsApp ? { solo: "whatsapp" } : undefined });
      const data = response.data?.data;
      setHtml(data?.html || "");
    } catch (error: any) {
      console.error("Error cargando boleta:", error);
      setErrorMessage(
        error?.response?.data?.message || "No se pudo cargar la boleta"
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (matriculaId) {
      loadBoleta();
    }
  }, [matriculaId]);

  return (
    <div className="stack boleta-print-view">
      <style>{`@media print {
        @page { size: auto; margin: 5mm; }
        body:has(.boleta-print-view) { margin: 0 !important; padding: 0 !important; background: #fff !important; }
        .shell:has(.boleta-print-view) { display: block !important; min-height: 0 !important; }
        .shell:has(.boleta-print-view) > .sidebar,
        .shell:has(.boleta-print-view) > .sidebar-collapse-toggle,
        .shell:has(.boleta-print-view) > .content > .topbar { display: none !important; }
        .shell:has(.boleta-print-view) > .content { width: 100% !important; min-width: 0 !important; margin: 0 !important; padding: 0 !important; }
        .boleta-print-view, .boleta-print-card { display: block !important; width: 100% !important; max-width: none !important; margin: 0 !important; padding: 0 !important; }
        .boleta-print-card { border: 0 !important; border-radius: 0 !important; box-shadow: none !important; backdrop-filter: none !important; background: #fff !important; }
        .boleta-page-actions { display: none !important; }
        #boleta-document { display: block !important; width: 100% !important; margin: 0 !important; padding: 0 !important; overflow: visible !important; }
      }`}</style>
      <section className="card boleta-print-card">
        <div
          className="boleta-page-actions"
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: "10px",
            flexWrap: "wrap",
            marginBottom: "12px"
          }}
        >
          <h3 style={{ margin: 0 }}>{soloWhatsApp ? "Autorización de WhatsApp" : "Boleta de matrícula"}</h3>

          <button
            type="button"
            className="primary-btn"
            onClick={() => window.print()}
            disabled={loading || !!errorMessage}
          >
            Imprimir
          </button>
        </div>

        {loading && <div>Cargando boleta...</div>}

        {errorMessage && (
          <div
            style={{
              marginBottom: "12px",
              padding: "10px 12px",
              borderRadius: "10px",
              background: "#fef2f2",
              color: "#991b1b",
              border: "1px solid #fecaca"
            }}
          >
            {errorMessage}
          </div>
        )}

        {!loading && !errorMessage && html && (
          <div
            id="boleta-document"
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              overflow: "auto"
            }}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </section>
    </div>
  );
}


