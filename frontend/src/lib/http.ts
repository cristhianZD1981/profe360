import axios from "axios";

function hasSuperAdminContext(token: string | null) {
  if (!token) return false;
  try {
    const segment = token.split(".")[1];
    if (!segment) return false;
    const rawBase64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    const base64 = rawBase64.padEnd(Math.ceil(rawBase64.length / 4) * 4, "=");
    const payload = JSON.parse(window.atob(base64));
    const activeRole = String(payload?.rolActivo || "").toUpperCase();
    const roles = Array.isArray(payload?.roles) ? payload.roles.map((role: string) => String(role).toUpperCase()) : [];
    return activeRole === "SUPER_ADMIN" || roles.includes("SUPER_ADMIN");
  } catch {
    return false;
  }
}

const api = axios.create({
  baseURL: `${import.meta.env.VITE_API_URL || "http://localhost:3001"}/api`
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem("auth_token");

  if (token) {
    config.headers = config.headers || {};
    config.headers.Authorization = `Bearer ${token}`;
  }

  const institutionScope = sessionStorage.getItem("profe360_institution_scope");
  const route = window.location.pathname;
  const requiresInstitutionScope = /^\/(estudiantes(?:-matricula)?|matricula|boletas|portal-familia-configuracion)(\/|$)/.test(route);
  if (institutionScope && requiresInstitutionScope && hasSuperAdminContext(token)) {
    config.headers = config.headers || {};
    config.headers["x-institucion-id"] = institutionScope;
  }

  return config;
});

export default api;
